import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { KuloStateDoc, startKuloHubServer } from "@kulo/hub";
import { extractDisplayMessages } from "../packages/hub/src/hub-display-projection.js";
import { userDisplayEntry } from "../packages/hub/src/hub-chat-pipeline.js";
import {
  inspectChatReadTarget,
  reconcileTopicRoutingTarget,
  resolveOrchestratorTargetEnv,
  resolvePriorContextualComputerId,
  verifyChatReadTargetEnv,
} from "../packages/hub/src/env-routing-policy.js";
import type { DeviceInvitation, DevicePeerConfig, EnvNodeDescriptor, HubToClientMessage } from "@kulo/protocol";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { openTestHub } from "./helpers/secure-hub.js";

const context = BACKGROUND_CONTEXT;
const cleanups: Array<() => unknown | Promise<unknown>> = [];
const waitOptions = { timeout: 5_000, interval: 20 };
type ToolCall = { name: string; args: Record<string, unknown> };

it("projects only the authenticated device class into Watch chat history", () => {
  const source = { deviceId: "watch-id", name: "Private watch name", kind: "watchos" } as const;
  const entry = { id: 1, ...userDisplayEntry("hello", [], { createdAt: 1, source }) } as unknown as EntryRecord;
  const [message] = extractDisplayMessages([entry]);
  expect(message?.sourceDeviceKind).toBe("watchos");
  expect(JSON.stringify(message)).not.toContain(source.deviceId);
  expect(JSON.stringify(message)).not.toContain(source.name);
  const legacy = { ...entry, kind: UserEntry.kind, model: [{ role: "user", content: "hello", timestamp: 1 }] } as unknown as EntryRecord;
  expect(extractDisplayMessages([legacy])[0]?.sourceDeviceKind).toBeUndefined();
});

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation(file => path.basename(String(file)) === ".env" ? false : exists(file));
  for (const key of ["KULO_AUTH_TOKEN", "KULO_ENV_TOKENS", "KULO_MODEL", "KULO_DEFAULT_PROVIDER", "KULO_API_KEY", "OPENAI_API_KEY", "KULO_HINDSIGHT_API_KEY"]) vi.stubEnv(key, "");
});

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

function hasTool(request: TranscriptContext, name: string): boolean {
  return Boolean(request.tools?.some(tool => tool.name === name)) || request.messages.some(message =>
    message.role === "system" && "toolsAdded" in message && Array.isArray(message.toolsAdded) && message.toolsAdded.some(tool => tool.name === name));
}

function socket(url: string, token?: string) {
  const connection = new WebSocket(url, token ? { headers: { authorization: `Bearer ${token}` } } : {});
  const close = async () => {
    if (connection.readyState === WebSocket.CLOSED) return;
    const closed = once(connection, "close");
    connection.terminate();
    await closed;
  };
  cleanups.push(close);
  return { connection, close };
}

