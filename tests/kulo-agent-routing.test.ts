import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, UserEntry, createRegistry, type EntryRecord, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  computerUseRpcTimeoutMs, defaultRolePresets, isComputerPreviewInputEvent, isComputerPreviewUpdate,
  isDeviceSystemInfo, type AgentDispatchIntent, type ComputerPreviewUpdate, type ComputerUseRequest,
  type ComputerUseResult, type DeviceInvitation, type DevicePeerConfig, type EnvNodeDescriptor,
  type ExternalAgentKind, type ExternalAgentResponse, type ExternalClientConnection,
  type HubToClientMessage, type HubToEnvControlMessage, type KuloSettingsView, type RolePreset,
  type SettingsAssistantContext, type TicketRecord,
} from "@kulo/protocol";
import {
  KuloStateDoc, canSwitchEnvDuringRecovery as canSw, detectSenderLocalSignals as hasLocalSig,
  hasExplicitSenderReference as hasSenderRef, hasWorkerIsolation, namedDispatchDevices as namedDevs,
  resolveComputerEnvBinding, resolveNamedOrContextualEnv as resolveNamed,
} from "@kulo/hub";
import { KuloEnvAgent } from "../packages/env/src/agent.js";
import { EnvManager } from "../packages/env/src/bridge.js";
import { ComputerPreviewService } from "../packages/env/src/computer-preview.js";
import type { ComputerUseService } from "../packages/env/src/computer-use.js";
import { parseMacHardwareModelOutput as parseMac } from "../packages/env/src/device-info.js";
import { managedNativeProcess } from "../packages/env/src/external-agent-drivers.js";
import type { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { AgentConfigurationDoc, KuloAgentConfiguration } from "../packages/hub/src/agent-configuration.js";
import {
  AgentRoutingError, assertAgentDefaultScopes as assertScopes, assertAgentDispatchAvailable as avail,
  extractAgentDispatchIntent as ext, normalizeAgentDispatchPolicy as normPol,
  resolveAgentDispatch as res, resolveRoleOrDirectClient,
} from "../packages/hub/src/agent-routing.js";
import {
  ActiveComputerHandoffTracker, buildComputerHandoffCard, formatComputerHandoffResumePrompt as fmtHo,
} from "../packages/hub/src/computer-handoff.js";
import {
  inspectChatReadTarget as inspRead, reconcileTopicRoutingTarget as recTarget,
  resolveOrchestratorTargetEnv, resolvePriorContextualComputerId as priorComp,
  verifyChatReadTargetEnv as verifyRead,
} from "../packages/hub/src/env-routing-policy.js";
import { userDisplayEntry } from "../packages/hub/src/hub-chat-pipeline.js";
import { extractDisplayMessages } from "../packages/hub/src/hub-display-projection.js";
import { formatWorkerRecoveryMessage as fmtRec } from "../packages/hub/src/prompts/events-and-jobs.js";
import { composeWorkerInstructions } from "../packages/hub/src/prompts/worker.js";
import { createAgentConfigurationToolsExtension, type AgentConfigurationToolsOptions } from "../packages/hub/src/tools-agent-configuration.js";
import { computerUseSessionId, createComputerUseTools, type ComputerUseScope } from "../packages/hub/src/tools-computer-use.js";
import { ComputerPreviewClient, type PreviewSocket } from "../packages/web/src/features/computer-preview/preview-client.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { allToolResults, createHubFixture, lastUserText, reportTurn, toolTurn } from "./helpers/hub-harness.js";
import { connectWsClient, type WsTestClient } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const j = path.join;
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const extRole = (id = "codex-main", kind: ExternalAgentKind = "codex", extra: Partial<RolePreset> = {}): RolePreset =>
  makeRolePreset({ id, label: id, whenToUse: "Ext", external: { kind, envId: "mac", verifiedAt: 100 }, ...extra });
const mkEnv = (id = "mac", extra: Partial<EnvNodeDescriptor> = {}): EnvNodeDescriptor =>
  makeEnvDescriptor({ id, name: id === "mac" ? "Mac mini" : id, kind: "reverse-ws", rootDir: "/ws", ...extra });
const mkMob = (id: string, platform: "android" | "ios", extra: Partial<EnvNodeDescriptor> = {}) =>
  mkEnv(id, { platform, rootDir: "", executionKind: "native-device", capabilities: [], ...extra });
const mkAnd = (id: string, name = "Phone") =>
  mkMob(id, "android", {
    name,
    capabilities: ["android-native-v1"],
    android: { version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants: ["device"], capabilities: [] },
  });
const roles = {
  ...defaultRolePresets(),
  "codex-main": extRole("codex-main", "codex", { label: "代码搭子" }),
  "claude-main": extRole("claude-main", "claude-code", { label: "Claude 主力" }),
  "dsh-main": extRole("dsh-main", "dsh"),
};
const mkIntent = (name: string, agentId?: string, kind?: ExternalAgentKind): AgentDispatchIntent => ({
  version: 1,
  targets: [{ name, ...(agentId ? { agentId } : {}), ...(kind ? { kind } : {}) }],
});

type ToolAct = { name: string; args: Record<string, unknown> };
const dCall = (command_id: string, extra: Record<string, unknown> = {}): ToolAct => ({
  name: "kulo_dispatch",
  args: { command_id, title: "t", goal: "g", scope: "s", role: "coder", task_kind: "coding", ...extra },
});

interface PairedHubOpts {
  enableLocalEnv?: boolean;
  localEnvName?: string;
  maxConcurrentWorkers?: number;
}

async function createPairedHub(opts: PairedHubOpts = {}) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
    KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "",
  });
  const actions = new Map<string, ToolAct | ToolAct[] | (() => Promise<ToolAct[]>)>();
  const inputs = new Map<string, string>();
  const errs: string[] = [];
  const fx = await createHubFixture({
    http: true,
    enableLocalEnv: opts.enableLocalEnv ?? false,
    config: { ...(opts.localEnvName ? { localEnvName: opts.localEnvName } : {}), maxConcurrentWorkers: opts.maxConcurrentWorkers ?? 3 },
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
    worker: () => reportTurn("ok"),
  });
  vi.spyOn(fx.hub.envManager, "createWorkerExecutionEnv").mockImplementation((_i, cwd) => new NodeExecutionEnv({ cwd }));
  vi.spyOn(fx.hub.envManager, "releaseWorkerExecutionEnv").mockResolvedValue({ cleanupPending: false });
  expect((await fx.api!.patch("/api/devices", { enabled: true })).status).toBe(200);

  const pair = async (name: string): Promise<DevicePeerConfig> => {
    const inv = (await fx.api!.post<DeviceInvitation>("/api/devices/invitations", { name, hubUrl: "https://h.test" })).data;
    const rootDir = j(fx.dir, inv.deviceId);
    fs.mkdirSync(rootDir, { recursive: true });
    const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(inv.command)![1]!;
    const info = { hostname: name, platform: process.platform, arch: process.arch, release: "t", cpu: "t", memoryBytes: 0, ips: [] };
    const out = await fx.api!.post<DevicePeerConfig>("/api/devices/pair", { inviteToken, rootDir, info }, { token: null });
    expect(out.status).toBe(200);
    return out.data;
  };
  const connectEnv = async (dev: DevicePeerConfig, capabilities = ["fs", "worker-isolation"]) => {
    const c = await connectWsClient(fx.server!.envWsUrl);
    c.send({
      type: "env.register", envId: dev.deviceId, token: dev.envToken, name: dev.name,
      platform: process.platform, arch: process.arch, rootDir: dev.rootDir, capabilities,
    });
    expect(await c.nextJson()).toMatchObject({ type: "hub.registered", envId: dev.deviceId });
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
        const ack = await c.waitForJson(
          (m) => (m.type === "hub.ack" || m.type === "hub.error") && m.requestId === requestId,
          { after },
        );
        expect(ack).toMatchObject({ type: "hub.ack", topicId: "root" });
        return ack;
      },
    };
  };
  const byCmd = async (cmd: string) =>
    Object.values((await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets ?? {}).find((t) => t.commandId === cmd);
  const idle = () => waitFor(async () => !(await fx.hub.getTopicView("root")).live.busy, 6_000);
  const waitReady = async (cmd: string, envId?: string) => {
    const t = await waitFor(async () => {
      const cur = await byCmd(cmd);
      return cur?.status === "ready" ? cur : undefined;
    }, 6_000);
    if (envId) expect(t.envId).toBe(envId);
    return t;
  };
  const readyIdle = async (cmd: string, envId?: string) => {
    const t = await waitReady(cmd, envId);
    await idle();
    return t;
  };
  const mockEnvs = (...extra: EnvNodeDescriptor[]) => {
    const oGet = fx.hub.envManager.getEnvDescriptor.bind(fx.hub.envManager);
    const oList = fx.hub.envManager.listEnvs.bind(fx.hub.envManager);
    vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => extra.find((e) => e.id === id) ?? oGet(id));
    vi.spyOn(fx.hub.envManager, "listEnvs").mockImplementation(() => [...oList(), ...extra]);
  };
  const patchRoot = (body: Record<string, unknown>) => fx.api!.patch<any>("/api/topics/root", body);
  return { ...fx, actions, inputs, errs, pair, connectEnv, connectChat, byCmd, waitReady, readyIdle, idle, mockEnvs, patchRoot };
}

