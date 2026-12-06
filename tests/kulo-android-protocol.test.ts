import { once } from "node:events";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { EnvManager } from "@kulo/env";
import {
  ANDROID_ACTIONS,
  ANDROID_CATALOG_VERSION,
  ANDROID_INITIAL_ACTION_TOOLS,
  ANDROID_INITIAL_READ_TOOLS,
  ANDROID_INITIAL_TOOLS,
  ANDROID_MAX_RESULT,
  ANDROID_PERMISSION_GROUPS,
  ANDROID_TOOL_CATALOG,
  androidOperationPolicy,
  isAndroidArgs,
  isAndroidCancel,
  isAndroidControlResult,
  isAndroidEnvStatus,
  isAndroidRequest,
  isAndroidResult,
  type AndroidAction,
  type AndroidCancel,
  type AndroidEnvStatus,
  type AndroidNotificationClassification,
  type AndroidNotificationClassificationResult,
  type AndroidRequest,
  type AndroidResult,
} from "@kulo/protocol";
import { androidNotificationDecisionId } from "../packages/hub/src/android-notifications.js";
import { registerCleanup } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const REQ: AndroidRequest = {
  version: 1,
  hubId: "hub-1",
  deviceId: "phone-1",
  ticketId: "T-0001",
  conversationId: 12,
  runEpoch: 3,
  operationId: "android:stable-call",
  action: "screen",
  args: {},
  deadline: 1_800_000_000_000,
};

const STATUS: AndroidEnvStatus = {
  version: 1,
  catalogVersion: 3,
  enabled: false,
  paused: true,
  revision: 0,
  grants: ["device", "observe"],
  capabilities: [{ action: "screen", available: false, reason: "accessibility_unavailable" }],
};

const notifReq = (patch: Partial<AndroidNotificationClassification> = {}): AndroidNotificationClassification => ({
  version: 1,
  requestId: "request-one",
  bindingId: "binding-one",
  hubId: "hub-one",
  deviceId: "phone",
  ruleRevision: 3,
  notificationId: "a".repeat(64),
  notificationVersion: "b".repeat(64),
  ruleText: "保留有用通知，清除明确的广告",
  defaultRule: true,
  notification: {
    packageName: "example.messages",
    appName: "Messages",
    title: "Delivery",
    text: "Your parcel arrived",
    subtext: "",
    postedAtMs: 1_700_000_000_000,
    channelId: "deliveries",
    category: "msg",
    ongoing: false,
    clearable: true,
    groupSummary: false,
  },
  ...patch,
});

const notifRes = (v: AndroidNotificationClassification): AndroidNotificationClassificationResult => {
  const { notification: _n, ruleText: _r, defaultRule: _d, ...id } = v;
  return { ...id, decisionId: androidNotificationDecisionId(v), decision: { action: "retain" } };
};