async function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kulo-message-source-")));
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const provider = fauxProvider({ provider: "openai", models: [{ id: "source-routing-model" }] });
  const models = createModels();
  models.setProvider(provider.provider);
  const actions = new Map<string, ToolCall | ToolCall[] | (() => Promise<ToolCall[]>)>();
  const routerInputs = new Map<string, string>();
  provider.setResponses(Array.from({ length: 60 }, () => async (request: TranscriptContext) => {
    if (hasTool(request, "kulo_dispatch")) {
      const lastUser = request.messages.filter(message => message.role === "user").at(-1)?.content;
      const input = typeof lastUser === "string" ? lastUser : JSON.stringify(lastUser ?? "");
      for (const [marker, action] of actions) {
        if (!input.includes(marker) || routerInputs.has(marker)) continue;
        routerInputs.set(marker, input);
        const calls = typeof action === "function" ? await action() : Array.isArray(action) ? action : [action];
        if (calls.length) return fauxAssistantMessage(calls.map(call => fauxToolCall(call.name, call.args)), { stopReason: "toolUse" });
        break;
      }
    } else if (hasTool(request, "kulo_report")) {
      return fauxAssistantMessage([fauxToolCall("kulo_report", { state: "ready", summary: "执行验证完成。" })], { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("已收到。");
  }));
  const hub = await openTestHub({ models, config: {
    stateDir: path.join(directory, "state"), identityDir: path.join(directory, "identity"), localEnvRoot: path.join(directory, "local"),
    authToken: HUB_TEST_ADMIN_TOKEN, envTokens: {}, enableLocalEnv: false, maxConcurrentWorkers: 2, watchdogMinutes: 0, memory: { enabled: false },
    model: { defaultProvider: "openai", defaultModel: "source-routing-model", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" },
  } });
  cleanups.push(() => hub.close());
  // The sockets, registration, and task scheduler are real. Keep Worker I/O
  // inside the temporary workspaces without requiring a platform-specific sandbox.
  const execution = vi.spyOn(hub.envManager, "createWorkerExecutionEnv").mockImplementation((_id, cwd) => new NodeExecutionEnv({ cwd }));
  vi.spyOn(hub.envManager, "releaseWorkerExecutionEnv").mockResolvedValue({ cleanupPending: false });
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
  cleanups.push(() => server.close());

  const request = (pathname: string, method: string, body: unknown, authenticate = true) => fetch(`${server.url}${pathname}`, {
    method, headers: { "content-type": "application/json", ...(authenticate ? { authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}` } : {}) }, body: JSON.stringify(body),
  });
  expect((await request("/api/devices", "PATCH", { enabled: true })).status).toBe(200);

  async function pair(name: string): Promise<DevicePeerConfig> {
    const invite = await request("/api/devices/invitations", "POST", { name, hubUrl: "https://hub.test" });
    expect(invite.status).toBe(201);
    const invitation = await invite.json() as DeviceInvitation;
    const token = /'([A-Za-z0-9_-]+)'$/.exec(invitation.command)?.[1];
    if (!token) throw new Error("Expected a one-time invitation token.");
    const rootDir = path.join(directory, invitation.deviceId);
    fs.mkdirSync(rootDir);
    const paired = await request("/api/devices/pair", "POST", {
      inviteToken: token, rootDir,
      info: { hostname: name, platform: process.platform, arch: process.arch, release: "test", cpu: "test", memoryBytes: 0, ips: [] },
    }, false);
    expect(paired.status).toBe(200);
    return paired.json() as Promise<DevicePeerConfig>;
  }

  async function connectExecution(device: DevicePeerConfig) {
    const env = socket(server.envWsUrl);
    await once(env.connection, "open");
    const registered = once(env.connection, "message");
    env.connection.send(JSON.stringify({
      type: "env.register", envId: device.deviceId, token: device.envToken,
      name: device.name, platform: process.platform, arch: process.arch, rootDir: device.rootDir,
      capabilities: ["fs", "worker-isolation"],
    }));
    const [message] = await registered;
    expect(JSON.parse(String(message))).toMatchObject({ type: "hub.registered", envId: device.deviceId });
    return env;
  }

  async function connectChat(device: DevicePeerConfig) {
    const client = socket(server.clientWsUrl, device.clientToken);
    const messages: HubToClientMessage[] = [];
    client.connection.on("message", raw => messages.push(JSON.parse(String(raw)) as HubToClientMessage));
    await once(client.connection, "open");
    await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({
      type: "hub.snapshot", activeTopicId: "root", deliveryIdentity: expect.objectContaining({ principalId: device.deviceId }),
    })), waitOptions);
    return {
      close: client.close,
      async send(requestId: string, content: string, extra?: Record<string, unknown>) {
        const start = messages.length;
        client.connection.send(JSON.stringify({ ...extra, type: "chat.send", topicId: "root", requestId, content }));
        const acknowledgement = await vi.waitFor(() => {
          const response = messages.slice(start).find(message => (message.type === "hub.ack" || message.type === "hub.error") && message.requestId === requestId);
          expect(response).toBeDefined();
          return response;
        }, waitOptions);
        expect(acknowledgement).toMatchObject({ type: "hub.ack", topicId: "root" });
        return acknowledgement;
      },
    };
  }

  async function idle() {
    await vi.waitFor(async () => expect((await hub.getTopicView("root")).live.busy).toBe(false), waitOptions);
  }
  const board = () => hub.harness.snapshot(KuloStateDoc, context);
  return { hub, request, actions, routerInputs, execution, pair, connectExecution, connectChat, board, idle };
}

function dispatch(commandId: string, sourceRequestId?: string): ToolCall {
  return { name: "kulo_dispatch", args: { command_id: commandId, title: "执行验证", goal: "处理当前消息中的任务", scope: "本任务目录", role: "coder", task_kind: "coding",
    ...(sourceRequestId ? { source_request_id: sourceRequestId } : {}) } };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function ticket(f: Fixture, commandId: string) {
  const board = await f.board();
  return Object.values(board?.tickets ?? {}).find(task => task.commandId === commandId);
}

async function ready(f: Fixture, commandId: string, device: DevicePeerConfig) {
  const task = await vi.waitFor(async () => {
    const current = await ticket(f, commandId);
    expect(current).toMatchObject({ status: "ready" });
    return current!;
  }, waitOptions);
  expect(task).toMatchObject({ envId: device.deviceId, originTopicId: "root" });
  return task;
}

it("routes each paired message in a shared topic and resumes work on its original Env after reconnect", async () => {
  const f = await fixture();
  const a = await f.pair("工作笔记本");
  const b = await f.pair("桌面工作站");
  const envA = await f.connectExecution(a);
  await f.connectExecution(b);
  const chatA = await f.connectChat(a);
  const chatB = await f.connectChat(b);
  const firstMessage = "[first-source-task] 刚刚在桌面工作站上保存了记录，请在这台电脑上检查文件。";
  const secondMessage = "[second-source-task] 检查一下本机日志。";
  const offlineMessage = "[offline-source-task] 再检查这台电脑上的结果。";
  const continuation = "[continue-source-task] 继续刚才笔记本上的原工单。";
  f.actions.set("[first-source-task]", dispatch("from-laptop"));
  f.actions.set("[second-source-task]", dispatch("from-workstation"));
  f.actions.set("[offline-source-task]", dispatch("from-offline-laptop"));

  await chatA.send("from-laptop-message", firstMessage);
  const first = await ready(f, "from-laptop", a);
  await f.idle();
  await chatB.send("from-workstation-message", secondMessage);
  const second = await ready(f, "from-workstation", b);
  await f.idle();
  expect((await f.board())?.topics?.root?.targetDeviceId).toBeUndefined();

  await envA.close();
  await chatA.close();
  await vi.waitFor(() => expect(f.hub.envManager.getEnvDescriptor(a.deviceId)?.online).toBe(false), waitOptions);
  const reconnectedChatA = await f.connectChat(a);
  expect(await reconnectedChatA.send("from-laptop-message", firstMessage)).toMatchObject({ deduplicated: true });
  await reconnectedChatA.send("from-offline-laptop-message", offlineMessage);
  await vi.waitFor(async () => expect(await ticket(f, "from-offline-laptop")).toMatchObject({
    status: "waiting", envId: a.deviceId, waiting: { reason: "env" },
  }), waitOptions);
  await f.idle();

  f.actions.set("继续", dispatch("wrong-continuation-device"));
  await chatB.send("continue-before-steer", "继续");
  await f.idle();
  expect(await ticket(f, "wrong-continuation-device")).toBeUndefined();

  f.actions.set("[continue-source-task]", { name: "kulo_steer", args: { command_id: "resume-laptop", ticket_id: first.id, text: "补充检查原工单的结果。" } });
  await chatB.send("continue-laptop-message", continuation);
  await vi.waitFor(async () => expect(await ticket(f, "from-laptop")).toMatchObject({
    id: first.id, envId: a.deviceId, status: "waiting", waiting: { reason: "env" }, wakePending: true,
  }), waitOptions);
  await f.idle();

  await f.connectExecution(a);
  const offline = await ready(f, "from-offline-laptop", a);
  const resumed = await ready(f, "from-laptop", a);
  expect(resumed).toMatchObject({ id: first.id, workerConversationId: first.workerConversationId, workspaceDir: first.workspaceDir });
  expect(resumed.runEpoch).toBeGreaterThan(first.runEpoch);
  expect(Object.keys((await f.board())!.tickets)).toHaveLength(3);
  for (const task of [first, second, offline]) {
    const calls = f.execution.mock.calls.filter(([, cwd]) => cwd === task.workspaceDir);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(([envId]) => envId === task.envId)).toBe(true);
  }

  const history = await f.hub.rootConversation.entries({}, 100, undefined, context);
  for (const [requestId, content, device, marker] of [
    ["from-laptop-message", firstMessage, a, "[first-source-task]"],
    ["from-workstation-message", secondMessage, b, "[second-source-task]"],
    ["from-offline-laptop-message", offlineMessage, a, "[offline-source-task]"],
    ["continue-laptop-message", continuation, b, "[continue-source-task]"],
  ] as const) {
    const entries = history.items.filter(entry => entry.kind === "kulo.user" && entry.data?.requestId === requestId);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.data).toMatchObject({ text: content, source: { deviceId: device.deviceId, name: device.name, kind: "computer" } });
    expect(f.routerInputs.get(marker)).toContain(device.deviceId);
  }
});

it("uses authenticated source metadata and honors an explicitly selected target", async () => {
  const f = await fixture();
  const target = await f.pair("指定工作站");
  const sender = await f.pair("发信电脑");
  await f.connectExecution(target);
  await f.connectExecution(sender);
  const chat = await f.connectChat(sender);
  f.actions.set("[source-claim]", dispatch("route-by-authenticated-source"));
  f.actions.set("[target-selection]", dispatch("route-by-explicit-target"));

  await chat.send("source-claim", "[source-claim] 读取本机任务记录。", {
    source: { deviceId: target.deviceId, name: target.name, kind: "computer" },
  });
  await ready(f, "route-by-authenticated-source", sender);
  expect(f.routerInputs.get("[source-claim]")).toContain(sender.deviceId);
  expect(f.routerInputs.get("[source-claim]")).not.toContain(target.deviceId);
  await f.idle();

  const takeOtherDevice = dispatch("use-another-device");
  takeOtherDevice.args.env_id = target.deviceId;
  f.actions.set("[named-device]", takeOtherDevice);
  await chat.send("named-device", "[named-device] 请在指定工作站上检查日志。");
  await ready(f, "use-another-device", target);
  await f.idle();

  const unboundAgent = dispatch("wrong-device-for-builtin-agent");
  unboundAgent.args.env_id = target.deviceId;
  f.actions.set("[builtin-agent]", unboundAgent);
  await chat.send("builtin-agent", "[builtin-agent] 请用内置 Worker 检查这台电脑上的日志。");
  await f.idle();
  expect(await ticket(f, "wrong-device-for-builtin-agent")).toBeUndefined();

  await chat.send("target-selection", "[target-selection] 检查选定的工作站。", { targetDeviceId: target.deviceId });
  await ready(f, "route-by-explicit-target", target);
  expect((await f.board())?.topics?.root?.targetDeviceId).toBe(target.deviceId);
});

it("blocks a main-conversation file read on a different Env before any file access", async () => {
  const f = await fixture();
  const other = await f.pair("默认电脑");
  const sender = await f.pair("消息来源电脑");
  await f.connectExecution(other);
  await f.connectExecution(sender);
  const chat = await f.connectChat(sender);
  const environment = Object.assign(new NodeExecutionEnv({ cwd: other.rootDir }), { id: `pi-env:${other.deviceId}` });
  fs.writeFileSync(path.join(other.rootDir, "log.txt"), "different device");
  vi.spyOn(f.hub.envManager, "createExecutionEnv").mockImplementation(() => environment);
  const fileRead = vi.spyOn(environment, "openBinaryReader");
  f.actions.set("[read-source]", { name: "read", args: { path: "log.txt" } });

  await chat.send("read-source", "[read-source] 查看这台设备的 log.txt。");
  await f.idle();
  const history = await f.hub.rootConversation.entries({}, 30, undefined, context);
  const result = history.items.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult" && message.toolName === "read");
  expect(result).toMatchObject({ isError: true });
  expect(result?.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("kulo_dispatch") })]));
  expect(fileRead).not.toHaveBeenCalled();
});

it("uses a sending phone's native execution domain when dispatch omits both device and domain", async () => {
  const f = await fixture();
  const computer = await f.pair("在线电脑");
  await f.connectExecution(computer);
  const phone: EnvNodeDescriptor = {
    id: "sending-phone", name: "手机", kind: "reverse-ws", online: true, platform: "android", arch: "arm64", rootDir: "",
    executionKind: "native-device", capabilities: ["android-native-v1"], connectedAt: Date.now(), lastSeenAt: Date.now(),
    android: { version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants: ["device"], capabilities: [] },
  };
  const getEnv = f.hub.envManager.getEnvDescriptor.bind(f.hub.envManager);
  const listEnvs = f.hub.envManager.listEnvs.bind(f.hub.envManager);
  vi.spyOn(f.hub.envManager, "getEnvDescriptor").mockImplementation(id => id === phone.id ? phone : getEnv(id));
  vi.spyOn(f.hub.envManager, "listEnvs").mockImplementation(() => [...listEnvs(), phone]);
  vi.spyOn(f.hub.envManager, "cancelAndroid").mockImplementation(async (_id, request) => ({
    version: 1, controlId: request.controlId, ticketId: request.ticketId, runEpoch: request.runEpoch, quiescent: true,
  }));
  f.actions.set("[phone-source]", dispatch("use-sending-phone"));
  await f.hub.sendUserMessage("[phone-source] 检查这台手机的状态。", {
    principalId: phone.id, requestId: "phone-source", source: { deviceId: phone.id, name: phone.name, kind: "android" },
  });
  await vi.waitFor(async () => expect(await ticket(f, "use-sending-phone")).toMatchObject({
    envId: phone.id, executionDomain: "android", androidDeviceIds: [phone.id], workspaceDir: "", status: "ready",
  }), waitOptions);
  expect(f.execution).not.toHaveBeenCalled();
});

it("routes iOS and capability-less mobile senders to computer execution and blocks dispatching Android tools or topic target lock to iPhone", async () => {
  const f = await fixture();
  const computer = await f.pair("在线电脑");
  await f.connectExecution(computer);
  const iphone: EnvNodeDescriptor = {
    id: "sending-iphone", name: "iPhone 16 Pro", kind: "reverse-ws", online: true, platform: "ios", arch: "arm64", rootDir: "",
    executionKind: "native-device", capabilities: [], connectedAt: Date.now(), lastSeenAt: Date.now(),
  };
  const emptyAndroid: EnvNodeDescriptor = {
    id: "empty-android", name: "NoCap Android", kind: "reverse-ws", online: true, platform: "android", arch: "arm64", rootDir: "",
    executionKind: "native-device", capabilities: [], connectedAt: Date.now(), lastSeenAt: Date.now(),
  };
  const getEnv = f.hub.envManager.getEnvDescriptor.bind(f.hub.envManager);
  const listEnvs = f.hub.envManager.listEnvs.bind(f.hub.envManager);
  vi.spyOn(f.hub.envManager, "getEnvDescriptor").mockImplementation(
    (id) => id === iphone.id ? iphone : id === emptyAndroid.id ? emptyAndroid : getEnv(id),
  );
  vi.spyOn(f.hub.envManager, "listEnvs").mockImplementation(() => [...listEnvs(), iphone, emptyAndroid]);

  // 1. iPhone sender omitting domain/env falls back to computer execution (never mis-inferred as Android)
  f.actions.set("[ios-source]", dispatch("from-iphone"));
  await f.hub.sendUserMessage("[ios-source] 帮我整理今天的周报。", {
    principalId: iphone.id, requestId: "ios-source", source: { deviceId: iphone.id, name: iphone.name, kind: "ios" },
  });
  await ready(f, "from-iphone", computer);
  expect(await ticket(f, "from-iphone")).toMatchObject({ envId: computer.deviceId, executionDomain: "computer" });

  // 2. Android sender with capabilities: [] also falls back to computer execution instead of failing Android inference
  f.actions.set("[empty-android-source]", dispatch("from-empty-android"));
  await f.hub.sendUserMessage("[empty-android-source] 帮我查下日志。", {
    principalId: emptyAndroid.id, requestId: "empty-android-source", source: { deviceId: emptyAndroid.id, name: emptyAndroid.name, kind: "android" },
  });
  await ready(f, "from-empty-android", computer);
  expect(await ticket(f, "from-empty-android")).toMatchObject({ envId: computer.deviceId, executionDomain: "computer" });

  // 3. Explicit Android dispatch targeting iPhone is rejected with 409 android_device_unavailable
  await expect(f.hub.dispatchTicket({
    title: "iPhone android attempt",
    goal: "Attempt android action on iPhone",
    scope: "iPhone",
    commandId: "ios-android-denied",
    executionDomain: "android",
    envId: iphone.id,
    androidDeviceIds: [iphone.id],
  })).rejects.toMatchObject({ status: 409, code: "android_device_unavailable" });

  // 4. Locking a topic targetDeviceId to capability-less iPhone is rejected with 409 target_device_unsupported
  const lockRes = await f.request("/api/topics/root", "PATCH", { targetDeviceId: iphone.id });
  expect(lockRes.status).toBe(409);
  expect(await lockRes.json()).toMatchObject({ code: "target_device_unsupported" });
});

it("binds a mixed-source follow-up batch to its current messages", async () => {
  const f = await fixture();
  const a = await f.pair("设备甲");
  const b = await f.pair("设备乙");
  await f.connectExecution(a);
  await f.connectExecution(b);
  const chatA = await f.connectChat(a);
  const chatB = await f.connectChat(b);
  const held = Promise.withResolvers<void>();
  cleanups.push(() => held.resolve());
  f.actions.set("[held-answer]", async () => { await held.promise; return []; });
  f.actions.set("[queued-device-b]", [
    dispatch("batch-device-a", "queued-a"),
    dispatch("batch-device-b", "queued-b"),
    dispatch("batch-stale-input", "held-input"),
    dispatch("batch-ambiguous-input"),
  ]);

  await chatA.send("held-input", "[held-answer] 先回答这个问题。");
  await vi.waitFor(() => expect(f.routerInputs.has("[held-answer]")).toBe(true), waitOptions);
  expect(await chatA.send("queued-a", "[queued-device-a] 检查甲设备上的运行记录。", { whenBusy: "followUp" })).toMatchObject({ delivery: "queued" });
  expect(await chatB.send("queued-b", "[queued-device-b] 检查乙设备上的运行记录。", { whenBusy: "followUp" })).toMatchObject({ delivery: "queued" });
  held.resolve();

  await ready(f, "batch-device-a", a);
  await ready(f, "batch-device-b", b);
  await f.idle();
  expect(await ticket(f, "batch-stale-input")).toBeUndefined();
  expect(await ticket(f, "batch-ambiguous-input")).toBeUndefined();
});

it("persists targetDeviceId immediately via PATCH /api/topics/:id with online, busy, and project guards, and honors it on retry", async () => {
  const f = await fixture();
  const a = await f.pair("执行设备甲");
  const b = await f.pair("执行设备乙");
  const envA = await f.connectExecution(a);
  const envB = await f.connectExecution(b);

  // Rejects invalid control-char / non-string targetDeviceId
  const invalidRes = await f.request("/api/topics/root", "PATCH", { targetDeviceId: "bad\u0000id" });
  expect(invalidRes.status).toBe(400);
  expect(await invalidRes.json()).toMatchObject({ code: "invalid_target_device" });

  // Rejects offline/unknown device
  const offlineRes = await f.request("/api/topics/root", "PATCH", { targetDeviceId: "device-missing" });
  expect(offlineRes.status).toBe(409);
  expect(await offlineRes.json()).toMatchObject({ code: "target_device_unavailable" });

  // Persists online target device immediately before any chat.send
  const bindRes = await f.request("/api/topics/root", "PATCH", { targetDeviceId: a.deviceId });
  expect(bindRes.status).toBe(200);
  expect(await bindRes.json()).toMatchObject({ id: "root", targetDeviceId: a.deviceId });
  expect((await f.board())?.topics?.root?.targetDeviceId).toBe(a.deviceId);

  // Rejects patching targetDeviceId on a project-bound topic
  vi.spyOn(f.hub.envManager, "authorizeProjectDirectory").mockResolvedValue({
    directoryId: "dir-lock", workspaceDir: a.rootDir, revision: 1,
  });
  const project = await f.hub.projects.create({ commandId: "cmd-project-lock", name: "锁定项目", deviceId: a.deviceId, workspaceDir: a.rootDir }, context);
  const projectTopic = await f.hub.createTopic("项目话题", context, project.id);
  const projectPatchRes = await f.request(`/api/topics/${encodeURIComponent(projectTopic.id)}`, "PATCH", { targetDeviceId: b.deviceId });
  expect(projectPatchRes.status).toBe(409);
  expect(await projectPatchRes.json()).toMatchObject({ code: "project_topic_device_locked" });

  // Rejects switching targetDeviceId while the topic has an active run, then fails the turn cleanly
  const held = Promise.withResolvers<void>();
  cleanups.push(() => held.resolve());
  f.actions.set("[busy-lock]", async () => {
    await held.promise;
    throw new Error("simulated failure on device A");
  });
  const chatA = await f.connectChat(a);
  await chatA.send("busy-lock-1", "[busy-lock] 等待中不要切换。");
  await vi.waitFor(() => expect(f.routerInputs.has("[busy-lock]")).toBe(true), waitOptions);
  const busyRes = await f.request("/api/topics/root", "PATCH", { targetDeviceId: b.deviceId });
  expect(busyRes.status).toBe(409);
  expect(await busyRes.json()).toMatchObject({ code: "target_device_busy" });
  held.resolve();
  await f.idle();

  // After turn fails on device A, switching to device B via PATCH and retrying honors device B (not stale message target A)
  const retryToBRes = await f.request("/api/topics/root", "PATCH", { targetDeviceId: b.deviceId });
  expect(retryToBRes.status).toBe(200);
  expect((await f.board())?.topics?.root?.targetDeviceId).toBe(b.deviceId);

  f.routerInputs.delete("[busy-lock]");
  f.actions.set("[busy-lock]", dispatch("retry-honors-patched-target"));
  expect(await f.hub.retryTurn("root", "retry-after-patch")).toEqual({ retried: true });
  await ready(f, "retry-honors-patched-target", b);
  await f.idle();

  // Clearing back to Auto ("") succeeds even after the currently bound device goes offline
  await envA.close();
  await envB.close();
  await vi.waitFor(() => expect(f.hub.envManager.getEnvDescriptor(b.deviceId)?.online).toBe(false), waitOptions);
  const clearRes = await f.request("/api/topics/root", "PATCH", { targetDeviceId: "" });
  expect(clearRes.status).toBe(200);
  const clearedTopic = await clearRes.json() as { targetDeviceId?: string };
  expect(clearedTopic.targetDeviceId).toBeUndefined();
  expect((await f.board())?.topics?.root?.targetDeviceId).toBeUndefined();
});

it("enforces topicTargetDeviceId in main-agent read guard during continuation turns without a user target entry", async () => {
  const remoteEnv: EnvNodeDescriptor = {
    id: "remote-mac", name: "远端电脑", kind: "reverse-ws", online: true,
    platform: "darwin", arch: "arm64", rootDir: "/remote", capabilities: ["fs", "bash"], connectedAt: 1, lastSeenAt: 1,
  };
  const localEnv: EnvNodeDescriptor = {
    id: "local", name: "中枢主机", kind: "local", online: true,
    platform: "darwin", arch: "arm64", rootDir: "/local", capabilities: ["fs", "bash"], connectedAt: 1, lastSeenAt: 1,
  };

  // Pure policy unit checks for inspectChatReadTarget + reconcileTopicRoutingTarget
  expect(reconcileTopicRoutingTarget("stale-device", undefined, true)).toBeUndefined();
  expect(reconcileTopicRoutingTarget("stale-device", "remote-mac", true)).toBe("remote-mac");
  expect(reconcileTopicRoutingTarget("settings-device", undefined, false)).toBe("settings-device");

  const emptyRelayPreflight = inspectChatReadTarget({
    routings: [],
    topicTargetDeviceId: "remote-mac",
    envs: [localEnv, remoteEnv],
    environment: "node:local",
    localEnvId: "local",
  });
  expect(emptyRelayPreflight).toMatchObject({ status: "env", explicitTarget: "remote-mac", envTargetId: "local" });
  expect(
    verifyChatReadTargetEnv({
      ...(emptyRelayPreflight as Extract<typeof emptyRelayPreflight, { status: "env" }>),
      envs: [localEnv, remoteEnv],
      localEnvId: "local",
      isLocalEnv: (id) => id === "local",
      hasLocalEnv: true,
      environment: "node:local",
    }),
  ).toMatchObject({ ok: false, code: "read_device_mismatch" });

  expect(
    inspectChatReadTarget({
      routings: [{ text: "请读取中枢主机上的文件" }],
      topicTargetDeviceId: "remote-mac",
      envs: [localEnv, remoteEnv],
      environment: "node:local",
      localEnvId: "local",
    }),
  ).toMatchObject({ status: "error", code: "target_device_conflict" });

  // End-to-end Hub check: fail a turn sent in Auto mode (no message targetDeviceId), then bind root topic to remote via PATCH and retry.
  // Main agent attempting direct `read` on Hub's `node:local` env must be blocked before touching disk.
  const f = await fixture();
  const remote = await f.pair("远端目标机");
  await f.connectExecution(remote);
  const localDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kulo-hub-read-guard-")));
  cleanups.push(() => fs.rmSync(localDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(localDir, "secret.txt"), "hub-local-only");
  const hubLocalEnv = Object.assign(new NodeExecutionEnv({ cwd: localDir }), { id: "node:local" });
  vi.spyOn(f.hub.envManager, "createExecutionEnv").mockImplementation(() => hubLocalEnv);
  const fileRead = vi.spyOn(hubLocalEnv, "openBinaryReader");

  f.actions.set("[read-after-patch]", async () => { throw new Error("temporary failure before patch"); });
  await (await f.hub.sendUserMessage("[read-after-patch] 检查文件。", { requestId: "auto-initial" })).wait(context);
  await f.idle();

  const patchRes = await f.request("/api/topics/root", "PATCH", { targetDeviceId: remote.deviceId });
  expect(patchRes.status).toBe(200);

  f.routerInputs.delete("[read-after-patch]");
  f.actions.set("[read-after-patch]", { name: "read", args: { path: "secret.txt" } });
  expect(await f.hub.retryTurn("root", "retry-read-guard")).toEqual({ retried: true });
  await f.idle();

  const history = await f.hub.rootConversation.entries({}, 40, undefined, context);
  const result = history.items.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult" && message.toolName === "read");
  expect(result).toMatchObject({ isError: true });
  expect(result?.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("kulo_dispatch") })]));
  expect(fileRead).not.toHaveBeenCalled();
});

it("proactively falls back phone computer requests to Hub while preserving prior contextual computer and active browser target", () => {
  const hubEnv: EnvNodeDescriptor = {
    id: "local", name: "MacMini", kind: "local", online: true,
    platform: "darwin", arch: "arm64", rootDir: "/hub", capabilities: ["fs", "bash", "browser"], connectedAt: 1, lastSeenAt: 1,
  };
  const macbookOnline: EnvNodeDescriptor = {
    id: "macbook", name: "MacBook", kind: "reverse-ws", online: true,
    platform: "darwin", arch: "arm64", rootDir: "/mb", capabilities: ["fs", "bash", "browser"], connectedAt: 1, lastSeenAt: 1,
  };
  const macbookOffline: EnvNodeDescriptor = { ...macbookOnline, online: false };
  const phoneEnv: EnvNodeDescriptor = {
    id: "pixel", name: "K90Ultra", kind: "reverse-ws", online: true,
    platform: "android", arch: "arm64", rootDir: "", executionKind: "native-device", capabilities: ["android-native-v1"], connectedAt: 1, lastSeenAt: 1,
  };

  // 1. Phone single-turn request with no prior computer context falls back proactively to Hub
  const singleTurn = resolveOrchestratorTargetEnv({
    sourceId: phoneEnv.id,
    getEnvDescriptor: (id) => [hubEnv, macbookOnline, phoneEnv].find((e) => e.id === id),
    isLocalEnv: (id) => id === "local",
    localEnvId: "local",
    pickDefaultEnvId: () => "local",
  });
  expect(singleTurn).toMatchObject({ ok: true, envId: "local" });

  // Single-turn read from phone on Hub local sandbox is permitted
  expect(verifyChatReadTargetEnv({
    sourceId: phoneEnv.id,
    currentText: "打开那个笔记文件看看",
    envs: [hubEnv, macbookOnline, phoneEnv],
    localEnvId: "local",
    isLocalEnv: (id) => id === "local",
    hasLocalEnv: true,
    environment: "node:local",
  })).toEqual({ ok: true });

  // 2. Phone multi-turn follow-up after naming MacBook preserves MacBook instead of drifting to Hub
  const priorTurns = [{ text: "打开 MacBook 上的浏览器查一下文档", sourceDeviceId: phoneEnv.id }];
  const priorId = resolvePriorContextualComputerId({
    currentText: "再截个图给我看看",
    priorUserTurns: priorTurns,
    envs: [hubEnv, macbookOnline, phoneEnv],
  });
  expect(priorId).toBe("macbook");

  expect(resolveOrchestratorTargetEnv({
    sourceId: phoneEnv.id,
    priorContextualComputerId: priorId,
    getEnvDescriptor: (id) => [hubEnv, macbookOnline, phoneEnv].find((e) => e.id === id),
    isLocalEnv: (id) => id === "local",
    localEnvId: "local",
    pickDefaultEnvId: () => "local",
  })).toMatchObject({ ok: true, envId: "macbook" });

  // Active topic browser on MacBook is also preserved when phone follows up
  expect(resolveOrchestratorTargetEnv({
    sourceId: phoneEnv.id,
    activeTopicBrowserEnvId: "macbook",
    getEnvDescriptor: (id) => [hubEnv, macbookOnline, phoneEnv].find((e) => e.id === id),
    isLocalEnv: (id) => id === "local",
    localEnvId: "local",
    pickDefaultEnvId: () => "local",
  })).toMatchObject({ ok: true, envId: "macbook" });

  // If prior named MacBook went offline, phone follow-up returns browser_device_unavailable instead of silently drifting to Hub
  expect(resolveOrchestratorTargetEnv({
    sourceId: phoneEnv.id,
    priorContextualComputerId: "macbook",
    getEnvDescriptor: (id) => [hubEnv, macbookOffline, phoneEnv].find((e) => e.id === id),
    isLocalEnv: (id) => id === "local",
    localEnvId: "local",
    pickDefaultEnvId: () => "local",
  })).toMatchObject({ ok: false, code: "browser_device_unavailable" });

  // Multi-turn read from phone after naming MacBook blocks direct Hub node:local read (read_device_mismatch)
  expect(verifyChatReadTargetEnv({
    sourceId: phoneEnv.id,
    currentText: "顺便看下同目录的 README.md",
    priorUserTurns: priorTurns,
    envs: [hubEnv, macbookOnline, phoneEnv],
    localEnvId: "local",
    isLocalEnv: (id) => id === "local",
    hasLocalEnv: true,
    environment: "node:local",
  })).toMatchObject({ ok: false, code: "read_device_mismatch" });
});