const br = (action: string, extra: Record<string, unknown> = {}): ComputerUseRequest =>
  ({ tool: "browser", action, ...extra }) as ComputerUseRequest;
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
  capabilities = ["agent-browser", "agent-browser-v2", "agent-desktop"],
) => {
  fs.mkdirSync(rootDir, { recursive: true });
  const v = { rootDir, capabilities: () => capabilities, request: vi.fn(handler), suspend: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  return { ...v, instance: v as unknown as ComputerUseService };
};

async function mkEnvHost(envTokens: Record<string, string>) {
  const mgr = new EnvManager({ enableLocal: false, envTokens });
  await mgr.start();
  const srv = http.createServer();
  const sockets = new WebSocketServer({ server: srv });
  sockets.on("connection", (ws) => mgr.handleEnvWebSocket(ws));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const close = async () => {
    for (const s of sockets.clients) s.terminate();
    await new Promise<void>((r) => sockets.close(() => srv.close(() => r())));
    await mgr.close();
  };
  registerCleanup(close);
  return { mgr, url: `ws://127.0.0.1:${(srv.address() as { port: number }).port}`, sockets, close };
}

async function connectCuEnv(url: string, envId: string, token: string, platform = "win32", extra: Record<string, unknown> = {}) {
  const c = await connectWsClient<HubToEnvControlMessage>(url);
  c.send({
    type: "env.register", envId, token, name: envId,
    rootDir: platform === "win32" ? "C:\\kulo-env" : "/tmp/kulo-env",
    platform, arch: "x64", capabilities: ["agent-browser", "agent-browser-v2", "agent-desktop"], ...extra,
  });
  try {
    await c.waitForJson((m) => m.type === "hub.registered", 5_000);
  } catch {
    throw new Error("Registration rejected");
  }
  return c;
}

const nextOf = <T extends HubToEnvControlMessage["type"]>(c: WsTestClient<HubToEnvControlMessage>, type: T) =>
  new Promise<Extract<HubToEnvControlMessage, { type: T }>>((resolve) => {
    const onMsg = (raw: Buffer | string) => {
      const m = JSON.parse(raw.toString()) as HubToEnvControlMessage;
      if (m.type === type) {
        c.ws.off("message", onMsg);
        resolve(m as Extract<HubToEnvControlMessage, { type: T }>);
      }
    };
    c.ws.on("message", onMsg);
  });
const sendCu = (c: WsTestClient<HubToEnvControlMessage>, requestId: string, result: ComputerUseResult) =>
  c.send({ type: "env.computer_result", requestId, result });

describe("Agent Routing Intent, Resolution & Configuration", () => {
  it("extracts assignments, Chinese clauses, negations/quotes, ambiguity, built-in escape", () => {
    const pos = [
      ["让 Codex 修复", "codex-main"], ["请用代码搭子修复", "codex-main"],
      ["使用 codex-main 实现", "codex-main"], ["交给 Claude Code 做", "claude-main"],
      ["指派给 DeepSeek Harness 检查", "dsh-main"], ["@codex-main 帮我修复", "codex-main"],
      ["Please use Codex to fix", "codex-main"], ["Assign this to ClaudeCode", "claude-main"],
      ["Codex, please fix", "codex-main"], ["用“Codex”修复", "codex-main"],
      ["你能不能让 Codex 修复？", "codex-main"], ["能否用 Codex 实现？", "codex-main"],
      ["任务交由 Claude Code 完成", "claude-main"],
    ] as const;
    for (const [text, agentId] of pos) {
      expect(ext(text, roles)?.targets, text).toEqual([expect.objectContaining({ agentId })]);
    }

    const agy = "本机 Antigravity 兼容验收";
    const named = extRole("agy-main", "antigravity", { label: agy });
    const namedPool = {
      ...roles,
      [named.id]: named,
      "codex-main": { ...roles["codex-main"], dispatchPolicy: { defaultFor: ["coding" as const] } },
    };
    const tpls = [
      "请让「$」在临时目录创建", "请让$在临时目录创建", "交给$于临时目录执行", "让$从临时目录读取",
      "让$到临时目录测试", "请让“$”将结果返回", "让『$』把结果发回", '让"$"进行测试',
    ];
    for (const tpl of tpls) {
      const sel = ext(tpl.replace("$", agy), namedPool);
      expect(sel?.targets).toEqual([{ name: agy, agentId: named.id }]);
      expect(res({ roles: namedPool, intent: sel, requestedRole: "coder", taskKind: "coding" })).toMatchObject({
        role: named.id, source: "explicit",
      });
    }

    const disPool = { ...namedPool, [named.id]: { ...named, enabled: false } };
    const disSel = ext(`请让「${agy}」创建文件`, disPool);
    expect(res({ roles: disPool, intent: disSel, requestedRole: "coder", taskKind: "coding" })).toMatchObject({
      role: named.id, source: "explicit",
    });
    expect(() => avail(disPool[named.id], { envs: [mkEnv()] })).toThrow(/兼容验收.*停用/);

    const neg = [
      "不要用 Codex 做", "不用 Codex", "Don't use Codex", "Use neither Codex nor Claude Code",
      "介绍一下 Codex", "比较 Codex 和 Claude Code", "Codex 支持 ACP？", "如果用 Codex 会怎样？",
      "他说“让 Codex 修复”", "> 让 Codex 修复", "```text\n让 Codex 修复\n```", "`让 Codex 修复`",
      "引用：让 Codex 修复", "OpenAI Codex is a client", "用 Claude 模型分析", "调用 Codex API",
      "How do I use Codex?", "翻译：让 Codex 修复", "<code>let Codex fix</code>",
      "看 dev@codex-main.com", "use https://codex.example/docs", "使用代码搭子指南生成",
      "不要让代码搭子执行", "如果让代码搭子执行会怎样？",
    ];
    for (const bad of neg) {
      expect(ext(bad, roles), bad).toBeUndefined();
    }

    expect(ext("不要用 Codex，改用 Claude Code 修复", roles)?.targets).toEqual([expect.objectContaining({ agentId: "claude-main" })]);
    expect(ext("先比较 Codex 和 Claude Code，然后让 Codex 实现", roles)?.targets).toEqual([expect.objectContaining({ agentId: "codex-main" })]);
    expect(ext("请让 Codex 和 Claude Code 一起审查，Codex 也做测试", roles)?.targets.map((t) => t.agentId)).toEqual(["codex-main", "claude-main"]);
    expect(ext("用 Antigravity 实现", roles)).toEqual(mkIntent("Antigravity", undefined, "antigravity"));
    expect(ext("@missing-agent 请处理", roles)).toEqual(mkIntent("missing-agent"));
    expect(() => res({ roles, intent: mkIntent("Antigravity", undefined, "antigravity"), requestedRole: "coder" })).toThrow(/Antigravity.*未配置/);

    const ambig = {
      ...roles,
      "codex-other": extRole("codex-other", "codex", { label: "办公室助手", external: { kind: "codex", envId: "office", verifiedAt: 100 } }),
    };
    expect(() => res({ roles: ambig, intent: mkIntent("Codex", undefined, "codex"), requestedRole: "codex-main" })).toThrow(/多个已配置/);
    expect(res({ roles: ambig, intent: mkIntent("Codex", undefined, "codex"), requestedRole: "coder", envId: "mac" }).role).toBe("codex-main");
    expect(ext("交给办公室助手修复", ambig)?.targets[0]?.agentId).toBe("codex-other");
    expect(ext("用 Mac mini 上的 Codex 修复", ambig, [mkEnv(), mkEnv("office")])?.targets[0]?.agentId).toBe("codex-main");

    const escSel = ext("用内置 Worker 实现", namedPool);
    expect(res({ roles: namedPool, intent: escSel, requestedRole: "codex-main", taskKind: "coding" })).toMatchObject({
      role: "coder", source: "explicit",
    });
    expect(ext("换成内置Worker处理", roles)?.targets[0]?.agentId).toBe("coder");
    expect(ext("交由内置 Worker 处理", roles)?.targets[0]?.agentId).toBe("coder");
  });

  it("enforces resolution, default scopes, availability, code guards, readOnly, direct clients", () => {
    const r = (o: Partial<Parameters<typeof res>[0]>) => res({ roles, ...o });
    expect(r({ intent: mkIntent("Codex", "codex-main", "codex"), requestedRole: "hallucinated" })).toMatchObject({
      role: "codex-main", source: "explicit", readOnly: false,
    });

    const multiPool = { ...roles, "claude-main": { ...roles["claude-main"], enabled: false } };
    const multi: AgentDispatchIntent = {
      version: 1,
      targets: [{ name: "Codex", agentId: "codex-main" }, { name: "Claude", agentId: "claude-main" }, { name: "Muse", kind: "muse" }],
    };
    for (const req of [undefined, "coder", "unknown"]) {
      expect(() => r({ roles: multiPool, intent: multi, requestedRole: req })).toThrow(/点名了.*请明确/);
    }
    expect(() => avail(multiPool["claude-main"], { envs: [mkEnv()] })).toThrow(/claude-main.*停用/);

    const inh = { agentId: "codex-main", source: "explicit" as const, taskKind: "coding" as const, requestedName: "代码搭子", sourceEntryId: 123 };
    expect(r({ inheritedAssignment: inh, requestedRole: "writer", taskKind: "debugging" })).toMatchObject({
      role: "codex-main", taskKind: "debugging",
    });
    expect(r({ inheritedAssignment: inh, intent: mkIntent("Claude 主力", "claude-main"), requestedRole: "coder" }).role).toBe("claude-main");
    expect(() => r({ inheritedAssignment: { ...inh, agentId: "removed" }, requestedRole: "coder" })).toThrow(/原任务绑定已移除/);

    const defPool = {
      ...roles,
      "codex-main": extRole("codex-main", "codex", { dispatchPolicy: { defaultFor: ["coding", "debugging"] } }),
      "claude-main": extRole("claude-main", "claude-code", { readOnly: true, dispatchPolicy: { defaultFor: ["coding"], projectIds: ["p1"] } }),
      "dsh-main": extRole("dsh-main", "dsh", { external: { kind: "dsh", envId: "office", verifiedAt: 100 }, dispatchPolicy: { defaultFor: ["coding"] } }),
    };
    expect(r({ roles: defPool, requestedRole: "coder", projectId: "p1", envId: "mac" })).toMatchObject({
      role: "claude-main", source: "default", readOnly: true,
    });
    expect(r({ roles: defPool, taskKind: "coding", projectId: "p2", envId: "mac" }).role).toBe("codex-main");
    expect(r({ roles: defPool, taskKind: "coding", envId: "office" }).role).toBe("dsh-main");
    expect(() => r({ roles: defPool, taskKind: "coding" })).toThrow(/同优先级默认/);
    expect(() => r({ roles: defPool })).toThrow(/任务类型/);
    expect(r({ roles: defPool, requestedRole: "checker" })).toMatchObject({ role: "checker", readOnly: true });
    expect(r({ requestedRole: "engineer" })).toMatchObject({ role: "coder", taskKind: "coding" });

    const multiP = {
      ...defaultRolePresets(),
      "codex-arch": extRole("codex-arch", "codex", { label: "架构师", externalClientId: "codex:mac" }),
      "codex-test": extRole("codex-test", "codex", { label: "测试员", externalClientId: "codex:mac" }),
    };
    const pIntent = ext("让 Codex 设计架构", multiP);
    expect(r({ roles: multiP, intent: pIntent, requestedRole: "codex-arch", taskKind: "architecture" })).toMatchObject({
      role: "codex-arch", source: "explicit",
    });
    expect(() => r({ roles: multiP, intent: pIntent, requestedRole: "coder" })).toThrow(/多个已配置/);
    const badIntents = [
      { version: 2, targets: [] },
      { version: 1, targets: [] },
      { version: 1, targets: [{ name: "Codex", kind: "unknown" }] },
    ];
    for (const bad of badIntents) {
      expect(() => r({ intent: bad as AgentDispatchIntent })).toThrow(AgentRoutingError);
    }

    expect(normPol({ defaultFor: ["review", "coding", "review"], projectIds: ["b", "a", "b"] })).toEqual({
      defaultFor: ["coding", "review"], projectIds: ["a", "b"],
    });
    const badPols = [
      null, {}, { defaultFor: "coding" }, { defaultFor: ["x"] }, { defaultFor: ["coding"], secret: "v" },
      { defaultFor: ["coding"], projectIds: ["../p"] }, { defaultFor: ["coding"], projectIds: ["pw=synthetic-secret"] },
    ];
    for (const bad of badPols) {
      let err: unknown;
      try {
        normPol(bad);
      } catch (e) {
        err = e;
      }
      expect(err).toMatchObject({ status: 400 });
      expect(String(err)).not.toContain("synthetic-secret");
    }

    const a = extRole("a", "codex", { dispatchPolicy: { defaultFor: ["coding"] } });
    const b = extRole("b", "claude-code", { enabled: false, dispatchPolicy: { defaultFor: ["coding"] } });
    expect(() => assertScopes({ a, b })).toThrow(/重叠/);
    expect(() => assertScopes({ a, b: { ...b, external: { ...b.external!, envId: "office" } } })).not.toThrow();
    for (const k of ["grok-bot", "dots", "muse"] as const) {
      const exp = extRole(k, k, { enabled: false, dispatchPolicy: { defaultFor: ["research"] } });
      expect(() => assertScopes({ exp })).toThrow(/用户点名/);
    }
    const availBad: Array<[RolePreset, EnvNodeDescriptor[], RegExp]> = [
      [extRole("off"), [mkEnv("mac", { online: false })], /离线/],
      [extRole("unv", "codex", { external: { kind: "codex", envId: "mac" } }), [mkEnv()], /验证/],
      [extRole("exp", "grok-bot"), [mkEnv()], /不支持稳定/],
      [extRole("ph"), [mkMob("mac", "android")], /不是.*电脑/],
      [extRole("miss"), [], /尚未接入/],
    ];
    for (const [role, envs, rx] of availBad) {
      expect(() => avail(role, { envs })).toThrow(rx);
    }
    expect(() => avail(extRole(), { envs: [mkEnv(), mkEnv("office")], envId: "office" })).toThrow(/不能改派/);

    expect(() => ext(`${Array.from({ length: 17 }, (_, i) => `@a-${i}`).join(" ")} 处理`, roles)).toThrow(/最多点名 16/);
    for (const label of ["bad\nname", "bad\u202ename", "x".repeat(201)]) {
      expect(() => ext("use Codex", { ...roles, u: extRole("u", "codex", { label }) })).toThrow(/名称或编号/);
    }
    const codeSnips = [
      ".type main, @function\nbl printf@PLT", "@Override\npublic void run() {}", "@dataclass\nclass X:",
      "import { B } from '@heroui/react';", "@media (max-width: 640px) {}", "/** @param x */", "git@github.com:o/r.git",
    ];
    for (const code of codeSnips) {
      expect(ext(code, roles), code).toBeUndefined();
    }
    expect(ext("@cursor 重构", roles)).toEqual(mkIntent("cursor"));
    expect(ext("**@cursor** fix", roles)).toEqual(mkIntent("cursor"));
    expect(ext("Tests failed; @devin fix", roles)).toEqual(mkIntent("devin"));
    expect(ext("让 ResearchBot Agent 处理", roles)?.targets).toEqual([{ name: "ResearchBot Agent" }]);
    expect(ext("让小明处理", roles)).toBeUndefined();

    const roPool = { ...roles, "codex-main": extRole("codex-main", "codex", { dispatchPolicy: { defaultFor: ["review", "research"] } }) };
    expect(r({ roles: roPool, requestedRole: "checker" })).toMatchObject({ role: "codex-main", readOnly: true });
    expect(r({ roles: roPool, requestedRole: "scout", intent: mkIntent("Codex", "codex-main") })).toMatchObject({
      role: "codex-main", readOnly: true,
    });

    const builtins = defaultRolePresets();
    const codexMac: ExternalClientConnection = { id: "codex:mac", kind: "codex", envId: "mac", verifiedAt: 100, models: [], updatedAt: 100 };
    const codexOff: ExternalClientConnection = { id: "codex:office", kind: "codex", envId: "office", verifiedAt: 100, models: [], updatedAt: 100 };
    const kimiMac: ExternalClientConnection = {
      id: "acp:mac:kimi-code", kind: "acp", envId: "mac", label: "Kimi Code",
      agentRef: "kimi-code", executable: "/bin/kimi", acpArgs: ["acp"], verifiedAt: 100, models: [], updatedAt: 100,
    };
    const clients = { [codexMac.id]: codexMac, [kimiMac.id]: kimiMac };
    const devs = [mkEnv("mac"), mkEnv("office", { name: "办公室电脑" })];
    const d1 = r({ roles: builtins, externalClients: clients, intent: ext("让 Codex 修 bug", builtins, devs, clients), requestedRole: "coder" });
    expect(d1).toMatchObject({ role: "client:codex:mac", source: "explicit" });
    expect(resolveRoleOrDirectClient("client:codex:mac", builtins, clients)).toMatchObject({
      id: "client:codex:mac", label: "Codex", thinkingLevel: "auto",
    });
    const d2 = r({ roles: builtins, externalClients: clients, intent: ext("请让 Kimi Code 审查", builtins, devs, clients) });
    expect(d2).toMatchObject({ role: "client:acp:mac:kimi-code", source: "explicit" });
    const multiC = { ...clients, [codexOff.id]: codexOff };
    expect(() => r({ roles: builtins, externalClients: multiC, intent: ext("让 Codex 修", builtins, devs, multiC) })).toThrow(/多个已配置/);
    expect(ext("让办公室电脑上的 Codex 修", builtins, devs, multiC)?.targets[0]?.agentId).toBe("client:codex:office");
    expect(() => r({ roles: builtins, externalClients: clients, requestedRole: "client:codex:mac" })).toThrow(/仅在用户显式指定/);
  });

  it("adapts opaque agent-configuration call IDs, replays ops once, validates IDs", async () => {
    const sCtx: SettingsAssistantContext = {
      module: "workers", active: true, pageGeneration: 1, appearance: "light", hasUnsavedChanges: false, clientId: "win-a",
    };
    const wrap = (service: AgentConfigurationToolsOptions["service"]) => {
      const ex = createAgentConfigurationToolsExtension({ service, context: async () => sCtx });
      return async <T = any>(name: string, args: Record<string, unknown>, callId: string): Promise<T> => {
        const tool = ex.tools!.find((t) => t.name === `kulo_agent_configuration_${name}`)!;
        const out = await tool.execute(args as never, { conversationId: 1, callId } as unknown as ToolExecutionApi, ctx);
        return JSON.parse(out.output.filter((i) => i.type === "text").map((i) => i.text).join("\n")) as T;
      };
    };

    for (const m of ["prepare", "verify", "save", "remove"] as const) {
      const cap = vi.fn(async (_i: { commandId: string }) => ({}));
      const inv = wrap({ [m]: cap } as unknown as AgentConfigurationToolsOptions["service"]);
      const args = { client_kind: "antigravity", env_id: "local", agent_id: "ext-test", expected_revision: 1, run_test: true };
      for (const cid of ["call_legacy-1:plain", "call_s|fc_1", "call_s|fc_1", "call_s|fc_2"]) {
        await inv(m, args, cid);
      }
      const ids = cap.mock.calls.map(([i]) => i.commandId);
      expect(ids[0]).toBe("call_legacy-1:plain");
      expect(ids[1]).toMatch(/^agent-call-[a-f0-9]{64}$/);
      expect(ids[2]).toBe(ids[1]);
      expect(ids[3]).not.toBe(ids[1]);
    }

    const mkSvc = async () => {
      const models = createModels();
      models.setProvider(fauxProvider({ provider: "setup", models: [{ id: "chat" }] }).provider);
      const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, ctx);
      await harness.root(ctx, { agent: { model: { provider: "setup", modelId: "chat" } } });
      registerCleanup(() => harness.close(ctx));
      const settings = { blocks: { roles: { revision: 1, value: {} } } } as KuloSettingsView;
      const detInfo = {
        kind: "antigravity" as const, installed: true, executable: "/tmp/agy", authenticated: null, models: [],
        capabilities: { resume: true, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" as const },
      };
      const cOnce = async (bucket: "commits" | "clientCommits" | "removals", key: string, rec: unknown, fn: () => void) => {
        await harness.commit(async (tx) => {
          const map = ((await tx.doc(AgentConfigurationDoc))[bucket] ??= {}) as Record<string, unknown>;
          if (map[key]) return;
          fn();
          settings.blocks.roles.revision += 1;
          map[key] = rec;
        }, ctx);
        return structuredClone(settings);
      };
      const verifyRoundtrip = vi.fn(async () => ({ sessionId: "native-s" }));
      const saveRole = vi.fn((i: any) =>
        cOnce("commits", i.operationKey, i.commit, () => {
          settings.blocks.roles.value[i.role.id] = structuredClone(i.role);
        }),
      );
      const saveClient = vi.fn((i: any) =>
        cOnce("clientCommits", i.operationKey, i.commit, () => {
          settings.externalClients = { ...(settings.externalClients ?? {}), [i.client.id]: structuredClone(i.client) };
        }),
      );
      const removeRole = vi.fn((i: any) =>
        cOnce("removals", i.operationKey, i.commit, () => {
          delete settings.blocks.roles.value[i.agentId];
        }),
      );
      const service = new KuloAgentConfiguration({
        harness, settings: () => settings, envs: () => [makeEnvDescriptor()],
        request: async () => ({ type: "detection", detection: detInfo }),
        verifyRoundtrip, saveRole, saveClient, removeRole, assertContext: async () => {},
      });
      const inv = wrap(service);
      const replay = async (m: string, a: Record<string, unknown>, id: string) => {
        const first = await inv(m, a, id);
        expect(await inv(m, a, id)).toEqual(first);
        return first;
      };
      return { service, inv, replay, verifyRoundtrip, saveRole, saveClient, removeRole, settings };
    };

    const f1 = await mkSvc();
    const prep = await f1.replay("prepare", { client_kind: "antigravity", env_id: "local", agent_id: "" }, "call_p|1");
    const probed = await f1.inv("probe", { expected_revision: prep.revision }, "call_pr|2");
    const ver = await f1.replay("verify", { expected_revision: probed.revision, run_test: true }, "call_v|3");
    const saved = await f1.replay("save", { expected_revision: ver.revision }, "call_s|4");
    await f1.replay("remove", { agent_id: saved.agentId, expected_revision: f1.settings.blocks.roles.revision }, "call_r|5");
    expect(f1.verifyRoundtrip).toHaveBeenCalledTimes(1);
    expect(f1.saveRole).toHaveBeenCalledTimes(1);
    expect(f1.removeRole).toHaveBeenCalledTimes(1);

    const f2 = await mkSvc();
    const first = await f2.replay("connect", { client_kind: "antigravity", env_id: "local", run_test: true }, "call_c|1");
    expect(first).toMatchObject({ clientId: "antigravity:local", enabled: true, verificationLevel: "roundtrip" });
    expect(f2.verifyRoundtrip).toHaveBeenCalledTimes(1);
    expect(f2.saveClient).toHaveBeenCalledTimes(1);
    expect(f2.saveRole).not.toHaveBeenCalled();
    const scanCand = (await f2.inv("scan", {}, "call_sc|2")).candidates.find((i: any) => i.kind === "antigravity");
    expect(scanCand).toMatchObject({ alreadyConnected: true, connectedVerified: true });

    await expect(
      f2.service.prepare({ clientId: "win|op", kind: "antigravity", envId: "local", commandId: "safe" }),
    ).rejects.toMatchObject({ code: "invalid_agent_configuration_id" });
    await expect(f2.inv("prepare", { client_kind: "antigravity", env_id: "local|dev" }, "call_p|9")).rejects.toMatchObject({
      code: "invalid_agent_configuration_id",
    });
    await expect(f2.inv("remove", { agent_id: "ext|agent", expected_revision: 1 }, "call_r|9")).rejects.toMatchObject({
      code: "invalid_agent_configuration_id",
    });
  });
});

describe("Multi-Device Env Routing Policy (Batch 1b & Source Routing)", () => {
  it("enforces local signals, envBinding, recovery lock, guards, aliases, phone fallback", () => {
    const local = makeEnvDescriptor({
      id: "local", name: "Macmini.local", rootDir: "/tmp/hub", capabilities: ["fs", "bash", "worker-isolation"],
    });
    const macBook = mkEnv("device-mbp", { name: "Dev-Laptop.local", capabilities: ["fs", "bash", "browser"] });
    const phone = mkMob("pixel", "android", { name: "K90Ultra", capabilities: ["android-native-v1"] });
    const bind = (over: Partial<Parameters<typeof resolveComputerEnvBinding>[0]>) =>
      resolveComputerEnvBinding({ sourceEnvId: "laptop-a", userMessage: "调研", localEnv: local, pickFallbackEnvId: () => "local", ...over });

    const localSigs = [
      "~/Downloads/a.pdf", "/Users/alice/foo.ts", "C:\\Users\\Bob\\r.docx", "localhost:3000", ":5173",
      "桌面上的截图", "check my Desktop folder", "读取剪贴板", "我电脑上打开的页面",
    ];
    for (const s of localSigs) {
      expect(hasLocalSig({ userMessage: s }), s).toBe(true);
    }
    expect(hasLocalSig({ goal: "inspect /opt/r/foo", senderRootDir: "/opt/r" })).toBe(true);
    expect(hasLocalSig({ userMessage: "调研 SQLite WAL 和 Raft" })).toBe(false);

    expect(bind({ targetScope: "hub_local", userMessage: "多模型对比", pickFallbackEnvId: () => "laptop-a" })).toEqual({
      envId: "local", envBinding: "hub_local", waitForSource: false,
    });
    expect(bind({ targetScope: "hub_local", userMessage: "看看桌面 PDF" })).toEqual({
      envId: "laptop-a", envBinding: "sender_local", waitForSource: true,
    });
    expect(bind({ proposedEnvId: "edge-c" }).conflictWithSource).toBe(true);
    expect(
      bind({ targetScope: "hub_local", userMessage: "分析附件", localEnv: { ...local, online: false }, pickFallbackEnvId: () => "edge-c" }),
    ).toEqual({ envId: "laptop-a", envBinding: "sender_local", waitForSource: true });
    expect(bind({ proposedEnvId: "laptop-a", userMessage: "browser use" })).toEqual({
      envId: "laptop-a", envBinding: "sender_local", waitForSource: true,
    });
    expect(bind({ proposedEnvId: "laptop-a", targetScope: "hub_local" }).conflictWithSource).toBe(true);

    const baseT: TicketRecord = {
      id: "T-1", commandId: "c1", title: "R", goal: "R", scope: "w", role: "scout", status: "failed",
      envId: "local", envBinding: "hub_local", workspaceDir: "/tmp/t1", workerConversationId: 2, runEpoch: 1, createdAt: 1, updatedAt: 1,
    };
    expect(canSw(baseT)).toBe(true);
    const nonSwitchable = [
      { envBinding: undefined },
      { envBinding: "sender_local" as const },
      { projectId: "p1" },
      { agentAssignment: { agentId: "scout", source: "manual" as const } },
      { deviceStateTouched: true },
      { cleanupPending: true },
    ];
    for (const p of nonSwitchable) {
      expect(canSw({ ...baseT, ...p })).toBe(false);
    }
    expect(canSw(baseT, "laptop-a")).toBe(false);
    const recBase = { ticketId: "T-1", title: "X", summary: "e", attempt: 1, maxAttempts: 3 };
    expect(fmtRec({ ...recBase, deviceLocked: true, envId: "laptop-a" })).toContain("LOCKED to `laptop-a`");
    expect(fmtRec({ ...recBase, deviceLocked: false, envId: "local" })).toContain("Stateless `hub_local` task");

    const baseI = { title: "R", goal: "S", scope: "n", workspaceDir: "/tmp/t", senderSource: { deviceId: "laptop-a", name: "MBA" } };
    const hasG = (id: string, envId: string, envBinding?: "message_named") =>
      composeWorkerInstructions({ ...baseI, id, envId, ...(envBinding ? { envBinding } : {}) }, undefined).includes("Cross-Device Guard");
    expect(hasG("T-10", "local")).toBe(true);
    expect(hasG("T-11", "laptop-a")).toBe(false);
    expect(hasG("T-12", "local", "message_named")).toBe(false);

    expect(parseMac({ ioregProduct: '"product-name" = <"MacBook Pro (14-inch, M3 Pro)">' })).toBe("MacBook Pro (14-inch, M3 Pro)");
    expect(parseMac({ systemProfiler: "  Model Name: Mac mini" })).toBe("Mac mini");
    expect(parseMac({ sysctlHwModel: "MacBookPro18,1\n" })).toBe("MacBookPro18,1");
    const baseInfo = { hostname: "a", platform: "darwin", arch: "arm64", release: "24", cpu: "Apple", memoryBytes: 1, ips: [] };
    expect(isDeviceSystemInfo({ ...baseInfo, model: "MacBook Pro" })).toBe(true);
    expect(isDeviceSystemInfo({ ...baseInfo, model: "bad\u0000" })).toBe(false);

    const envs = [
      { ...local, info: { ...baseInfo, hostname: "Macmini.local", memoryBytes: 0, model: "Macmini9,1" } },
      { ...macBook, info: { ...baseInfo, hostname: "Dev-Laptop.local", memoryBytes: 0, model: "MacBook Pro (14-inch, M3 Pro)" } },
    ];
    const devCases: Array<[string, string[][]]> = [
      ["检查macmini本机hindsight", [["local"]]],
      ["把 Mac-mini 上的删掉", [["local"]]],
      ["在主脑上检查", [["local"]]],
      ["不要在 macmini 上执行", []],
      ["check local files in ~/Downloads", []],
      ["在 MacMini 和 Macbook 上测试", [["local"], ["device-mbp"]]],
      ["在 MacBook Pro 上打开计算器", [["device-mbp"]]],
    ];
    for (const [text, exp] of devCases) {
      expect(namedDevs(text, envs), text).toEqual(exp);
    }

    const pM = [{ text: "检查macmini本机", sourceDeviceId: "device-mbp" }];
    expect(resolveNamed({ currentText: "把 ~/.hindsight 删了", priorUserTurns: pM, envs, proposedEnvId: "local" })).toEqual({
      envId: "local", source: "context",
    });
    expect(hasSenderRef("检查这台电脑上的日志")).toBe(true);
    expect(resolveNamed({ currentText: "检查这台电脑上的日志", priorUserTurns: pM, envs, proposedEnvId: "local" })).toBeUndefined();
    expect(resolveNamed({ currentText: "在 MacMini 和 Macbook 上测试", envs, targetScope: "sender_device" })).toBeUndefined();

    expect(hasWorkerIsolation(local)).toBe(true);
    expect(hasWorkerIsolation({ ...local, capabilities: ["fs"] })).toBe(false);
    expect(hasWorkerIsolation({ ...local, capabilities: ["worker-isolation", "worker-isolation-unavailable"] })).toBe(false);

    const wEntry = {
      id: 1,
      ...userDisplayEntry("hi", [], { createdAt: 1, source: { deviceId: "watch-id", name: "Priv watch", kind: "watchos" } }),
    } as unknown as EntryRecord;
    const [wMsg] = extractDisplayMessages([wEntry]);
    expect(wMsg?.sourceDeviceKind).toBe("watchos");
    expect(JSON.stringify(wMsg)).not.toMatch(/watch-id|Priv watch/);
    const plainEntry = { ...wEntry, kind: UserEntry.kind, model: [{ role: "user", content: "hi", timestamp: 1 }] } as unknown as EntryRecord;
    expect(extractDisplayMessages([plainEntry])[0]?.sourceDeviceKind).toBeUndefined();

    expect(recTarget("stale", undefined, true)).toBeUndefined();
    expect(recTarget("stale", "rem", true)).toBe("rem");
    expect(recTarget("set", undefined, false)).toBe("set");
    const baseRead = { envs: [local, macBook], localEnvId: "local", environment: "node:local" };
    const pre = inspRead({ ...baseRead, routings: [], topicTargetDeviceId: "device-mbp" });
    expect(
      verifyRead({ ...(pre as Extract<typeof pre, { status: "env" }>), ...baseRead, isLocalEnv: (id) => id === "local", hasLocalEnv: true }),
    ).toMatchObject({ ok: false, code: "read_device_mismatch" });
    expect(inspRead({ ...baseRead, routings: [{ text: "请读取 Macmini.local 上的文件" }], topicTargetDeviceId: "device-mbp" })).toMatchObject({
      status: "error", code: "target_device_conflict",
    });

    const pEnvs = [local, macBook, phone];
    const route = (over: Partial<Parameters<typeof resolveOrchestratorTargetEnv>[0]>, list = pEnvs) =>
      resolveOrchestratorTargetEnv({
        sourceId: phone.id, getEnvDescriptor: (id) => list.find((e) => e.id === id),
        isLocalEnv: (id) => id === "local", localEnvId: "local", pickDefaultEnvId: () => "local", ...over,
      });
    expect(route({})).toMatchObject({ ok: true, envId: "local" });
    const pTurns = [{ text: "打开 Dev-Laptop.local 上的浏览器", sourceDeviceId: phone.id }];
    const priorId = priorComp({ currentText: "再截个图", priorUserTurns: pTurns, envs: pEnvs });
    expect(priorId).toBe("device-mbp");
    expect(route({ priorContextualComputerId: priorId })).toMatchObject({ ok: true, envId: "device-mbp" });
    expect(route({ activeTopicBrowserEnvId: "device-mbp" })).toMatchObject({ ok: true, envId: "device-mbp" });
    expect(route({ priorContextualComputerId: "device-mbp" }, [local, { ...macBook, online: false }, phone])).toMatchObject({
      ok: false, code: "browser_device_unavailable",
    });
    expect(
      verifyRead({
        sourceId: phone.id, currentText: "看 README.md", priorUserTurns: pTurns, envs: pEnvs,
        localEnvId: "local", isLocalEnv: (id) => id === "local", hasLocalEnv: true, environment: "node:local",
      }),
    ).toMatchObject({ ok: false, code: "read_device_mismatch" });
  });

  it("enforces live Hub Batch 1b routing, phone attachments, isolation, Macmini carry-over", async () => {
    const f = await createPairedHub({ enableLocalEnv: true, localEnvName: "Macmini.local", maxConcurrentWorkers: 4 });
    const laptop = await f.pair("Dev-Laptop.local");
    const noSandbox = await f.pair("NoSandbox");
    const laptopEnv = await f.connectEnv(laptop, ["fs", "worker-isolation"]);
    await f.connectEnv(noSandbox, ["fs", "bash"]);
    const chat = await f.connectChat(laptop);
    const run = async (tag: string, call: ToolAct | ToolAct[], reqId: string, text: string, extra?: Record<string, unknown>) => {
      f.actions.set(tag, call);
      await chat.send(reqId, `${tag} ${text}`, extra);
    };

    await run("[gen]", dCall("c-gen", { role: "scout", target_scope: "hub_local" }), "r-gen", "对比 SQLite WAL 和 Raft");
    expect(await f.readyIdle("c-gen", "local")).toMatchObject({ envBinding: "hub_local", senderSource: { deviceId: laptop.deviceId } });

    await run("[desk]", dCall("c-desk", { role: "scout", target_scope: "hub_local" }), "r-desk", "看看桌面上的报销单");
    expect(await f.readyIdle("c-desk", laptop.deviceId)).toMatchObject({ envBinding: "sender_local" });

    const up = f.hub.uploads.saveUpload({ name: "q3.md", mimeType: "text/markdown", bytes: Buffer.from("# Q3\n") });
    f.hub.uploads.bindAttachments([up], "conversation:1");
    const phone = mkAnd("phone-1", "Android");
    f.mockEnvs(phone);
    f.actions.set("[pa]", dCall("c-pa", { role: "scout", attachment_ids: [up.id] }));
    await f.hub.sendUserMessage("[pa] 总结报告", {
      principalId: phone.id, requestId: "r-pa", source: { deviceId: phone.id, name: phone.name, kind: "android" },
    });
    expect(await f.readyIdle("c-pa", "local")).toMatchObject({ executionDomain: "computer", envBinding: "hub_local" });

    await expect(
      f.hub.dispatchTicket({ commandId: "no-sb", title: "t", goal: "g", scope: "s", role: "coder", envId: noSandbox.deviceId }),
    ).rejects.toMatchObject({ code: "worker_isolation_unavailable" });

    await run(
      "[both]",
      [
        dCall("c-bm", { role: "scout", env_id: "local" }),
        dCall("c-bl", { role: "scout", env_id: laptop.deviceId }),
        dCall("c-bs", { role: "scout", target_scope: "sender_device" }),
      ],
      "r-both",
      "在 MacMini 和 Macbook 上测试 browser use",
    );
    expect(await f.waitReady("c-bm", "local")).toBeDefined();
    expect(await f.waitReady("c-bl", laptop.deviceId)).toMatchObject({ envBinding: "sender_local" });
    expect(await f.readyIdle("c-bs", laptop.deviceId)).toMatchObject({ envBinding: "sender_local" });

    await laptopEnv.close();
    await waitFor(() => !f.hub.envManager.getEnvDescriptor(laptop.deviceId)?.online);

    await run("[m1]", dCall("c-m1", { role: "scout", env_id: "local", goal: "Inspect Macmini.local ~/.hindsight" }), "r-m1", "检查macmini本机hindsight");
    expect(await f.readyIdle("c-m1", "local")).toMatchObject({ envBinding: "message_named" });
    await run("[m2]", dCall("c-m2", { role: "scout", env_id: "local", goal: "Inspect ~/.hindsight on Macmini.local" }), "r-m2", "顺便查 ~/.hindsight 占多大空间");
    expect(await f.readyIdle("c-m2", "local")).toMatchObject({ envBinding: "message_named" });

    const errCases: Array<[string, ToolAct, string, string, string, Record<string, unknown>?]> = [
      ["[piv]", dCall("c-piv", { role: "scout", env_id: "local" }), "r-piv", "现在检查这台电脑上的日志", "默认在"],
      ["[gmm]", dCall("c-gmm", { role: "scout", goal: "Inspect Macmini.local ~/Library" }), "r-gmm", "查是否还有残留", "未传入目标 env_id"],
      ["[lck]", dCall("c-lck", { role: "scout", env_id: laptop.deviceId }), "r-lck", "跑浏览器检查", "当前会话已锁定执行设备", { targetDeviceId: "local" }],
    ];
    for (const [tag, call, reqId, text, errText, extra] of errCases) {
      await run(tag, call, reqId, text, extra);
      await f.idle();
      expect(await f.byCmd(String(call.args.command_id))).toBeUndefined();
      expect(f.errs.some((e) => e.includes(errText)), errText).toBe(true);
    }
  });

  it("enforces shared-topic source routing, mobile domains, follow-ups, targetDeviceId PATCH", async () => {
    const f = await createPairedHub({ enableLocalEnv: false });
    const a = await f.pair("LaptopA");
    const b = await f.pair("DesktopB");
    const envA = await f.connectEnv(a);
    const envB = await f.connectEnv(b);
    const chatA = await f.connectChat(a);
    const chatB = await f.connectChat(b);

    for (const [t, c] of [["[sa]", "c-a"], ["[sb]", "c-b"], ["[so]", "c-off"]] as const) {
      f.actions.set(t, dCall(c));
    }
    const spoofed = { source: { deviceId: b.deviceId, name: b.name, kind: "computer" } };
    await chatA.send("m-a", "[sa] 检查这台电脑文件", spoofed);
    const first = await f.readyIdle("c-a", a.deviceId);
    expect(f.inputs.get("[sa]")).toContain(a.deviceId);
    expect(f.inputs.get("[sa]")).not.toContain(b.deviceId);

    await chatB.send("m-b", "[sb] 检查本机日志");
    await f.readyIdle("c-b", b.deviceId);

    await envA.close();
    await chatA.close();
    await waitFor(() => !f.hub.envManager.getEnvDescriptor(a.deviceId)?.online);
    const chatA2 = await f.connectChat(a);
    expect(await chatA2.send("m-a", "[sa] 检查这台电脑文件", spoofed)).toMatchObject({ deduplicated: true });
    await chatA2.send("m-off", "[so] 再检查这台电脑");
    await waitFor(async () => (await f.byCmd("c-off"))?.waiting?.reason === "env");
    await f.idle();

    f.actions.set("[st]", { name: "kulo_steer", args: { command_id: "steer-a", ticket_id: first.id, text: "more" } });
    await chatB.send("m-st", "[st] 继续原工单");
    await waitFor(async () => (await f.byCmd("c-a"))?.wakePending === true);
    await f.idle();

    const envA2 = await f.connectEnv(a);
    await f.waitReady("c-off", a.deviceId);
    expect((await f.readyIdle("c-a", a.deviceId)).runEpoch).toBeGreaterThan(first.runEpoch);

    const held = Promise.withResolvers<void>();
    registerCleanup(() => held.resolve());
    f.actions.set("[hold]", async () => {
      await held.promise;
      return [];
    });
    f.actions.set("[qb]", [
      dCall("b-a", { source_request_id: "qa" }),
      dCall("b-b", { source_request_id: "qb" }),
      dCall("b-st", { source_request_id: "hold-id" }),
      dCall("b-am"),
    ]);
    await chatA2.send("hold-id", "[hold] wait");
    await waitFor(() => f.inputs.has("[hold]"));
    expect(await chatA2.send("qa", "[qa] a", { whenBusy: "followUp" })).toMatchObject({ delivery: "queued" });
    expect(await chatB.send("qb", "[qb] b", { whenBusy: "followUp" })).toMatchObject({ delivery: "queued" });
    held.resolve();
    await f.waitReady("b-a", a.deviceId);
    await f.readyIdle("b-b", b.deviceId);
    expect(await f.byCmd("b-st")).toBeUndefined();
    expect(await f.byCmd("b-am")).toBeUndefined();

    const andPh = mkAnd("s-ph");
    const iphone = mkMob("s-ios", "ios", { name: "iPhone" });
    const emptyAnd = mkMob("e-and", "android", { name: "NoCap" });
    f.mockEnvs(andPh, iphone, emptyAnd);
    vi.spyOn(f.hub.envManager, "cancelAndroid").mockImplementation(async (_id, r) => ({
      version: 1, controlId: r.controlId, ticketId: r.ticketId, runEpoch: r.runEpoch, quiescent: true,
    }));
    const mobCases: Array<[EnvNodeDescriptor, "android" | "ios", string, string, string, Record<string, unknown>, string?]> = [
      [andPh, "android", "[ph]", "c-ph", "检查手机状态", { executionDomain: "android", workspaceDir: "" }, andPh.id],
      [iphone, "ios", "[ios]", "c-ios", "整理周报", { executionDomain: "computer" }],
      [emptyAnd, "android", "[emp]", "c-emp", "查日志", { executionDomain: "computer" }],
    ];
    for (const [dev, kind, tag, cmd, msg, match, envId] of mobCases) {
      f.actions.set(tag, dCall(cmd));
      await f.hub.sendUserMessage(`${tag} ${msg}`, {
        principalId: dev.id, requestId: `r-${cmd}`, source: { deviceId: dev.id, name: dev.name, kind },
      });
      expect(await f.readyIdle(cmd, envId)).toMatchObject(match);
    }

    await expect(
      f.hub.dispatchTicket({
        title: "t", goal: "g", scope: "s", commandId: "ios-and",
        executionDomain: "android", envId: iphone.id, androidDeviceIds: [iphone.id],
      }),
    ).rejects.toMatchObject({ status: 409, code: "android_device_unavailable" });
    expect((await f.patchRoot({ targetDeviceId: iphone.id })).status).toBe(409);
    expect((await f.patchRoot({ targetDeviceId: "bad\u0000id" })).data).toMatchObject({ code: "invalid_target_device" });
    expect((await f.patchRoot({ targetDeviceId: "missing" })).data).toMatchObject({ code: "target_device_unavailable" });
    expect((await f.patchRoot({ targetDeviceId: a.deviceId })).data).toMatchObject({ id: "root", targetDeviceId: a.deviceId });

    vi.spyOn(f.hub.envManager, "authorizeProjectDirectory").mockResolvedValue({ directoryId: "d-l", workspaceDir: a.rootDir, revision: 1 });
    const proj = await f.hub.projects.create({ commandId: "p-l", name: "P", deviceId: a.deviceId, workspaceDir: a.rootDir }, ctx);
    const pTopic = await f.hub.createTopic("PT", ctx, proj.id);
    const pLock = await f.api!.patch<any>(`/api/topics/${encodeURIComponent(pTopic.id)}`, { targetDeviceId: b.deviceId });
    expect(pLock.data).toMatchObject({ code: "project_topic_device_locked" });

    const otherLocal = Object.assign(new NodeExecutionEnv({ cwd: a.rootDir }), { id: "node:local" });
    fs.writeFileSync(j(a.rootDir, "secret.txt"), "local-only");
    vi.spyOn(f.hub.envManager, "createExecutionEnv").mockImplementation(() => otherLocal);
    const fileRead = vi.spyOn(otherLocal, "openBinaryReader");

    const busyGate = Promise.withResolvers<void>();
    registerCleanup(() => busyGate.resolve());
    f.actions.set("[busy]", async () => {
      await busyGate.promise;
      throw new Error("sim fail");
    });
    await chatA2.send("busy-1", "[busy] wait");
    await waitFor(() => f.inputs.has("[busy]"));
    expect((await f.patchRoot({ targetDeviceId: b.deviceId })).data).toMatchObject({ code: "target_device_busy" });
    busyGate.resolve();
    await f.idle();

    expect((await f.patchRoot({ targetDeviceId: b.deviceId })).status).toBe(200);
    f.inputs.delete("[busy]");
    f.actions.set("[busy]", [{ name: "read", args: { path: "secret.txt" } }, dCall("c-rb")]);
    expect(await f.hub.retryTurn("root", "retry-after-patch")).toEqual({ retried: true });
    await f.readyIdle("c-rb", b.deviceId);
    expect(fileRead).not.toHaveBeenCalled();

    await envA2.close();
    await envB.close();
    await waitFor(() => !f.hub.envManager.getEnvDescriptor(b.deviceId)?.online);
    const cleared = await f.patchRoot({ targetDeviceId: "" });
    expect(cleared.status).toBe(200);
    expect(cleared.data.targetDeviceId).toBeUndefined();
  });
});

describe("Computer Use & External Agent Env Routing", () => {
  it("enforces opt-in, protected storage, remote routing, Windows receipts, correlation, cancel", async () => {
    stubEnv({ KULO_COMPUTER_USE: "browser,unexpected" });
    expect(() => new EnvManager()).toThrow("browser,desktop only");
    stubEnv({ KULO_COMPUTER_USE: undefined });

    const root = useTempDir("kulo-cu-");
    const locC = makeCompSvc(j(root, "priv-cu"));
    const locM = new EnvManager({ localRootDir: j(root, "env"), computerUseService: locC.instance });
    await locM.start();
    expect(locM.getEnvDescriptor("local")?.capabilities).toEqual(expect.arrayContaining(["agent-browser", "agent-desktop"]));
    expect(await cu(locM, "local", openReq)).toMatchObject({ ok: true, sessionId: openReq.sessionId });
    expect(locC.request.mock.calls[0]?.[1]()).toBe(false);
    await expect(
      locM.authorizeProjectDirectory("local", { projectId: "p", path: locC.rootDir, operationId: "g1" }),
    ).rejects.toThrow("protected");
    await locM.close();
    expect(locC.close).toHaveBeenCalledOnce();

    let aborted = false;
    let clicks = 0;
    const remC = makeCompSvc(j(root, "rem-cu"), async (req, active, signal) => {
      if (req.action === "click") {
        await new Promise<void>((r) => {
          const done = () => {
            aborted = true;
            r();
          };
          if (signal?.aborted) done();
          else signal?.addEventListener("abort", done, { once: true });
        });
        if (active()) clicks += 1;
      }
      return okRes(req);
    });
    const host = await mkEnvHost({ dev: "d-t", spoof: "sp-t", first: "f-t", second: "s-t", phone: "p-t" });
    const { mgr } = host;

    const agent = new KuloEnvAgent({
      hubUrl: host.url, envId: "dev", authToken: "d-t", rootDir: j(root, "e1"),
      computerUseService: remC.instance, reconnect: false,
    });
    registerCleanup(() => agent.stop());
    await agent.start();
    expect(await cu(mgr, "dev", openReq)).toMatchObject({ ok: true, data: { source: "target" } });
    await expect(cu(mgr, "missing", openReq)).rejects.toThrow("offline");

    const ctrl = new AbortController();
    const clickRej = expect(
      cu(mgr, "dev", br("click", { sessionId: openReq.sessionId, ref: "@e1" }), ctrl.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    await waitFor(() => remC.request.mock.calls.length === 2);
    ctrl.abort();
    await clickRej;
    await waitFor(() => aborted);
    expect(clicks).toBe(0);
    expect((await cu(mgr, "dev", br("status"))).ok).toBe(true);
    await agent.stop();
    expect(remC.suspend).toHaveBeenCalled();

    const noCap = makeCompSvc(j(root, "nc-cu"), undefined, []);
    const spAgent = new KuloEnvAgent({
      hubUrl: host.url, envId: "spoof", authToken: "sp-t", rootDir: j(root, "e2"),
      computerUseService: noCap.instance, capabilities: ["agent-browser", "agent-desktop"], reconnect: false,
    });
    registerCleanup(() => spAgent.stop());
    await spAgent.start();
    expect(mgr.getEnvDescriptor("spoof")?.capabilities).not.toContain("agent-browser");
    await expect(cu(mgr, "spoof", openReq)).rejects.toThrow("not enabled");

    await expect(connectCuEnv(host.url, "dev", "bad")).rejects.toThrow("Registration rejected");
    await connectCuEnv(host.url, "phone", "p-t", "android", { executionKind: "native-device", capabilities: ["android-device"] });
    await expect(cu(mgr, "phone", { tool: "desktop", action: "status" })).rejects.toThrow("supported computer-use driver");

    const first = await connectCuEnv(host.url, "first", "f-t", "win32");
    const second = await connectCuEnv(host.url, "second", "s-t", "win32");
    const m1 = nextOf(first, "hub.computer_request");
    const p1 = cu(mgr, "first", openReq);
    const req1 = await m1;
    let settled = false;
    void p1.finally(() => {
      settled = true;
    });
    sendCu(second, req1.requestId, okRes(openReq, "win32"));
    await new Promise((r) => setTimeout(r, 15));
    expect(settled).toBe(false);
    sendCu(first, req1.requestId, okRes(openReq, "win32", { target: "Windows" }));
    expect(await p1).toMatchObject({ platform: "win32", data: { target: "Windows" } });

    const invalidResp = [
      { ...okRes(openReq, "win32"), sessionId: "other" },
      { ...okRes(openReq, "win32"), action: "click" },
      okRes(openReq, "linux"),
      okRes(openReq, "win32", "x".repeat(1024 * 1024)),
    ];
    for (const inv of invalidResp) {
      const m = nextOf(first, "hub.computer_request");
      const p = cu(mgr, "first", openReq);
      sendCu(first, (await m).requestId, inv);
      await expect(p).rejects.toThrow("Invalid computer-use response");
    }

    const rMsg = nextOf(first, "hub.computer_request");
    const rRej = expect(cu(mgr, "first", openReq)).rejects.toThrow("reconnected");
    await rMsg;
    const repl = await connectCuEnv(host.url, "first", "f-t", "win32");
    await rRej;
    const fNext = nextOf(repl, "hub.computer_request");
    const follow = cu(mgr, "first", br("status"));
    const fReq = await fNext;
    sendCu(repl, fReq.requestId, okRes(fReq.request, "win32"));
    expect(await follow).toMatchObject({ ok: true, action: "status" });

    const flooded = Array.from({ length: 32 }, () => cu(mgr, "second", br("status")).catch(() => undefined));
    await expect(cu(mgr, "second", br("status"))).rejects.toThrow("request limit");
    mgr.removeDevice("second");
    await Promise.all(flooded);
  });

  it.each(["disconnect", "remove", "disable", "credential", "lease", "close"] as const)(
    "fences pending computer-use ops on %s",
    async (reason) => {
      const host = await mkEnvHost({ dev: "d-t" });
      const { mgr } = host;
      if (reason === "lease") mgr.setDeviceConnectionLease("dev", "lease-1");
      const extra = reason === "lease" ? { connectionLease: "lease-1" } : {};
      const dev = await connectCuEnv(host.url, "dev", "d-t", "win32", extra);
      const next = nextOf(dev, "hub.computer_request");
      const rej = expect(cu(mgr, "dev", openReq)).rejects.toThrow(/disconnected|removed|disabled|credential|lease|closed/);
      await next;
      const trig: Record<typeof reason, () => Promise<void> | void> = {
        disconnect: () => dev.close(),
        remove: () => mgr.removeDevice("dev"),
        disable: () => mgr.setRemoteConnectionsEnabled(false),
        credential: () => mgr.setDeviceCredential("dev", "repl"),
        lease: () => mgr.setDeviceConnectionLease("dev", "lease-2"),
        close: () => mgr.close(),
      };
      await trig[reason]();
      await rej;
      if (reason === "lease") await expect(cu(mgr, "dev", openReq)).rejects.toThrow("lease changed");
    },
  );

  it("downgrades browser-v2, enforces 45s/dynamic RPC timeouts, secures external agent routing", async () => {
    const legH = await mkEnvHost({ legacy: "l-t", v2: "v2-t" });
    const legM = legH.mgr;
    const legacy = await connectCuEnv(legH.url, "legacy", "l-t", "linux", { capabilities: ["agent-browser", "agent-desktop"] });
    const rec: ComputerUseRequest[] = [];
    let failSnap = false;
    legacy.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString()) as HubToEnvControlMessage;
      if (m.type !== "hub.computer_request") return;
      rec.push(m.request);
      if (m.request.action === "snapshot") {
        if (failSnap) {
          failSnap = false;
          sendCu(legacy, m.requestId, {
            tool: "browser", action: "snapshot", sessionId: m.request.sessionId,
            platform: "linux", ok: false, error: { code: "SNAP_ERR", message: "navigating" },
          });
          return;
        }
        sendCu(legacy, m.requestId, okRes(m.request, "linux", { snapshot: '- button "Login" [ref=e1] sec-v', refs: { e1: { role: "button" } } }));
        return;
      }
      sendCu(legacy, m.requestId, okRes(m.request, "linux", { url: "https://l.test" }));
    });
    const lCu = (action: string, extra: Record<string, unknown> = {}) => cu(legM, "legacy", br(action, { sessionId: "s1", ...extra }));

    const opened = await lCu("open", { url: "https://l.test", returnSnapshot: true, snapshotMode: "compact" });
    expect(opened).toMatchObject({ ok: true, data: { url: "https://l.test", snapshot: '- button "Login" [ref=e1] sec-v' } });
    expect(opened.data as Record<string, unknown>).not.toHaveProperty("refs");
    expect(rec.slice(0, 2)).toEqual([br("open", { sessionId: "s1", url: "https://l.test" }), br("snapshot", { sessionId: "s1" })]);

    const n0 = rec.length;
    expect((await lCu("open", { url: "https://l.test", returnSnapshot: false })).ok).toBe(true);
    expect(rec).toHaveLength(n0 + 1);
    expect((await lCu("snapshot", { mode: "compact" })).ok).toBe(true);
    expect(rec.at(-1)).toEqual(br("snapshot", { sessionId: "s1" }));

    const filled = await lCu("fill", { ref: "@e1", text: "sec-v", returnSnapshot: true });
    expect(JSON.stringify(filled)).not.toContain("sec-v");
    expect((filled.data as { snapshot: string }).snapshot).toContain("[input omitted]");

    failSnap = true;
    expect(await lCu("click", { ref: "@e1" })).toMatchObject({ ok: true, data: { observationRequired: true, snapshotError: "navigating" } });

    const nB = rec.length;
    expect(await lCu("batch", { steps: [{ action: "click", ref: "@e1" }] })).toMatchObject({
      ok: false, action: "batch", error: { code: "CAPABILITY_UNSUPPORTED", message: expect.stringContaining("agent-browser-v2") },
    });
    expect(rec).toHaveLength(nB);

    const v2 = await connectCuEnv(legH.url, "v2", "v2-t");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const in1 = nextOf(v2, "hub.computer_request");
    const rej1 = expect(cu(legM, "v2", openReq)).rejects.toThrow("not confirmed in time");
    const r1 = await in1;
    const c1 = nextOf(v2, "hub.computer_cancel");
    await vi.advanceTimersByTimeAsync(45_000);
    await rej1;
    expect(await c1).toMatchObject({ requestId: r1.requestId });

    const batchReq = br("batch", {
      sessionId: "kb",
      steps: [
        { action: "fill", ref: "@e1", text: "u" },
        { action: "fill", ref: "@e2", text: "p" },
        { action: "click", ref: "@e3" },
        { action: "wait", text: "Dash", timeoutMs: 15_000 },
      ],
    });
    const dynT = computerUseRpcTimeoutMs(batchReq);
    expect(dynT).toBeGreaterThan(45_000);
    const in2 = nextOf(v2, "hub.computer_request");
    let settled = false;
    const p2 = cu(legM, "v2", batchReq).then(
      () => {
        settled = true;
      },
      (e) => {
        settled = true;
        throw e;
      },
    );
    const r2 = await in2;
    const c2 = nextOf(v2, "hub.computer_cancel");
    await vi.advanceTimersByTimeAsync(45_000);
    expect(settled).toBe(false);
    const rej2 = expect(p2).rejects.toThrow("not confirmed in time");
    await vi.advanceTimersByTimeAsync(dynT - 45_000);
    await rej2;
    expect(await c2).toMatchObject({ requestId: r2.requestId });
    vi.useRealTimers();

    const extRoot = useTempDir("kulo-ext-r-");
    const work = j(extRoot, "work");
    fs.mkdirSync(work);
    const locM = new EnvManager({ localRootDir: extRoot });
    await locM.start();
    registerCleanup(() => locM.close());
    expect(await det(locM, "local")).toMatchObject(mockDet);
    await expect(
      locM.authorizeProjectDirectory("local", { projectId: "P-1", path: j(extRoot, ".kulo-env/external-agents"), operationId: "g" }),
    ).rejects.toThrow("protected");
    const nat = managedNativeProcess({
      executable: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: work,
      env: { PATH: process.env.PATH }, controlRoot: j(extRoot, ".kulo-env/external-executions"),
    });
    await new Promise((r) => setTimeout(r, 150));
    await locM.releaseWorkerExecutionEnv("local", work);
    expect(nat.child.exitCode).toBeNull();
    expect(nat.child.signalCode).toBeNull();
    expect(await nat.cleanup()).toBe(true);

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
    expect(await Promise.race([extResp.then(() => "resolved"), new Promise((r) => setTimeout(() => r("waiting"), 20))])).toBe("waiting");
    devS.send({ type: "env.external_agent_result", requestId: extReq.requestId, result: mockDet });
    expect(await extResp).toEqual(mockDet);

    const toolResP = nextOf(devS, "hub.external_agent_tool_result");
    devS.send({
      type: "env.external_agent_tool_request", requestId: "f".repeat(32), runId: "kulo:T-1:1",
      taskId: "T-1", runEpoch: 1, cwd: "/tmp/env/task", allowSubagents: false, name: "kulo_task_context", args: {},
    });
    expect(await toolResP).toMatchObject({ runId: "kulo:T-1:1", taskId: "T-1", result: { goal: "Current task only" } });
    expect(toolHandler).toHaveBeenCalledWith(expect.objectContaining({ envId: "device", allowSubagents: false, name: "kulo_task_context" }));

    const ambM = nextOf(devS, "hub.external_agent_request");
    const ambRej = expect(remM.requestExternalAgent("device", { operation: "inspect", runId: "kulo:run:1" })).rejects.toThrow("inspect the existing run");
    await ambM;
    await devS.close();
    await ambRej;
    await expect(det(remM, "missing")).rejects.toThrow("offline");

    const closeMock = vi.fn(async () => {});
    const stopWsMock = vi.fn(async () => false);
    const mockExtSvc = {
      request: vi.fn(async () => mockDet), close: closeMock, stopProject: async () => false, stopWorkspace: stopWsMock,
    } as unknown as ExternalAgentService;
    const reconA = new KuloEnvAgent({
      hubUrl: extH.url, envId: "recon", authToken: "r-t", rootDir: extRoot, reconnect: true, externalAgentService: mockExtSvc,
    });
    registerCleanup(() => reconA.stop());
    await reconA.start();
    expect(await det(remM, "recon")).toEqual(mockDet);
    await remM.releaseWorkerExecutionEnv("recon", work);
    expect(stopWsMock).not.toHaveBeenCalled();
    for (const s of extH.sockets.clients) s.close(1012, "reconnect");
    await new Promise((r) => setTimeout(r, 800));
    expect(closeMock).not.toHaveBeenCalled();
    await waitFor(() => Boolean(remM.getEnvDescriptor("recon")?.online), 5_000);
    expect(await det(remM, "recon")).toEqual(mockDet);
    await reconA.stop();
    expect(closeMock).toHaveBeenCalledOnce();
  });
});