async function openEnvFixture(grants: AndroidEnvStatus["grants"] = ["device"]) {
  const manager = new EnvManager({
    enableLocal: false,
    envTokens: { phone: "android-env-test", computer: "computer-env-test" },
  });
  await manager.start();
  registerCleanup(() => manager.close());
  manager.setDeviceConnectionLease("phone", "lease-one");
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => manager.handleEnvWebSocket(ws));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  registerCleanup(async () => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((r) => wss.close(() => server.close(() => r())));
  });
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  const status: AndroidEnvStatus = {
    version: 1,
    catalogVersion: 3,
    enabled: true,
    paused: false,
    revision: 1,
    grants,
    capabilities: ANDROID_TOOL_CATALOG.map((t) => ({ action: t.action, available: true })),
  };

  async function connect(lease = "lease-one") {
    const accepted = once(wss, "connection");
    const socket = new WebSocket(url);
    const received: Array<Record<string, any>> = [];
    socket.on("message", (d) => received.push(JSON.parse(d.toString())));
    await once(socket, "open");
    const [serverSocket] = (await accepted) as [WebSocket];
    const send = (msg: unknown) => socket.send(JSON.stringify(msg));
    send({
      type: "env.register",
      envId: "phone",
      token: "android-env-test",
      name: "Test Android",
      platform: "android",
      arch: "arm64",
      executionKind: "native-device",
      rootDir: "",
      capabilities: ["android-device"],
      connectionLease: lease,
    });
    await vi.waitFor(() => expect(received[0]).toEqual({ type: "hub.registered", envId: "phone" }));
    send({ type: "env.android_status", status });
    await vi.waitFor(() => expect(manager.getEnvDescriptor("phone")?.android).toEqual(status));
    registerCleanup(() => { socket.terminate(); });
    const waitMsg = async (type: string, nth = 1) => {
      await vi.waitFor(() => expect(received.filter((m) => m.type === type).length).toBeGreaterThanOrEqual(nth));
      return received.filter((m) => m.type === type)[nth - 1]!;
    };
    const sendCtrl = (requestId: string, controlId: string, extra: Record<string, unknown> = {}) =>
      send({
        type: "env.android_control_result",
        requestId,
        result: { version: 1, controlId, ticketId: "T-1", runEpoch: 3, quiescent: true, ...extra },
      });
    return { socket, serverSocket, received, send, waitMsg, sendCtrl };
  }

  const req = (patch: Partial<AndroidRequest> = {}): AndroidRequest => ({
    version: 1,
    hubId: "hub-one",
    deviceId: "phone",
    ticketId: "T-1",
    conversationId: 9,
    runEpoch: 3,
    operationId: "operation-one",
    action: "system_info",
    args: {},
    deadline: Date.now() + 10_000,
    ...patch,
  });
  const receipt = (v: AndroidRequest, patch: Partial<AndroidResult> = {}): AndroidResult => ({
    version: 1,
    action: v.action,
    operationId: v.operationId,
    ticketId: v.ticketId,
    runEpoch: v.runEpoch,
    status: "completed",
    data: { battery: 60 },
    ...patch,
  });
  return { manager, connect, req, receipt, status };
}

describe("Android Env protocol and deferred tool catalog (v3)", () => {
  it("exposes 66 Catalog v3 tools, 11 initial tools, JSON schemas, and notification rules", () => {
    expect(ANDROID_ACTIONS).toHaveLength(66);
    expect(new Set(ANDROID_ACTIONS).size).toBe(66);
    expect(ANDROID_CATALOG_VERSION).toBe(3);
    expect(ANDROID_PERMISSION_GROUPS).toHaveLength(40);
    expect(ANDROID_TOOL_CATALOG.map((t) => t.action)).toEqual(ANDROID_ACTIONS);
    expect(ANDROID_ACTIONS).toEqual(expect.arrayContaining([
      "screen", "tap", "type", "scroll", "key", "tap_xy", "open", "intent", "collect", "handoff",
      "apps", "wait_for", "gesture", "virtual_screen", "app_exit_info", "privacy_usage",
      "settings_restore", "notifications_query", "calendar_query", "contacts_query", "file_export",
      "sensor", "bluetooth", "nfc", "infrared", "process_memory", "compute_run",
    ]));
    for (const old of [
      "observe", "screenshot", "sequence", "verification", "input_text",
      "open_app", "open_settings", "node_action", "global_action",
    ]) {
      expect(ANDROID_ACTIONS).not.toContain(old);
    }
    expect(ANDROID_INITIAL_READ_TOOLS).toEqual([
      "android_capabilities", "android_system_info", "android_screen", "android_apps", "android_wait_for",
    ]);
    expect(ANDROID_INITIAL_ACTION_TOOLS).toEqual([
      "android_tap", "android_type", "android_scroll", "android_key", "android_open", "android_intent",
    ]);
    expect(ANDROID_INITIAL_TOOLS).toHaveLength(11);
    expect([...ANDROID_INITIAL_TOOLS].sort())
      .toEqual([...ANDROID_INITIAL_READ_TOOLS, ...ANDROID_INITIAL_ACTION_TOOLS].sort());
    const nonDeferred = ANDROID_TOOL_CATALOG.filter((t) => !t.deferred);
    expect(nonDeferred).toHaveLength(11);
    expect(nonDeferred.map((t) => t.name)).toEqual(expect.arrayContaining([...ANDROID_INITIAL_TOOLS]));

    const byAction = (a: AndroidAction) => ANDROID_TOOL_CATALOG.find((t) => t.action === a)!;
    expect(byAction("tap")).toMatchObject({ mutating: true, screen: true, permissions: ["observe", "control"], deferred: false });
    expect(byAction("collect")).toMatchObject({ mutating: true, screen: true, permissions: ["observe", "control"], deferred: true });
    expect(byAction("open")).toMatchObject({ mutating: true, screen: false, permissionSelector: "display", deferred: false });
    expect(byAction("intent")).toMatchObject({ mutating: true, screen: false, permissionSelector: "kind", deferred: false });
    expect(byAction("settings_get").mutating).toBe(false);
    for (const a of ["notification_rules", "notification_channels", "notify"] as const) {
      expect(byAction(a).deferred).toBe(true);
    }
    for (const tool of ANDROID_TOOL_CATALOG) {
      expect(tool.name).toBe(`android_${tool.action}`);
      expect(tool.description).not.toMatch(/Droy|DSH/);
      expect(tool.parameters).toMatchObject({ type: "object", additionalProperties: false });
    }
    expect(byAction("type").parameters.required).toEqual(["screen", "id", "text"]);
    expect(byAction("type").parameters.properties?.id).not.toHaveProperty("required");
    expect(byAction("gesture").parameters.required).toEqual(["screen", "pointers"]);
    expect(byAction("gesture").parameters.properties?.pointers?.items?.required).toEqual(["points"]);
    expect(byAction("gesture").parameters.properties?.pointers?.items?.additionalProperties).toBe(false);
  });

  it("validates typed arguments, requests, receipts, status payloads, controls, and policies", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const wavRef = {
      resourceId: "att_audiofixture",
      uri: "/api/uploads/att_audiofixture",
      name: "proof.wav",
      bytes: 44,
      mimeType: "audio/wav",
      sha256: "a".repeat(64),
    };
    const assetRef = {
      asset: { id: "att_audiofixture", name: "proof.wav", size: 44, kind: "audio", url: "/api/uploads/att_audiofixture" },
    };
    const argCases: Array<[AndroidAction, unknown, boolean]> = [
      ["screen", {}, true],
      ["screen", { image: true, detail: false, marks: true }, true],
      ["screen", { image: "yes" }, false],
      ["type", { screen: "s1", id: 3, text: "hello", replace: true, submit: true }, true],
      ["type", { id: 3, text: "missing screen" }, false],
      ["type", { screen: "s1", id: 3, text: 42 }, false],
      ["type", { screen: "s1", id: 1, text: "x".repeat(128 * 1024) }, false],
      ["tap", { screen: "s1", id: 2, long: true }, true],
      ["tap", { screen: "s1", id: 0 }, false],
      ["tap", { screen: "s1", id: 2, command: "arbitrary shell" }, false],
      ["tap_xy", { screen: "s1", x: 120, y: 240, long: false }, true],
      ["tap_xy", { screen: "s1", x: 12.5, y: 240 }, false],
      ["tap_xy", { screen: "s1", x: NaN, y: 10 }, false],
      ["scroll", { screen: "s1", direction: "down", id: 5 }, true],
      ["scroll", { screen: "s1", direction: "diagonal" }, false],
      ["key", { key: "back" }, true],
      ["key", { key: "power" }, false],
      ["collect", { screen: "s1", maxPages: 15, until: "底部" }, true],
      ["collect", { screen: "s1", maxPages: 31 }, false],
      ["handoff", { kind: "captcha", reason: "请完成滑块验证", targetPackage: "com.shop" }, true],
      ["intent", { kind: "alarm", hour: 7, minute: 30, message: "起床" }, true],
      ["intent", { kind: "alarm", hour: 25, minute: 0 }, false],
      ["capabilities", { device_id: "unapproved-phone" }, false],
      ["settings_set", { name: "airplane_mode", value: 1 }, false],
      ["open", { packageName: "test.app", display: "auto" }, true],
      ["open", { packageName: "test.app", display: "main" }, true],
      ["open", { packageName: "test.app", display: "virtual" }, true],
      ["open", { url: "https://example.com" }, true],
      ["compute_run", { code: "return input", input: { nested: [null, true, 3, { values: ["hello"] }] } }, true],
      ["compute_run", { code: "return input", input: new Date() }, false],
      ["compute_run", { code: "return input", input: { value: Infinity } }, false],
      ["compute_run", { code: "return input", input: Array(257).fill(1) }, false],
      ["compute_run", { code: "return input", scriptPath: "/tmp/file" }, false],
      ["compute_run", { code: "x".repeat(16_385) }, false],
      ["compute_run", { code: "return input", input: cycle }, false],
      ["audio_transcribe", { audioRef: wavRef }, true],
      ["audio_transcribe", { audioRef: assetRef }, true],
      ["audio_transcribe", { audioRef: { id: "att_audiofixture", token: "unapproved" } }, false],
      ["notification_channels", {}, true],
      ["notification_channels", { operation: "setAppChannel" }, false],
      ["notify", { operation: "send", noticeKey: "result", text: "Done", destinations: [{ channel: "system" }] }, true],
      ["notify", { operation: "send", noticeKey: "result", text: "Done", destinations: [{ channel: "pet" }] }, false],
    ];
    for (const [action, args, ok] of argCases) {
      expect(isAndroidArgs(action, args), action).toBe(ok);
    }

    expect(isAndroidRequest(REQ)).toBe(true);
    for (const patch of [
      { version: 2 }, { hubId: "../hub" }, { deviceId: "phone\nother" }, { ticketId: "" },
      { operationId: "x".repeat(129) }, { runEpoch: -1 }, { conversationId: 1.5 },
      { deadline: Infinity }, { deadline: 0 }, { platform: "android" }, { action: "bash" },
      { args: cycle }, { args: new Date() },
    ]) {
      expect(isAndroidRequest({ ...REQ, ...patch })).toBe(false);
    }

    const baseRes = {
      version: 1, operationId: REQ.operationId, ticketId: REQ.ticketId,
      runEpoch: REQ.runEpoch, action: REQ.action, status: "completed",
    };
    const okRes = { ...baseRes, data: { screen: "s2", packageName: "test.app" } };
    expect(isAndroidResult(okRes, REQ)).toBe(true);
    for (const patch of [
      { operationId: "other" }, { ticketId: "T-0002" }, { runEpoch: 2 }, { action: "tap" },
      { status: "success" }, { extra: true }, { status: "failed" },
      { error: { code: "FAILED", message: "not a success" } },
      { data: { image: "x".repeat(ANDROID_MAX_RESULT) } }, { data: "图".repeat(400_000) }, { data: cycle },
    ]) {
      expect(isAndroidResult({ ...okRes, ...patch }, REQ)).toBe(false);
    }
    for (const valid of [
      { ...okRes, status: "failed", error: { code: "stale_snapshot", message: "Observe again" } },
      { ...baseRes, status: "cancelled" },
      { ...baseRes, status: "unknown", error: { code: "outcome_unknown", message: "Inspect receipt" } },
      { ...baseRes, data: { attachment: { url: "/api/uploads/att_fixture", mimeType: "image/jpeg" } } },
    ]) {
      expect(isAndroidResult(valid, REQ)).toBe(true);
    }

    expect(isAndroidEnvStatus(STATUS)).toBe(true);
    const activeOp = { ticketId: "T-0001", runEpoch: 3, operationId: "op-1", action: "screen", state: "running" };
    const capRes = { ticketId: "T-0001", kind: "audio_capture", id: "capture-1", state: "running" };
    for (const [patch, ok] of [
      [{ catalogVersion: 2 as unknown as 3 }, false],
      [{ enabled: true, active: activeOp }, true],
      [{ capabilities: [...STATUS.capabilities, ...STATUS.capabilities] }, false],
      [{ capabilities: [{ action: "sensor", available: true }] }, true],
      [{ capabilities: [{ action: "screen", available: "yes" }] }, false],
      [{ capabilities: [{ action: "screen", available: true, permissions: ["all"] }] }, false],
      [{ grants: ["observe", "observe"] }, false],
      [{ revision: -1 }, false],
      [{ resources: [capRes] }, true],
      [{ resources: [{ ...capRes, ticketId: "../task" }] }, false],
      [{ resources: [{ ...capRes, filePath: "/private" }] }, false],
    ] as const) {
      expect(isAndroidEnvStatus({ ...STATUS, ...patch })).toBe(ok);
    }

    const cancel = { version: 1, controlId: "cancel-1", ticketId: "T-0001", runEpoch: 3, reason: "Stop" };
    expect(isAndroidCancel(cancel)).toBe(true);
    expect(isAndroidCancel({ ...cancel, operationId: "unrelated" })).toBe(false);
    expect(isAndroidCancel({ ...cancel, ticketId: "*" })).toBe(false);
    const ctrl = { version: 1, controlId: "cancel-1", ticketId: "T-0001", runEpoch: 3, quiescent: false };
    for (const [patch, ok] of [
      [{}, true],
      [{ quiescent: true }, true],
      [{ quiescent: "true" }, false],
      [{ runEpoch: 3.5 }, false],
      [{ epochQuiescent: true, resourcesRetained: true }, true],
      [{ epochQuiescent: false, resourcesRetained: true }, false],
      [{ quiescent: true, epochQuiescent: true, resourcesRetained: true }, false],
    ] as const) {
      expect(isAndroidControlResult({ ...ctrl, ...patch })).toBe(ok);
    }

    const policies: Array<[AndroidAction, Record<string, unknown>, Record<string, unknown>]> = [
      ["screen", {}, { permissions: ["observe"], mutating: false }],
      ["screen", { image: true }, { permissions: ["observe", "screenshot"], mutating: false }],
      ["open", { packageName: "io.kulo.fixture" }, { permissions: ["apps"] }],
      ["open", { packageName: "io.kulo.fixture", display: "virtual" }, { permissions: ["apps", "observe", "control"] }],
      ["intent", { kind: "alarm", hour: 7, minute: 0 }, { permissions: ["apps"] }],
      ["intent", { kind: "settings", page: "wifi" }, { permissions: ["observe", "control"] }],
      ["virtual_screen", { operation: "status" }, { permissions: ["observe"], mutating: false, localStatus: true }],
      ["virtual_screen", { operation: "stop" }, { permissions: ["observe"], cleanup: true }],
      ["audio_start", { source: "microphone" }, { permissions: ["audioMicrophone"], mutating: true }],
      ["audio_start", { source: "playback", scope: "system" }, { permissions: ["audioPlayback"] }],
      ["process_memory", { operation: "open" }, { permissions: ["apps", "memoryRead"], mutating: false }],
      ["process_memory", { operation: "open", mode: "read_write" }, { permissions: ["apps", "memoryRead", "memoryWrite"], mutating: true }],
      ["nfc", { operation: "page_write" }, { permissions: ["nfcRead", "nfcWrite"], mutating: true }],
      ["nfc", { operation: "status" }, { permissions: [], mutating: false }],
      ["nfc", { operation: "close" }, { permissions: [], cleanup: true }],
      ["audio_stop", { captureId: "capture-one" }, { cleanup: true }],
      ["audio_transcribe", { operation: "status" }, { mutating: false }],
      ["audio_transcribe", {}, { mutating: true }],
      ["sensor", { operation: "read", sensorType: 19 }, { permissions: ["sensors", "sensorsActivity"] }],
      ["sensor", { operation: "read", sensorType: 21 }, { permissions: ["sensors", "sensorsBody"] }],
      ["device_shortcut", { operation: "create", target: "infrared" }, { permissions: ["deviceDataWrite", "infrared"] }],
      ["notification_rules", { operation: "archive" }, { mutating: false }],
      ["notification_rules", { operation: "configure", enabled: true }, { mutating: true }],
    ];
    for (const [action, args, expected] of policies) {
      expect(androidOperationPolicy(action, args), action).toMatchObject(expected);
    }
  });
});