describe("Computer Handoff Protocol, Native Stream Input & Atomic Stop", () => {
  it("validates preview frames/inputs, tracks handoff, preserves sessionId, gates sendInput", async () => {
    const frame = { mimeType: "image/jpeg" as const, data: Buffer.from("img").toString("base64"), capturedAt: Date.now(), deviceWidth: 1280, deviceHeight: 800 };
    expect(isComputerPreviewUpdate({ state: "live", frame })).toBe(true);
    expect(isComputerPreviewUpdate({ state: "live", frame: { ...frame, deviceWidth: -1 } })).toBe(false);
    const goodEvs = [
      { type: "input_mouse", eventType: "mousePressed", x: 100, y: 200, button: "left", clickCount: 1, modifiers: 0 },
      { type: "input_keyboard", eventType: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
      { type: "input_touch", eventType: "touchStart", touchPoints: [{ x: 50, y: 80, id: 1 }] },
      { type: "input_text", text: "123456" },
    ];
    for (const ok of goodEvs) expect(isComputerPreviewInputEvent(ok)).toBe(true);
    const badEvs = [
      { type: "input_text", text: "" },
      { type: "input_text", text: "a\x00b" },
      { type: "input_text", text: "x".repeat(600) },
      { type: "input_mouse", eventType: "mousePressed", x: 10, y: 20, extra: 1 },
      { type: "eval", code: "alert(1)" },
    ];
    for (const bad of badEvs) expect(isComputerPreviewInputEvent(bad)).toBe(false);

    const rootDir = useTempDir("kulo-prev-");
    const rec: any[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    registerCleanup(() => new Promise<void>((r) => wss.close(() => r())));
    await new Promise<void>((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => rec.push(JSON.parse(raw.toString("utf8"))));
      ws.send(JSON.stringify({
        type: "frame", seq: 1, data: Buffer.from("jpeg").toString("base64"),
        metadata: { timestamp: Date.now(), deviceWidth: 1440, deviceHeight: 900 },
      }));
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
    expect(ups.find((u) => u.state === "live")?.frame).toMatchObject({ deviceWidth: 1440, deviceHeight: 900 });
    expect(prevSvc.sendInput(subKey, { type: "input_mouse", eventType: "mousePressed", x: 320, y: 240, button: "left", clickCount: 1 })).toBe(true);
    expect(prevSvc.sendInput(subKey, { type: "input_text", text: "42" })).toBe(true);
    await waitFor(() => rec.filter((f) => f.type !== "ack").length === 3);
    const ins = rec.filter((f) => f.type !== "ack");
    expect(ins[0]).toMatchObject({ type: "input_mouse", x: 320, y: 240 });
    expect(ins.slice(1)).toEqual([
      { type: "input_keyboard", eventType: "char", text: "4" },
      { type: "input_keyboard", eventType: "char", text: "2" },
    ]);

    const tr = new ActiveComputerHandoffTracker();
    registerCleanup(() => tr.closeAll());
    const exp: string[] = [];
    tr.register(
      {
        requestId: "cfm_1", ticketId: "t-1", runEpoch: 1, envId: "local", tool: "browser",
        sessionId: "s1", conversationId: 2, originConversationId: 1, reason: "QR", expiresAt: Date.now() + 60_000,
      },
      (i) => exp.push(i.ticketId),
    );
    expect(tr.hasActiveHandoff("t-1", "s1")).toBe(true);
    expect(tr.hasActiveHandoff("t-1", "other")).toBe(false);
    tr.clear("t-1");
    expect(tr.hasActiveHandoff("t-1", "s1")).toBe(false);
    expect(exp).toEqual([]);
    expect(buildComputerHandoffCard({ target: "browser", deviceName: "Mac", reason: "2FA", url: "https://e.test" }).logicalIds).toEqual(["confirm", "cancel"]);
    const doneP = fmtHo({ action: "done", target: "browser", reason: "2FA" });
    expect(doneP).toContain("kulo_browser(action='get-url')");
    expect(doneP).toContain("kulo_browser(action='snapshot')");
    expect(fmtHo({ action: "cancel", target: "browser", reason: "2FA" })).toContain("跳过");

    const exec = vi.fn(async () => ({ tool: "browser" as const, action: "get-url" as const, sessionId: "pres-1", ok: true, data: {} }));
    const reqH = vi.fn(async () => ({ requestId: "cfm_h", cardId: "c1", expiresAt: Date.now() + 60_000 }));
    let scope: ComputerUseScope = {
      ticketId: "t-9", conversationId: 42, runEpoch: 2, envId: "local",
      readOnly: false, preservedSessionId: "pres-1", assertActive: async () => {},
    };
    const tools = createComputerUseTools({ scope: async () => scope, execute: exec, requestHandoff: reqH });
    expect(computerUseSessionId(scope)).not.toBe("pres-1");
    await tools.find((t) => t.name === "kulo_browser")!.execute({ action: "get-url" }, { callId: "c1" } as never, {} as never);
    expect(exec).toHaveBeenCalledWith("local", { tool: "browser", action: "get-url", sessionId: "pres-1" }, undefined);
    const hoTool = tools.find((t) => t.name === "kulo_computer_handoff")!;
    const hoRes = await hoTool.execute({ target: "browser", reason: "2FA", url: "https://e.test/2fa" }, { callId: "c2" } as never, {} as never);
    expect(hoRes.control).toEqual({ terminate: true });
    scope = { ...scope, ticketId: "chat:root:local", readOnly: true };
    expect((await hoTool.execute({ target: "browser", reason: "test" }, { callId: "c3" } as never, {} as never)).isError).toBe(true);

    const sent: any[] = [];
    const sock: PreviewSocket = {
      readyState: 1, onopen: null, onmessage: null, onerror: null, onclose: null,
      send: (raw) => sent.push(JSON.parse(raw)), close: () => {},
    };
    const client = new ComputerPreviewClient({ connect: () => sock, createImageUrl: () => "blob:f", revokeImageUrl: () => {} });
    client.start();
    sock.onopen?.();
    sent.length = 0;
    const baseS = { id: "s1", ticketId: "t1", tool: "browser" as const, envId: "local", deviceName: "Mac", title: "Login" };
    client.receive({ type: "preview.sessions", sessions: [baseS] });
    expect(client.sendInput("s1", { type: "input_text", text: "1234" })).toBe(false);
    const hoSess = { ...baseS, handoff: { requestId: "r1", reason: "OTP", target: "browser" as const, expiresAt: Date.now() + 60_000, interactive: true } };
    client.receive({ type: "preview.sessions", sessions: [hoSess] });
    expect(client.sendInput("s1", { type: "input_text", text: "1234" })).toBe(true);
    expect(sent).toEqual([{ type: "preview.input", id: "s1", event: { type: "input_text", text: "1234" } }]);
    client.receive({ type: "preview.sessions", sessions: [baseS] });
    expect(client.sendInput("s1", { type: "input_text", text: "5678" })).toBe(false);
    client.close();
  });

  it("stops computer_handoff atomically across card, preview resolve, legacy steer", async () => {
    let workerRuns = 0;
    const fx = await createHubFixture({
      enableLocalEnv: true, orchestrator: "ok",
      worker: (c) => {
        if (allToolResults(c, "tool_search").length === 0) {
          workerRuns += 1;
          return toolTurn("tool_search", { query: "kulo_computer_handoff", limit: 3 });
        }
        if (allToolResults(c, "kulo_computer_handoff").length > 0) return "Waiting";
        return toolTurn("kulo_computer_handoff", { target: "browser", reason: "QR", url: "https://e.test/login" });
      },
    });
    const localEnv = fx.hub.envManager.getEnvDescriptor("local");
    if (localEnv && !localEnv.capabilities.includes("agent-browser")) localEnv.capabilities.push("agent-browser");
    const closed: string[] = [];
    vi.spyOn(fx.hub.envManager, "requestComputerUse").mockImplementation(async (_e, req) => {
      if (req.action === "close" && req.sessionId) closed.push(req.sessionId);
      return { tool: req.tool, action: req.action, sessionId: req.sessionId ?? "s", ok: true, data: {} };
    });

    const tkt = async (id: string) => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];
    const waitHo = async (cmd: string, n: number) => {
      const card = await fx.hub.dispatchTicket({ commandId: cmd, title: `L${n}`, goal: "L", scope: "browser", role: "coder" });
      const cardId = await waitFor(async () => {
        const live = await tkt(card.id);
        const stopOpt = live?.waiting?.options?.find((o) => o.id === "cancel")?.action === "stop";
        return live?.status === "waiting" && live.waiting?.reason === "user" && stopOpt ? live.waiting.cardId : undefined;
      }, 15_000);
      expect(workerRuns).toBe(n);
      return { ticketId: card.id, cardId };
    };

    const e1 = await waitHo("ho-1", 1);
    const uiCard = (await fx.hub.uiCards.get(e1.cardId))!;
    const cancelBtn = uiCard.actions.find((a) => a.label === "跳过并停止")!;
    const sub1 = await fx.hub.submitUiAction({
      cardId: uiCard.cardId, revision: uiCard.revision, actionId: cancelBtn.id, values: {}, commandId: "ho-c1",
    });
    expect(sub1).toMatchObject({ status: "cancelled", card: { resultSummary: "已停止任务" } });
    expect(await tkt(e1.ticketId)).toMatchObject({ status: "stopped", stoppedReason: "用户跳过人工接管并停止任务", cleanupPending: false });
    expect(workerRuns).toBe(1);
    expect(closed.length).toBeGreaterThanOrEqual(1);

    const c2 = closed.length;
    const e2 = await waitHo("ho-2", 2);
    expect(await fx.hub.resolveComputerHandoff(e2.ticketId, "cancel")).toEqual({ ok: true, status: "cancel" });
    expect(await tkt(e2.ticketId)).toMatchObject({ status: "stopped", cleanupPending: false });
    expect((await fx.hub.uiCards.get(e2.cardId))?.status).toBe("cancelled");
    expect(workerRuns).toBe(2);
    expect(closed.length).toBeGreaterThan(c2);

    const c3 = closed.length;
    const e3 = await waitHo("ho-3", 3);
    const st3 = await fx.hub.steerTicket({ ticketId: e3.ticketId, commandId: "ho-c3", text: "stop", decisionOptionId: "cancel" });
    expect(st3).toMatchObject({ status: "stopped", stoppedReason: "用户跳过人工接管并停止任务" });
    expect((await fx.hub.uiCards.get(e3.cardId))?.status).toBe("cancelled");
    expect(workerRuns).toBe(3);
    expect(closed.length).toBeGreaterThan(c3);
  }, 30_000);
});