describe("native Android Env WebSocket transport", () => {
  it("enforces catalog, remaining budget, bad receipts, cancel quiescence, park, abort, and expiry", async () => {
    const f = await openEnvFixture();
    f.status.resources = [{ ticketId: "T-1", kind: "audio_capture", id: "capture-one", state: "recording" }];
    const node = await f.connect();
    expect(f.manager.getEnvDescriptor("phone")?.capabilities).toEqual([
      "android-device", "android-native-v1", ...ANDROID_TOOL_CATALOG.map((t) => `android:${t.action}`),
    ]);
    expect(f.manager.getEnvDescriptor("phone")?.android?.resources).toEqual(f.status.resources);
    expect(() => f.manager.createExecutionEnv("phone", "")).toThrow("does not support Pi Env");

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const r = f.req({ deadline: now + 120_000 });
    const first = f.manager.requestAndroid("phone", r);
    const s1 = await node.waitMsg("hub.android_request", 1);
    expect(s1.request).toEqual(r);
    expect(s1.budgetMs).toBe(120_000);
    node.send({ type: "env.android_result", requestId: s1.requestId, result: f.receipt(r) });
    expect(await first).toEqual(f.receipt(r));
    expect(node.received.map((m) => m.type)).not.toContain("hub.open_stream");

    clock.mockReturnValue(now + 20_000);
    const second = f.manager.requestAndroid("phone", r);
    const s2 = await node.waitMsg("hub.android_request", 2);
    expect(s2.budgetMs).toBe(100_000);
    expect(r.deadline).toBe(now + 120_000);
    node.send({ type: "env.android_result", requestId: s2.requestId, result: f.receipt(r) });
    await second;

    clock.mockReturnValue(now + 120_001);
    await expect(f.manager.requestAndroid("phone", r)).rejects.toThrow("expired");
    await expect(f.manager.requestAndroid("phone", f.req({ deadline: Date.now() + 120_001 }))).rejects.toThrow("invalid");
    await expect(f.manager.requestAndroid("phone", f.req({ deviceId: "other" }))).rejects.toThrow("Invalid Android");
    clock.mockRestore();

    const badFail = expect(f.manager.requestAndroid("phone", f.req())).rejects.toThrow("Invalid Android operation response");
    const s3 = await node.waitMsg("hub.android_request", 3);
    node.send({ type: "env.android_result", requestId: s3.requestId, result: f.receipt(f.req(), { runEpoch: 2 }) });
    await badFail;

    const cancelReq: AndroidCancel = { version: 1, controlId: "control-one", ticketId: "T-1", runEpoch: 3, reason: "Stop" };
    const stopping = f.manager.cancelAndroid("phone", cancelReq);
    const c1 = await node.waitMsg("hub.android_cancel", 1);
    node.sendCtrl(c1.requestId, "control-one", { quiescent: false });
    expect(await stopping).toMatchObject({ quiescent: false });

    const badCancel = expect(f.manager.cancelAndroid("phone", { ...cancelReq, controlId: "control-two" }))
      .rejects.toThrow("Invalid Android stop response");
    const c2 = await node.waitMsg("hub.android_cancel", 2);
    node.sendCtrl(c2.requestId, "control-two", { ticketId: "T-other" });
    await badCancel;

    const parked = f.manager.cancelAndroid("phone", { ...cancelReq, controlId: "park-one", reason: "task_epoch_parked" });
    const c3 = await node.waitMsg("hub.android_cancel", 3);
    const retained = { quiescent: false, epochQuiescent: true, resourcesRetained: true };
    node.sendCtrl(c3.requestId, "park-one", retained);
    expect(await parked).toMatchObject({ controlId: "park-one", ...retained });

    const ac = new AbortController();
    const aborted = expect(f.manager.requestAndroid("phone", f.req(), ac.signal)).rejects.toThrow("cancelled");
    ac.abort();
    await aborted;
    const c4 = await node.waitMsg("hub.android_cancel", 4);
    node.sendCtrl(c4.requestId, c4.request.controlId);

    const expiring = f.req({ operationId: "o".repeat(128), deadline: Date.now() + 250 });
    await expect(f.manager.requestAndroid("phone", expiring)).rejects.toThrow("not confirmed before its deadline");
    const c5 = await node.waitMsg("hub.android_cancel", 5);
    expect(c5.request.controlId.length).toBeLessThanOrEqual(128);
    node.sendCtrl(c5.requestId, c5.request.controlId);
    await expect(f.manager.requestAndroid("phone", expiring)).rejects.toThrow("expired");
    expect(node.received.filter((m) => m.type === "hub.android_request")).toHaveLength(5);
  });

  it("fences replacement sockets, leases, oversized frames, removal, and notification transport", async () => {
    const f = await openEnvFixture(["device", "notifications"]);
    const first = await f.connect();
    const r1 = f.req();
    const p1 = expect(f.manager.requestAndroid("phone", r1)).rejects.toThrow("reconnected");
    const oldSent = await first.waitMsg("hub.android_request", 1);
    const second = await f.connect();
    await p1;

    const r2 = f.req({ operationId: "operation-two" });
    const p2 = f.manager.requestAndroid("phone", r2);
    const curSent = await second.waitMsg("hub.android_request", 1);
    const spoof = Buffer.from(JSON.stringify({ type: "env.android_result", requestId: curSent.requestId, result: f.receipt(r2) }));
    first.serverSocket.emit("message", spoof, false);
    second.send({ type: "env.android_result", requestId: oldSent.requestId, result: f.receipt(r1) });
    second.send({ type: "env.android_result", requestId: curSent.requestId, result: f.receipt(r2, { data: { current: true } }) });
    expect(await p2).toMatchObject({ data: { current: true } });

    const classify = vi.fn(async (v: AndroidNotificationClassification) => notifRes(v));
    f.manager.setAndroidNotificationClassifier(classify);
    second.send({ type: "env.notification_classify", request: notifReq() });
    expect((await second.waitMsg("hub.notification_decision", 1)).result).toEqual(notifRes(notifReq()));
    expect(classify).toHaveBeenCalledTimes(1);

    let sig!: AbortSignal;
    let finish!: (v: AndroidNotificationClassificationResult) => void;
    f.manager.setAndroidNotificationClassifier((_r, s) => {
      sig = s;
      return new Promise((resolve) => { finish = resolve; });
    });
    second.send({ type: "env.notification_classify", request: notifReq({ requestId: "r-cancel" }) });
    await vi.waitFor(() => expect(sig).toBeDefined());
    second.send({ type: "env.notification_cancel", requestId: "r-cancel", bindingId: "wrong" });
    await new Promise((r) => setTimeout(r, 10));
    expect(sig.aborted).toBe(false);
    second.send({ type: "env.notification_cancel", requestId: "r-cancel", bindingId: "binding-one" });
    await vi.waitFor(() => expect(sig.aborted).toBe(true));

    sig = undefined as unknown as AbortSignal;
    second.send({ type: "env.notification_classify", request: notifReq({ requestId: "r-revoke" }) });
    await vi.waitFor(() => expect(sig).toBeDefined());
    second.send({ type: "env.android_status", status: { ...f.status, revision: 2, grants: [] } });
    await vi.waitFor(() => expect(sig.aborted).toBe(true));
    finish(notifRes(notifReq({ requestId: "r-revoke" })));
    await new Promise((r) => setTimeout(r, 10));
    expect(second.received.filter((m) => m.type === "hub.notification_decision")).toHaveLength(1);
    second.send({ type: "env.notification_classify", request: notifReq({ requestId: "unauth" }) });
    expect((await second.waitMsg("hub.notification_decision", 2)).result?.error).toBe("notification_permission_required");

    const pOver = expect(f.manager.requestAndroid("phone", f.req())).rejects.toThrow("disconnected");
    const closedOver = once(second.socket, "close");
    second.send({ type: "env.android_result", requestId: "unknown", data: "x".repeat(1024 * 1024 + 4096) });
    expect((await closedOver)[0]).toBe(4002);
    await pOver;

    const third = await f.connect();
    sig = undefined as unknown as AbortSignal;
    third.send({ type: "env.notification_classify", request: notifReq({ requestId: "r-lease" }) });
    await vi.waitFor(() => expect(sig).toBeDefined());
    const pLease = expect(f.manager.requestAndroid("phone", f.req())).rejects.toThrow("lease changed");
    f.manager.setDeviceConnectionLease("phone", "lease-two");
    expect(sig.aborted).toBe(true);
    await pLease;
    await expect(f.manager.requestAndroid("phone", f.req())).rejects.toThrow("lease changed");
    const closedLease = once(third.socket, "close");
    third.send({ type: "env.android_status", status: { ...f.status, revision: 3 } });
    expect((await closedLease)[0]).toBe(4009);

    const fourth = await f.connect("lease-two");
    const spy = vi.fn();
    f.manager.setAndroidNotificationClassifier(spy);
    const closedBad = once(fourth.socket, "close");
    fourth.send({ type: "env.notification_classify", request: notifReq({ deviceId: "other-phone" }) });
    expect((await closedBad)[0]).toBe(4002);
    expect(spy).not.toHaveBeenCalled();

    const fifth = await f.connect("lease-two");
    const pRemove = expect(f.manager.requestAndroid("phone", f.req())).rejects.toThrow("removed");
    f.manager.removeDevice("phone");
    await pRemove;
    expect(f.manager.getEnvDescriptor("phone")).toBeUndefined();
    fifth.socket.terminate();
  });
});
