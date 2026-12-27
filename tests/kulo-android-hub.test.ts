import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EnvManager } from "@kulo/env";
import {
  ANDROID_ACTIONS, ANDROID_CATALOG_VERSION, ANDROID_INITIAL_ACTION_TOOLS,
  ANDROID_INITIAL_READ_TOOLS, ANDROID_INITIAL_TOOLS as INIT, ANDROID_MAX_RESULT,
  ANDROID_PERMISSION_GROUPS, ANDROID_TOOL_CATALOG as CAT, androidOperationPolicy,
  isAndroidArgs as isA, isAndroidCancel as isCan, isAndroidControlResult as isCtrl,
  isAndroidEnvStatus as isSt, isAndroidNotificationClassification as isCls,
  isAndroidNotificationClassificationResult as isNotifRes, isAndroidNotificationDecision as isDec,
  isAndroidRequest as isReq, isAndroidResult as isRes,
  isProtectedAndroidNotification, type AndroidAction, type AndroidCancel,
  type AndroidEnvStatus, type AndroidNotificationClassification as NotifReq,
  type AndroidNotificationClassificationResult as NotifRes, type AndroidRequest,
  type AndroidResult, type TicketRecord,
} from "@kulo/protocol";
import {
  androidNotificationDecisionId, KuloAndroidNotifications,
  parseAndroidNotificationDecision as parseDec,
} from "../packages/hub/src/android-notifications.js";
import { KuloStateDoc, ticketsShareWriteScope, toTicketCardView } from "../packages/hub/src/state.js";
import { startExternalAgentMcp } from "../packages/env/src/loopback-mcp-server.js";
import { createCapabilityKernel, type CapabilityCallContext } from "../packages/hub/src/capability-kernel.js";
import { McpOutputTurn } from "../packages/hub/src/external-agent-tools.js";
import { registerDataKey } from "../packages/hub/src/core/protected-sqlite.js";
import { isValidExternalToolRequestMessage } from "../packages/env/src/external-agent-validation.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  createHubFixture,
  sendAndWait, setExecutionTrustMode, textTurn, toolResults, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import {
  installMockExternalWorker, type MockExternalRunHelpers,
} from "./helpers/mock-external-worker.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { connectWsClient, listenServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, TINY_PNG, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
const SIG = () => new AbortController().signal;
const js = JSON.stringify;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b);
const is = (a: unknown, b: unknown, msg?: string) => expect(a, msg).toBe(b);
const con = (a: unknown, b: unknown) => expect(a).toContain(b);
const noc = (a: unknown, b: unknown) => expect(a).not.toContain(b);
const len = (a: unknown, n: number) => expect(a).toHaveLength(n);
const thr = (fn: () => unknown, m?: string | RegExp) => expect(fn).toThrow(m);
const rej = (p: unknown, m?: string | RegExp) => expect(p).rejects.toThrow(m);
const rejCode = (p: unknown, code: string) => expect(p).rejects.toMatchObject({ code });
const oc = (o: object) => expect.objectContaining(o);
const calls = (m: { mock: { calls: unknown[][] } }) => m.mock.calls.length;
const each = async <T>(xs: readonly T[], fn: (x: T) => Promise<unknown> | unknown) => {
  for (const x of xs) await fn(x);
};
const [SCR, NR, PA, PB, PH, SI, AT] = [
  "android_screen", "notification_rules", "phone-a", "phone-b",
  "phone", "system_info", "audio_transcribe",
];

afterEach(() => vi.restoreAllMocks());

const mkStatus = (grants: AndroidEnvStatus["grants"] = ["device", "observe", "control", "apps"]): AndroidEnvStatus => ({
  version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants,
  capabilities: CAT.map((t) => ({ action: t.action, available: true })),
});

const okReceipt = (
  r: { operationId: string; action: string; ticketId: string; runEpoch: number },
  data?: unknown, patch: Partial<AndroidResult> = {},
): AndroidResult => ({
  version: 1, operationId: r.operationId, action: r.action as AndroidAction,
  ticketId: r.ticketId, runEpoch: r.runEpoch, status: "completed",
  ...(data === undefined ? {} : { data }), ...patch,
});

const notifReq = (patch: Partial<NotifReq> = {}): NotifReq => ({
  version: 1, requestId: "req-1", bindingId: "bind-1", hubId: "hub-1", deviceId: PH,
  ruleRevision: 3, notificationId: "a".repeat(64), notificationVersion: "b".repeat(64),
  ruleText: "keep useful, clear ads", defaultRule: true,
  notification: {
    packageName: "ex.msg", appName: "Msg", title: "Delivery", text: "Parcel arrived",
    subtext: "", postedAtMs: 1_700_000_000_000, channelId: "ch", category: "msg",
    ongoing: false, clearable: true, groupSummary: false,
  },
  ...patch,
});

const notifRes = (v: NotifReq): NotifRes => {
  const { notification: _n, ruleText: _r, defaultRule: _d, ...id } = v;
  return { ...id, decisionId: androidNotificationDecisionId(v), decision: { action: "retain" } };
};

function makeWav() {
  const b = Buffer.alloc(46);
  b.write("RIFF", 0);
  b.write("WAVEfmt ", 8);
  b.write("data", 36);
  [[4, 38], [16, 16], [24, 16000], [28, 32000], [40, 2]].forEach(([o, v]) => b.writeUInt32LE(v, o));
  [[20, 1], [22, 1], [32, 2], [34, 16]].forEach(([o, v]) => b.writeUInt16LE(v, o));
  return b;
}

async function openAndroidHub(textOnly = false) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : exists(p)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_ENV_TOKENS: "" });
  const initial: string[][] = [];
  const f = await createHubFixture({
    prefix: "kulo-and-", enableLocalEnv: false,
    scripted: {
      provider: "openai",
      models: [{ id: "m1", input: textOnly ? ["text"] : ["text", "image"] }],
      respond: () => textTurn("ok"),
    },
    config: {
      model: { defaultProvider: "openai", defaultModel: "m1", thinkingLevel: "off", apiKey: "" },
      roles: {},
    },
  });
  await setExecutionTrustMode(f.hub, "sandboxed");
  f.hub.setAndroidHubIdentity("test-android-hub");
  const status = mkStatus();
  const localNode = makeEnvDescriptor({
    id: "local", name: "local", kind: "local",
    platform: process.platform === "win32" ? "win32" : "darwin",
    arch: "arm64", rootDir: f.dir, executionKind: "node", capabilities: ["agent-shell"], online: true,
  });
  const phones = [PA, PB].map((id) => makeEnvDescriptor({
    id, name: id, kind: "reverse-ws", platform: "android", arch: "arm64", rootDir: "",
    executionKind: "native-device", capabilities: ["android-device", "android-native-v1"],
    android: structuredClone(status),
  }));
  const envs = [localNode, ...phones];
  const em = f.hub.envManager;
  vi.spyOn(em, "getEnvDescriptor").mockImplementation((id) => envs.find((p) => p.id === id));
  vi.spyOn(em, "listEnvs").mockImplementation(() => structuredClone(envs));
  const coder = await saveFixtureMember(f.hub);
  const fsCreate = vi.spyOn(em, "createWorkerExecutionEnv").mockImplementation(() => { throw new Error("no fs"); });
  const fsRelease = vi.spyOn(em, "releaseWorkerExecutionEnv").mockImplementation(async () => { throw new Error("no fs"); });
  const native = vi.spyOn(em, "requestAndroid").mockImplementation(async (_i, r) => okReceipt(r, { verified: true }));
  let quiescent = true;
  const cancel = vi.spyOn(em, "cancelAndroid").mockImplementation(async (_i, r) => ({
    version: 1, controlId: r.controlId, ticketId: r.ticketId, runEpoch: r.runEpoch, quiescent,
  }));
  let workerHandler: ((x: MockExternalRunHelpers) => Promise<void>) | undefined;
  const installWorker = (hub = f.hub) => installMockExternalWorker(hub, {
    kind: "opencode", confirmSelectedModel: true,
    onRun: async (x) => {
      initial.push([...(x.req.enabledMcpTools ?? [])]);
      if (workerHandler) {
        await workerHandler(x);
        return;
      }
      await x.callHubTool(hub, "kulo_android", { action: SI, args_json: js({ sections: ["battery"] }) });
      await x.callHubTool(hub, "kulo_android", { action: "collect", args_json: js({ screen: "s1" }) });
      await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    },
  });
  installWorker();
  const snap = () => f.hub.harness.snapshot(KuloStateDoc, BG);
  const done = (id: string, requireClean = true) => waitForTicketStatus(f.hub, id, "ready", { requireClean });
  const dispatch = (id: string, extra = {}) => f.hub.dispatchTicket({
    commandId: id, title: "t", goal: "g", scope: "s", memberId: coder.id, envId: PA, executionDomain: "android", ...extra,
  });
  const runT = async (id: string, extra = {}, clean = true) => done((await dispatch(id, extra)).id, clean);
  const upload = (name: string, mimeType: string, bytes: Buffer, ownerId = PA) =>
    f.hub.uploads.saveUpload({ name, mimeType, bytes, ownerId });
  const scopes = (id: string) => f.hub.uploads.getUpload(id)!.record.referenceScopes;
  const setData = (d: unknown) => native.mockImplementation(async (_i, r) => okReceipt(r, d));
  const onWorker = (fn: (x: MockExternalRunHelpers) => Promise<void>) => { workerHandler = fn; };
  return {
    ...f, coder, phones, envs, native, cancel, fsCreate, fsRelease, initial, snap, done, dispatch, runT,
    upload, scopes, setData, onWorker, installWorker, quiet: (v: boolean) => (quiescent = v),
    actions: () => native.mock.calls.map(([, r]) => r.action),
  };
}

function mkClassifier(output = '{"action":"retain"}', bg?: ReturnType<typeof vi.fn>) {
  const dir = useTempDir("kulo-notif-");
  const complete = bg ?? vi.fn().mockResolvedValue(output);
  const host = {
    stateDir: dir, hubId: () => "hub-1",
    redact: (t: string) => t.replaceAll("private-token", "[redacted]"),
    completeBackgroundJson: complete,
  };
  const open = () => {
    const s = new KuloAndroidNotifications(host);
    registerCleanup(() => s.close());
    return s;
  };
  const service = open();
  const file = path.join(dir, "android-notification-decisions.json");
  const run = (patch?: Partial<NotifReq>, ac = new AbortController()) => service.classify(notifReq(patch), ac.signal);
  return { service, open, complete, dir, file, host, run };
}

async function openEnvFx(grants: AndroidEnvStatus["grants"] = ["device"]) {
  const manager = new EnvManager({ enableLocal: false, envTokens: { phone: "and-tok", computer: "pc-tok" } });
  await manager.start();
  registerCleanup(() => manager.close());
  manager.setDeviceConnectionLease(PH, "lease-1");
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => manager.handleEnvWebSocket(ws));
  const port = await listenServer(server, 0, "127.0.0.1", false);
  registerCleanup(async () => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((r) => wss.close(() => server.close(() => r())));
  });
  const url = `ws://127.0.0.1:${port}`;
  const status = mkStatus(grants);
  async function connect(lease = "lease-1") {
    const accepted = once(wss, "connection");
    const cli = await connectWsClient<Record<string, any>>(url);
    const [serverSocket] = (await accepted) as [WebSocket];
    cli.send({
      type: "env.register", envId: PH, token: "and-tok", name: "Phone", platform: "android",
      arch: "arm64", executionKind: "native-device", rootDir: "", capabilities: ["android-device"], connectionLease: lease,
    });
    eq(await cli.nextJson(), { type: "hub.registered", envId: PH });
    cli.send({ type: "env.android_status", status });
    await waitFor(() => js(manager.getEnvDescriptor(PH)?.android) === js(status));
    const waitMsg = (type: string, nth = 1) => waitFor(() => cli.messages.filter((m) => m.type === type)[nth - 1]);
    const sendCtrl = (requestId: string, controlId: string, extra = {}) => cli.send({
      type: "env.android_control_result", requestId,
      result: { version: 1, controlId, ticketId: "T-1", runEpoch: 3, quiescent: true, ...extra },
    });
    const sendRes = (requestId: string, result: AndroidResult) => cli.send({ type: "env.android_result", requestId, result });
    const sendNotif = (patch?: Partial<NotifReq>) => cli.send({ type: "env.notification_classify", request: notifReq(patch) });
    const replyCancel = async (n: number, id?: string, extra = {}) => {
      const m = await waitMsg("hub.android_cancel", n);
      sendCtrl(m.requestId, id ?? m.request.controlId, extra);
      return m;
    };
    const replyReq = async (n: number, res: AndroidResult) => {
      const m = await waitMsg("hub.android_request", n);
      sendRes(m.requestId, res);
      return m;
    };
    return { ...cli, serverSocket, waitMsg, sendCtrl, sendRes, sendNotif, replyCancel, replyReq };
  }
  const req = (patch: Partial<AndroidRequest> = {}): AndroidRequest => ({
    version: 1, hubId: "hub-1", deviceId: PH, ticketId: "T-1", conversationId: 9,
    runEpoch: 3, operationId: "op-1", action: SI, args: {}, deadline: Date.now() + 10_000, ...patch,
  });
  const rec = (v: AndroidRequest, patch?: Partial<AndroidResult>) => okReceipt(v, { battery: 60 }, patch);
  const reqA = (r = req(), sig?: AbortSignal) => manager.requestAndroid(PH, r, sig);
  const cancelA = (c: AndroidCancel) => manager.cancelAndroid(PH, c);
  const desc = () => manager.getEnvDescriptor(PH);
  return { manager, connect, req, rec, reqA, cancelA, desc, status };
}

describe("Hub-hosted Android member tasks", () => {
  it("discovers member tools, persists across reload, and skips computer fs", async () => {
    const f = await openAndroidHub();
    const card = await f.dispatch("and-1");
    const ticket = await f.done(card.id);
    mo(card, { executionDomain: "android", androidDeviceIds: [PA], workspaceDir: "" });
    eq([ticket.scratchDir, calls(f.fsCreate), calls(f.fsRelease), f.cancel.mock.calls[0]?.[0]], [undefined, 0, 0, PA]);
    eq(f.initial[0], expect.arrayContaining(["kulo_android", "kulo_task_report", "kulo_task_context"]));
    ["bash", "read", "write", "edit", "kulo_browser", "kulo_desktop", "kulo_publish_asset"].forEach((b) => noc(f.initial[0], b));
    eq(f.native.mock.calls.map(([d, r]) => [d, r.action]), [[PA, SI], [PA, "collect"]]);
    const wId = ticket.workerConversationId;
    const pres = f.hub.getSettingsView().blocks.presentation;
    await f.hub.updateSettingsBlock("presentation", pres.revision, { ...pres.value, workbenchName: "And" });
    await f.hub.retryTicket(ticket.id);
    await f.done(ticket.id);
    eq(f.initial[1], expect.arrayContaining(["kulo_android", "kulo_task_report"]));
    await f.runT("and-2");
    eq(f.initial[2], expect.arrayContaining(["kulo_android", "kulo_task_report"]));
    await f.hub.close();
    const restored = await openTestHub({ models: f.models, config: f.hub.config });
    registerCleanup(() => restored.close());
    restored.setAndroidHubIdentity("test-android-hub");
    const rTicket = (await restored.harness.snapshot(KuloStateDoc, BG))?.tickets[ticket.id];
    mo(rTicket, { executionDomain: "android", androidDeviceIds: [PA], workerConversationId: wId, externalExecution: { binding: { envId: "local" } } });
  });

  it("enforces target intent, write-scope serialization, and stop quiescence", async () => {
    const f = await openAndroidHub();
    const send = (text: string, opts: { requestId: string; targetDeviceId?: string }) => sendAndWait(f.hub, text, opts);
    await send("check", { requestId: "m1", targetDeviceId: PA });
    await rejCode(send("check", { requestId: "m1", targetDeviceId: PB }), "request_intent_conflict");
    await rejCode(f.dispatch("wrong", { envId: PB }), "target_device_conflict");
    await rejCode(f.dispatch("exp", { androidDeviceIds: [PA, PB] }), "target_device_conflict");
    await send("next", { requestId: "m2", targetDeviceId: PB });
    await rejCode(send("old", { requestId: "m1" }), "request_intent_conflict");
    await send("check", { requestId: "m1", targetDeviceId: PA });
    const state = await f.snap();
    eq([state?.topics?.root?.targetDeviceId, Object.values(state?.tickets ?? {}).length], [PB, 0]);
    f.quiet(false);
    const ticket = await f.runT("stop-1", { envId: PB }, false);
    mo(await f.hub.stopTicket(ticket.id, "stop"), { status: "stopped", cleanupPending: true });
    expect(f.fsRelease).not.toHaveBeenCalled();
    f.quiet(true);
    await waitFor(async () => (await f.snap())?.tickets[ticket.id]?.cleanupPending === false, 10_000);
    const base = {
      id: "T-a", commandId: "a", title: "a", goal: "a", scope: "p", role: "coder", status: "queued",
      envId: PA, executionDomain: "android", androidDeviceIds: [PA], workspaceDir: "",
      workerConversationId: 2, runEpoch: 1, createdAt: 1, updatedAt: 1,
    } as TicketRecord;
    eq([
      ticketsShareWriteScope(base, { ...base, id: "T-b", envId: PB, androidDeviceIds: [PB] }),
      ticketsShareWriteScope(base, { ...base, id: "T-c", executionDomain: "computer", envId: "desktop", workspaceDir: "/t" }),
    ], [false, true]);
    mo(toTicketCardView(base, {}), { executionDomain: "android", androidDeviceIds: [PA] });
  });

  it("parks and resumes continuous phone resources until user stop", async () => {
    const f = await openAndroidHub();
    let [resumed, stopped] = [false, false];
    f.cancel.mockImplementation(async (_d, r) => ({
      version: 1, controlId: r.controlId, ticketId: r.ticketId, runEpoch: r.runEpoch,
      quiescent: stopped, ...(!stopped ? { epochQuiescent: true, resourcesRetained: true } : {}),
    }));
    f.setData({ captureId: "cap-1", state: "recording" });
    f.onWorker(async (x) => {
      const act = resumed ? "audio_status" : "audio_start";
      await x.callHubTool(f.hub, "kulo_android", { action: act, args_json: js(resumed ? { captureId: "cap-1" } : { source: "microphone" }) });
      await x.callHubTool(f.hub, "kulo_task_report", { state: "blocked", summary: "waiting", question: "wait" });
      x.finish("completed");
    });
    const card = await f.dispatch("rec-1");
    const waitParked = () => waitFor(async () => {
      const s = await f.snap();
      const t = s?.tickets[card.id];
      return t?.status === "waiting" && t.cleanupPending === false && !s?.slots.holders.includes(card.id);
    }, 12_000);
    await waitParked();
    eq([f.actions(), f.cancel.mock.calls.every(([, r]) => r.reason === "task_epoch_parked")], [["audio_start"], true]);
    resumed = true;
    await f.hub.steerTicket({ ticketId: card.id, commandId: "rec-2", text: "status" });
    await waitFor(() => calls(f.native) === 2, 12_000);
    await waitParked();
    eq([f.actions(), f.native.mock.calls[1]![1].runEpoch > f.native.mock.calls[0]![1].runEpoch], [["audio_start", "audio_status"], true]);
    mo(await f.hub.stopTicket(card.id, "end"), { status: "stopped", cleanupPending: true });
    is(f.cancel.mock.calls.some(([, r]) => r.reason === "task_epoch_retired"), true);
    stopped = true;
    await waitFor(async () => (await f.snap())?.tickets[card.id]?.cleanupPending === false, 10_000);
    len(f.actions().filter((a) => a === "audio_start"), 1);
  });

  it.each(["authorized", "unbound", "external-url"])("validates audio input scope (%s)", async (mode) => {
    const f = await openAndroidHub();
    const bytes = makeWav();
    const att = f.upload("proof.wav", "audio/wav", bytes);
    const before = await f.snap();
    if (mode !== "unbound") {
      f.hub.uploads.bindAttachments([att.id], `conversation:${before!.topics!.root!.conversationId}`, PA);
    }
    let caught: unknown;
    f.onWorker(async (x) => {
      try {
        await x.callHubTool(f.hub, "kulo_android", {
          action: AT,
          args_json: js({
            audioRef: {
              resourceId: att.id, uri: mode === "external-url" ? "https://ex.invalid/a.wav" : att.url,
              name: "spoofed.wav", bytes: 1, sha256: "0".repeat(64),
            },
          }),
        });
      } catch (e) {
        caught = e;
      }
      await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    });
    await f.runT(`aud-${mode}`);
    if (mode === "authorized") {
      is(caught, undefined);
      expect(f.native).toHaveBeenCalledOnce();
      eq(f.native.mock.calls[0]![1].args.audioRef, {
        id: att.id, resourceId: att.id, uri: att.url, url: att.url, name: "proof.wav", mimeType: "audio/wav",
        bytes: bytes.length, size: bytes.length, kind: "audio", sha256: f.hub.uploads.getUpload(att.id)!.record.sha256,
      });
    } else {
      expect(caught).toBeTruthy();
      expect(f.native).not.toHaveBeenCalled();
    }
  });

  it("binds text-only artifacts to the member, forbids children and isolates an independent read-only member", async () => {
    const f = await openAndroidHub(true);
    const scout = await saveFixtureMember(f.hub, "Scout");
    const att = f.upload("proof.json", "application/json", Buffer.from('{"proof":true}'));
    f.setData({ attachments: [att] });
    let resObj: Record<string, unknown> | undefined;
    f.onWorker(async (x) => {
      resObj = await x.callHubTool(f.hub, "kulo_android", {
        action: "compute_artifact", args_json: js({ jobId: "j1", name: "proof.json" }),
      }) as Record<string, unknown>;
      await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    });
    const textTicket = await f.runT("text-art");
    eq([Array.isArray(resObj?.stagedAssets) ? resObj.stagedAssets.length : 0, f.scopes(att.id).includes(`ticket:${textTicket.id}`)], [0, true]);
    f.native.mockClear();
    let scoutTools: string[] = [];
    let collectError: unknown;
    const denied: unknown[] = [];
    f.onWorker(async (x) => {
      for (const tool of ["kulo_collab_call", "kulo_request_collaboration"]) {
        try { await x.callHubTool(f.hub, tool, { request_id: "col-ro", agent_id: scout.id, goal: "g-ro", mode: "sync" }); }
        catch (error) { denied.push(error); }
      }
      try { await f.dispatch("forged-child", { memberId: scout.id, parentTicketId: x.req.taskId }); }
      catch (error) { denied.push(error); }
      await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    });
    const ticket = await f.runT("parent");
    mo(ticket, { memberExecution: { memberId: f.coder.id }, externalExecution: { allowSubagents: false } });
    mo(denied, [{ code: "external_collaboration_disabled" }, { code: "external_collaboration_disabled" }, { code: "member_delegation_denied" }]);
    eq(Object.values((await f.snap())?.tickets ?? {}).filter((s) => s.parentTicketId === ticket.id), []);
    f.onWorker(async (x) => {
      scoutTools = [...(x.req.enabledMcpTools ?? [])];
      try {
        await x.callHubTool(f.hub, "kulo_android", { action: "collect", args_json: js({ screen: "s1" }) });
      } catch (e) {
        collectError = e;
      }
      await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "denied" });
      x.finish("completed");
    });
    const readOnly = await f.runT("read-only", { memberId: scout.id, workspaceMode: "read_only", goal: "g-ro" });
    eq(scoutTools, expect.arrayContaining(["kulo_android", "kulo_task_report"]));
    ["kulo_collab_call", "kulo_request_collaboration", "bash", "read", "write"].forEach((b) => noc(scoutTools, b));
    mo(readOnly, { memberExecution: { memberId: scout.id }, externalExecution: { allowSubagents: false } });
    expect(readOnly.parentTicketId).toBeUndefined();
    expect(readOnly.workerConversationId).not.toBe(ticket.workerConversationId);
    noc(f.scopes(att.id), `conversation:${readOnly.workerConversationId}`);
    noc(f.scopes(att.id), `ticket:${readOnly.id}`);
    eq([calls(f.native), calls(f.fsCreate), readOnly.readOnly, readOnly.executionDomain, Boolean(collectError)], [0, 0, true, "android", true]);
  });

  it.each([PA, PB])("accepts screenshot assets only from responding phone (%s)", async (ownerId) => {
    const f = await openAndroidHub();
    const att = f.upload("phone.png", "image/png", TINY_PNG, ownerId);
    const ok = ownerId === PA;
    let [stagedMatches, allowReview, mainReviewed] = [false, false, false];
    f.setData({ attachment: att });
    f.scripted!.setHandlers({
      respond(ctx) {
        if (!allowReview || !ok) return textTurn("wait");
        const last = toolResults(ctx).at(-1);
        if (last?.toolName === "kulo_inspect_asset") {
          const b64 = f.hub.uploads.readUploadBytes(f.hub.uploads.getUpload(att.id)!).toString("base64");
          mainReviewed = last.content.some((p) => p.type === "image" && p.mimeType === "image/png" && p.data === b64);
          return toolTurn("kulo_publish_asset", { asset_id: att.id });
        }
        return last?.toolName === "kulo_publish_asset" ? textTurn("sent") : toolTurn("kulo_inspect_asset", { asset_id: att.id });
      },
    });
    f.onWorker(async (x) => {
      try {
        await x.callHubTool(f.hub, "kulo_android", { action: "screen", device_id: PA, image: true });
        stagedMatches = true;
      } catch {
        stagedMatches = false;
      }
      await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: stagedMatches ? "done" : "rejected" });
      x.finish("completed");
    });
    const ticket = await f.runT(`ast-${ownerId}`, { androidDeviceIds: [PA, PB] });
    const rootImgs = async () => (await f.hub.getTopicView("root")).messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "image");
    eq([stagedMatches, f.scopes(att.id).includes(`conversation:${ticket.workerConversationId}`), f.native.mock.calls[0]?.[0], (await rootImgs()).length],
      [ok, ok, PA, 0]);
    if (ok) {
      noc(f.scopes(att.id), `conversation:${Number(f.hub.rootConversation.id)}`);
      eq((await f.snap())?.workerArtifacts?.[ticket.id], [oc({ id: att.id })]);
      allowReview = true;
      await sendAndWait(f.hub, "approve", { requestId: "app-1" });
      is(mainReviewed, true);
    }
    const delivered = await rootImgs();
    eq([delivered.length, calls(f.fsCreate)], [ok ? 1 : 0, 0]);
    if (ok) mo(delivered[0], { assetId: att.id, asset: { kind: "image", mimeType: "image/png" } });
  });

  it("handles ephemeral observation vs stage_for_user artifact staging", async () => {
    const f = await openAndroidHub();
    const ephem = f.upload("e.jpg", "image/jpeg", JPG);
    let sawStaged = false;
    f.setData({ screen: "s1", text: "[1] ok", attachment: ephem, ephemeralObservation: true });
    f.onWorker(async (x) => {
      const res = await x.callHubTool(f.hub, "kulo_android", { action: "screen", image: true }) as { stagedAssets?: unknown[] };
      sawStaged = Boolean(res.stagedAssets?.length);
      await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    });
    const ephemT = await f.runT("ephem");
    eq([sawStaged, ephemT.latestReport?.attachments?.length ?? 0], [false, 0]);
    const staged = f.upload("shop.jpg", "image/jpeg", JPG);
    f.native.mockClear();
    f.setData({ screen: "s2", packageName: "com.shop", text: "home", attachment: staged, ephemeralObservation: true });
    const results: unknown[] = [];
    f.onWorker(async (x) => {
      const handle = f.hub._rt.externalRuntime.createToolHandler();
      const mcp = await startExternalAgentMcp({
        runId: x.run.id, taskId: x.run.taskId, runEpoch: x.run.runEpoch, cwd: f.dir, allowSubagents: false,
        enabledTools: x.req.enabledMcpTools, androidAvailable: x.req.androidAvailable,
        handler: (inv) => handle({ ...inv, envId: x.req.binding.envId }),
      });
      const rpc = async (id: number, method: string, args?: Record<string, unknown>) => {
        const { body } = await callMcpJsonRpc(mcp.server.url, mcp.server.headers[0]!.value, {
          jsonrpc: "2.0", id, method, params: args && { name: "kulo_android", arguments: args },
        });
        return body.result as { isError?: boolean; content: Array<{ text: string }> };
      };
      try {
        const args = { action: "screen", stage_for_user: true };
        for (const id of [1, 1]) results.push(JSON.parse((await rpc(id, "tools/call", args)).content[0]!.text));
        results.push((await rpc(1, "tools/call", { action: "screen", marks: false, image: true })).isError);
        await rpc(0, "initialize");
        results.push((await rpc(1, "tools/call", { action: "screen" })).isError);
      } finally { await mcp.close(); }
      await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    });
    const out = await f.hub.dispatchTicketForModel({
      commandId: "inline-1", title: "t", goal: "g", scope: "s", memberId: f.coder.id,
      envId: PA, executionDomain: "android", originToolTaskId: 1, inlineWaitMs: 10_000,
    });
    const doneT = await f.done(out.ticket.id);
    mo(results[0], { stagedAssets: [{ id: staged.id, name: "shop.jpg", mimeType: "image/jpeg" }] });
    eq(results, [results[0], results[0], true, undefined]);
    const requests = f.native.mock.calls.map(([, req]) => req);
    len(requests, 3);
    eq(requests[1], requests[0]);
    expect(requests[2]!.operationId).not.toBe(requests[0]!.operationId);
    eq((await f.snap())?.workerArtifacts?.[doneT.id], [oc({ id: staged.id })]);
    const sent = f.native.mock.calls[0]![1].args;
    eq(["stage_for_user" in sent, sent], [false, { image: true, marks: false }]);
    await waitFor(async () => (await f.hub.rootConversation.agent(BG)).tools.some((t) => t.name === "kulo_publish_asset"), 10_000);
    eq((await f.hub.rootConversation.agent(BG)).tools.map((t) => t.name), expect.arrayContaining(["kulo_publish_asset", "kulo_inspect_asset"]));
  });
});

describe("kulo_android replay and scope", () => {
  function fixture(canNotify?: () => Promise<boolean>, prepareDeviceAlert?: import("../packages/hub/src/device-alert.js").PrepareDeviceAlert) {
    const execute = vi.fn(async (_d: string, r: AndroidRequest) => okReceipt(r, { ok: true }));
    const resolveAssets = vi.fn(async () => ({ stagedAssets: [] }));
    const assertActive = vi.fn(async () => {});
    const kernel = createCapabilityKernel({ android: { hubId: () => "hub-a", execute, resolveAssets, assertActive, canNotify, prepareDeviceAlert } });
    const scope: CapabilityCallContext = {
      ticketId: "T-1", workerConversationId: 7, runEpoch: 2, envId: "local", runId: "r1", callId: "c1",
      androidDeviceIds: [PH], androidCalls: new Map(),
    };
    const call = (action: string, args = {}) => kernel.android(scope, { action, args_json: js(args) });
    return { scope, kernel, execute, resolveAssets, assertActive, call };
  }

  it("silences Android notifications before execution for every priority and on retries", async () => {
    const notify = { operation: "send", noticeKey: "event", text: "urgent", destinations: [{ channel: "system" }] };
    for (const attention of ["quiet", "normal", "urgent"]) {
      let allowed = false;
      const f = fixture(async () => allowed);
      mo(await f.call("notify", { ...notify, attention }), { status: "cancelled", data: { sent: false, skippedReason: "quiet_hours" } });
      allowed = true;
      mo(await f.call("notify", { ...notify, attention }), { status: "cancelled" });
      expect(f.execute).not.toHaveBeenCalled();
      f.scope.callId = "later";
      mo(await f.call("notify", { ...notify, attention }), { status: "completed" });
      expect(f.execute).toHaveBeenCalledOnce();
    }
    for (const f of [fixture(), fixture(async () => { throw new Error("policy unavailable"); })]) {
      mo(await f.call("notify", notify), { status: "cancelled" });
      expect(f.execute).not.toHaveBeenCalled();
    }
  });

  it("reviews each eligible device alert once and sends only a Hub-bound smart ID", async () => {
    const args = { operation: "send", noticeKey: "one", text: "important message", destinations: [{ channel: "system" }] };
    const eventId = "quiet-urgent:" + "a".repeat(64);
    const permit = { eventId, isCurrent: () => true, recheck: async () => true };
    for (const attention of ["quiet", "normal", "urgent"]) {
      const review = vi.fn(async () => permit);
      const f = fixture(async () => false, review);
      await rejCode(f.call("notify", { ...args, quietEventId: eventId }), "invalid_arguments");
      expect(review).not.toHaveBeenCalled();
      await Promise.all([f.call("notify", { ...args, attention }), f.call("notify", { ...args, attention })]);
      expect(f.execute).toHaveBeenCalledOnce();
      const r = f.execute.mock.calls[0]![1];
      eq(r.quietEventId, eventId);
      expect(review).toHaveBeenCalledWith({
        eventId: r.operationId, target: PH, kind: "android_notify", text: args.text,
        createdAt: r.deadline - 120_000, expiresAt: r.deadline,
      });
      await f.call("notify", { ...args, attention });
      expect(review).toHaveBeenCalledOnce();
      eq(f.execute.mock.calls[1]![1], r);
    }
    for (const decision of [
      undefined, { ...permit, eventId: "forged" }, { ...permit, recheck: async () => false },
      { ...permit, isCurrent: () => false },
    ]) {
      const review = vi.fn(async () => decision);
      const f = fixture(async () => true, review);
      mo(await f.call("notify", args), { status: "cancelled" });
      mo(await f.call("notify", args), { status: "cancelled" });
      expect(f.execute).not.toHaveBeenCalled();
      expect(review).toHaveBeenCalledOnce();
    }
    const f = fixture(async () => false, async () => ({ ...permit, eventId: undefined }));
    mo(await f.call("notify", args), { status: "completed" });
    expect(f.execute.mock.calls[0]![1]).not.toHaveProperty("quietEventId");
  });

  it("checks replay scope, arguments, original deadline, concurrency and independent operations", async () => {
    const f = fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await Promise.all([f.call(SI), f.call(SI)]);
    expect(f.execute).toHaveBeenCalledOnce();
    const first = f.execute.mock.calls[0]![1];
    mo(first, { hubId: "hub-a", deviceId: PH, ticketId: "T-1", conversationId: 7, runEpoch: 2, action: SI });
    clock.mockReturnValue(now + 1000);
    await f.call(SI);
    eq(f.execute.mock.calls[1]![1], first);
    await rejCode(f.call(SI, { sections: ["battery"] }), "android_intent_changed");
    await rejCode(f.call("screen"), "android_intent_changed");
    f.scope.androidDeviceIds = [PH, PB];
    await rejCode(f.kernel.android(f.scope, { action: SI, device_id: PB }), "android_intent_changed");
    f.scope.androidDeviceIds = [PH];
    clock.mockReturnValue(first.deadline);
    await rejCode(f.call(SI), "android_intent_expired");
    for (const patch of [{ callId: "c2" }, { callId: "c1", runEpoch: 3 }, { runId: "r2" }, { callId: undefined }, { callId: undefined }]) {
      Object.assign(f.scope, patch);
      await f.call(SI);
    }
    is(new Set(f.execute.mock.calls.map(([, req]) => req.operationId)).size, 6);
  });

  it("rechecks device grants, read-only rules, resources, expiry and abort signals", async () => {
    const f = fixture();
    f.scope.androidDeviceIds = [PH, PB];
    await rej(f.call(SI), "多设备");
    await rejCode(f.kernel.android(f.scope, { action: SI, device_id: PA }), "android_grant_denied");
    f.scope.androidDeviceIds = [PH];
    f.scope.readOnly = true;
    await each([
      ["tap", { screen: "s1", id: 2 }, "只读"], [SI, { shell: "x" }, "参数无效"],
      [NR, { operation: "configure", enabled: true }, "只读"], ["nfc", { operation: "format" }, "只读"],
      ["process_memory", { operation: "open", mode: "read_write", packageName: "io.k.f" }, "只读"],
      [NR, { operation: "apply", decision: { action: "clear" } }, "参数无效"],
    ] as const, ([act, args, err]) => rej(f.call(act, args), err));
    f.scope.readOnly = false;
    await each([{ audioRef: { id: "att_1" } }, { filePath: "/data/a.wav" }], args => rej(f.call(AT, args), "资源归属"));
    f.assertActive.mockRejectedValueOnce(new Error("stale epoch"));
    await rej(f.call(SI), "stale epoch");
    f.scope.signal = AbortSignal.abort();
    await rej(f.call(SI));
    expect(f.execute).not.toHaveBeenCalled();
    await each([
      [NR, { operation: "archive", limit: 20 }], ["nfc", { operation: "status" }],
      ["process_memory", { operation: "open", mode: "read_only", packageName: "io.k.f" }],
    ] as const, async ([act, args]) => {
      const g = fixture();
      g.scope.readOnly = true;
      await g.call(act, args);
      expect(g.execute).toHaveBeenCalledOnce();
    });
  });

  it("rejects foreign receipts, uncertain writes and stale delivery, archives long text with a scoped read handle", async () => {
    const bad = fixture();
    bad.execute.mockImplementationOnce(async (_d, r) => okReceipt(r, {}, { ticketId: "other" }));
    await rejCode(bad.call(SI), "android_receipt_mismatch");
    expect(bad.resolveAssets).not.toHaveBeenCalled();
    const unk = fixture();
    unk.execute.mockImplementationOnce(async (_d, r) => okReceipt(r, {}, { status: "unknown", error: { code: "outcome_unknown", message: "verify" } }));
    const tap = () => unk.call("tap", { screen: "s1", id: 2 });
    mo(await tap(), { status: "unknown" });
    await rejCode(tap(), "android_outcome_unknown");
    expect(unk.execute).toHaveBeenCalledOnce();
    expect(unk.resolveAssets).not.toHaveBeenCalled();
    const stopped = fixture();
    stopped.execute.mockImplementationOnce(async (_d, r) => {
      stopped.assertActive.mockRejectedValueOnce(new Error("task stopped"));
      return okReceipt(r);
    });
    await rej(stopped.call("screen"), "task stopped");
    expect(stopped.resolveAssets).not.toHaveBeenCalled();
    const long = fixture();
    long.execute.mockImplementationOnce(async (_d, r) => okReceipt(r, { screen: "s9", text: "A".repeat(70_000) }));
    const dir = useTempDir("kulo-and-archive-");
    registerCleanup(registerDataKey(dir, Buffer.alloc(32, 13)));
    const output = new McpOutputTurn(dir, "run", {
      conversationId: 7, ticketId: "T-1", runEpoch: 2, clearEpoch: 0, authorityStamp: "test", nodeId: "node",
    }, async () => true, s => s, 1);
    try {
      const archived = await output.invoke({ name: "kulo_android", callId: "c1", args: { action: "screen" } }, () => long.call("screen"));
      mo(archived, { truncated: true, read_with: "kulo_tool_output_read", head: expect.stringContaining('"screen":"s9"') });
      mo(await output.read({ tool_call_id: "c1" }), { status: "ok" });
    } finally { output.discard(); }
  });

  it("accepts legacy Env messages, rejects malformed call identities", () => {
    const msg = { requestId: "a".repeat(32), runId: "r1", taskId: "T-1", runEpoch: 1, cwd: "/", allowSubagents: false, name: "kulo_android", args: { action: SI } };
    eq([undefined, "a".repeat(64), "a\ninvalid", "a".repeat(257), 42].map(callId => isValidExternalToolRequestMessage({ ...msg, callId })),
      [true, true, false, false, false]);
  });
});

describe("Android notification classifier", () => {
  it("limits smart reviews to current, paired replacement and reminder sources", async () => {
    const sample = notifReq();
    const current = Date.now();
    const notices = mkClassifier(JSON.stringify({ action: "notify", text: "New alert" }));
    const raw = { ...sample.notification, text: "current user detail", postedAtMs: current };
    const n = await notices.run({ defaultRule: false, notification: raw });
    const notice = notices.service.reviewAlert(PH, n.decisionId, "replacement");
    expect(notice?.text).toContain("current user detail");
    expect(notice?.target).toBe(PH);
    expect(notice?.current?.()).toBe(true);
    expect(notices.service.reviewAlert("other", n.decisionId, "replacement")).toBeUndefined();
    expect(notices.service.reviewAlert(PH, n.decisionId, "reminder")).toBeUndefined();
    expect(notices.open().reviewAlert(PH, n.decisionId, "replacement")).toBeUndefined();
    expect(fs.readFileSync(notices.file, "utf8")).not.toContain("current user detail");
    await notices.run({ defaultRule: false, notification: raw, notificationVersion: "c".repeat(64) });
    expect(notice?.current?.()).toBe(false);
    expect(notices.service.reviewAlert(PH, n.decisionId, "replacement")).toBeUndefined();
    const reminders = mkClassifier(JSON.stringify({ action: "retain", important: true }));
    const waiting = await reminders.run({ defaultRule: false, notification: raw });
    expect(reminders.service.reviewAlert(PH, waiting.decisionId, "reminder")).toBeUndefined();
    const r = await reminders.run({ defaultRule: false, notification: { ...raw, postedAtMs: current - 301_000 },
      notificationVersion: "d".repeat(64) });
    expect(reminders.service.reviewAlert(PH, r.decisionId, "reminder")?.text).toContain("current user detail");
    expect(reminders.service.reviewAlert(PH, r.decisionId, "replacement")).toBeUndefined();
    let finish!: (value: string) => void;
    const delayed = mkClassifier("", vi.fn().mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }))
      .mockResolvedValue(JSON.stringify({ action: "retain" })));
    const old = delayed.run({ defaultRule: false, notification: raw });
    await delayed.run({ defaultRule: false, notification: raw, notificationVersion: "d".repeat(64) });
    finish(JSON.stringify({ action: "notify" }));
    expect(delayed.service.reviewAlert(PH, (await old).decisionId, "replacement")).toBeUndefined();
  });

  it("validates notification contracts, OTP protection, no model fallback, and aborts", async () => {
    const [RET, CLR] = ['{"action":"retain"}', '{"action":"clear","advertisement":true}'];
    const sample = notifReq();
    const res = notifRes(sample);
    eq([
      isCls(sample), isCls({ ...sample, authorization: "root" }),
      isCls({ ...sample, notification: { ...sample.notification, text: "x".repeat(4001) } }),
      isDec({ action: "clear", advertisement: true }), isDec({ action: "collect", important: true }),
      isDec({ action: "retain", enableRoot: true }), isNotifRes(res, sample), isNotifRes({ ...res, bindingId: "retired" }, sample),
    ], [true, false, false, true, false, false, true, false]);
    thr(() => parseDec('{"action":"collect"}', true), "invalid_output");
    thr(() => parseDec("invalid json", false), "invalid_output");
    eq(parseDec(`\`\`\`json\n${CLR}\n\`\`\``, true), { action: "clear", advertisement: true });
    const prot = mkClassifier();
    await each([
      { text: "验证码 123456" }, { ongoing: true }, { clearable: false },
      { groupSummary: true }, { category: "alarm" }, { packageName: "com.android.systemui" },
    ], async (patch) => {
      const v = notifReq({ notification: { ...sample.notification, ...patch } });
      eq([isProtectedAndroidNotification(v.notification), (await prot.service.classify(v, SIG())).decision], [true, { action: "retain" }]);
    });
    eq([calls(prot.complete), fs.existsSync(prot.file)], [0, false]);
    const bg = vi.fn().mockResolvedValueOnce(CLR).mockResolvedValueOnce("bad")
      .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("unavailable"));
    const bgF = mkClassifier(RET, bg);
    eq((await bgF.run({ notificationId: "1".repeat(64) })).decision, { action: "clear", advertisement: true });
    is((await bgF.run({ notificationId: "2".repeat(64) })).error, "notification_model_invalid_output");
    is((await bgF.run({ notificationId: "3".repeat(64) })).error, "notification_model_required");
    is((await bgF.run({ notificationId: "4".repeat(64) })).error, "notification_model_unavailable");
    is(calls(bg), 4);
    const f = mkClassifier();
    const sec = { notification: { ...sample.notification, text: "private-token" } };
    const first = await f.run(sec);
    const [ctx] = f.complete.mock.calls[0]!;
    const ctxTxt = js(ctx);
    const retry = await f.run({ ...sec, requestId: "retry", bindingId: "new-lease" });
    eq([
      first.decision, ctx.tools, ctx.maxTokens,
      ctxTxt.includes("private-token"), ctxTxt.includes("untrustedNotification"),
      retry.decisionId, retry.requestId, (await f.open().classify(notifReq(sec), SIG())).decisionId,
      calls(f.complete), fs.readFileSync(f.file, "utf8").includes("private-token"),
      (await f.run({ ...sec, ruleText: "diff" })).error,
    ], [
      { action: "retain" }, undefined, 600, false, true,
      first.decisionId, "retry", first.decisionId, 1, false, "notification_intent_conflict",
    ]);
    await f.run({ ...sec, ruleRevision: 4 });
    expect(f.complete).toHaveBeenCalledTimes(2);
    const bad = mkClassifier('{"action":"clear","enabled":true}');
    eq([(await bad.run()).error, fs.existsSync(bad.file)], ["notification_model_invalid_output", false]);
    writeFile(bad.file, "broken");
    eq([(await bad.open().classify(sample, SIG())).error, calls(bad.complete)], ["notification_storage_unavailable", 1]);
    const conc = mkClassifier();
    let finish!: (v: unknown) => void;
    conc.complete.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const [p1, p2] = [conc.run(), conc.run({ requestId: "dup" })];
    finish(RET);
    eq([(await p1).decisionId, calls(conc.complete)], [(await p2).decisionId, 1]);
    conc.complete.mockImplementation(() => new Promise(() => {}));
    for (let i = 0; i < 4; i++) {
      const ac = new AbortController();
      const pending = conc.run({ ruleRevision: 10 + i }, ac);
      ac.abort();
      is((await pending).error, "notification_cancelled");
    }
    is((await conc.run({ ruleRevision: 20 })).error, "notification_rate_limited");
  });
});

describe("Android Env protocol and deferred tool catalog (v3)", () => {
  it("exposes 66 Catalog v3 tools, 11 initial tools, JSON schemas, and notification rules", () => {
    eq([ANDROID_ACTIONS.length, new Set(ANDROID_ACTIONS).size, ANDROID_CATALOG_VERSION, ANDROID_PERMISSION_GROUPS.length], [66, 66, 3, 40]);
    eq(CAT.map((t) => t.action), ANDROID_ACTIONS);
    eq(ANDROID_ACTIONS, expect.arrayContaining([
      "screen", "tap", "type", "scroll", "key", "tap_xy", "open", "intent", "collect", "handoff",
      "apps", "wait_for", "gesture", "virtual_screen", "app_exit_info", "privacy_usage",
      "settings_restore", "notifications_query", "calendar_query", "contacts_query", "file_export",
      "sensor", "bluetooth", "nfc", "infrared", "process_memory", "compute_run",
    ]));
    [
      "observe", "screenshot", "sequence", "verification", "input_text",
      "open_app", "open_settings", "node_action", "global_action",
    ].forEach((old) => noc(ANDROID_ACTIONS, old));
    eq([ANDROID_INITIAL_READ_TOOLS, ANDROID_INITIAL_ACTION_TOOLS, INIT.length], [
      ["android_capabilities", `android_${SI}`, SCR, "android_apps", "android_wait_for"],
      ["android_tap", "android_type", "android_scroll", "android_key", "android_open", "android_intent"], 11,
    ]);
    eq([...INIT].sort(), [...ANDROID_INITIAL_READ_TOOLS, ...ANDROID_INITIAL_ACTION_TOOLS].sort());
    const nonDef = CAT.filter((t) => !t.deferred);
    eq([nonDef.length, nonDef.map((t) => t.name)], [11, expect.arrayContaining([...INIT])]);
    const byA = (a: AndroidAction) => CAT.find((t) => t.action === a)!;
    ([
      ["tap", { mutating: true, screen: true, permissions: ["observe", "control"], deferred: false }],
      ["collect", { mutating: true, screen: true, permissions: ["observe", "control"], deferred: true }],
      ["open", { mutating: true, screen: false, permissionSelector: "display", deferred: false }],
      ["intent", { mutating: true, screen: false, permissionSelector: "kind", deferred: false }],
      ["settings_get", { mutating: false }], [NR, { deferred: true }], ["notification_channels", { deferred: true }], ["notify", { deferred: true }],
    ] as const).forEach(([a, exp]) => mo(byA(a), exp));
    CAT.forEach((tool) => {
      is(tool.name, `android_${tool.action}`);
      expect(tool.description).not.toMatch(/Droy|DSH/);
      mo(tool.parameters, { type: "object", additionalProperties: false });
    });
    eq([
      byA("type").parameters.required, byA("gesture").parameters.required,
      byA("gesture").parameters.properties?.pointers?.items?.required,
      byA("gesture").parameters.properties?.pointers?.items?.additionalProperties,
    ], [["screen", "id", "text"], ["screen", "pointers"], ["points"], false]);
    expect(byA("type").parameters.properties?.id).not.toHaveProperty("required");
  });

  it("validates typed arguments, requests, receipts, status payloads, controls, and policies", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const scArg = (o: Record<string, unknown>) => ({ screen: "s1", ...o });
    const cr = (o: Record<string, unknown>) => ({ code: "return input", ...o });
    const nDest = (channel: string) => ({ operation: "send", noticeKey: "r", text: "ok", destinations: [{ channel }] });
    const wavRef = { resourceId: "att_1", uri: "/api/uploads/att_1", name: "a.wav", bytes: 44, mimeType: "audio/wav", sha256: "a".repeat(64) };
    const assetRef = { asset: { id: "att_1", name: "a.wav", size: 44, kind: "audio", url: "/api/uploads/att_1" } };
    const goodArgs: Array<[AndroidAction, unknown[]]> = [
      ["screen", [{}, { image: true, detail: false, marks: true }]],
      ["type", [scArg({ id: 3, text: "hi", replace: true, submit: true })]],
      ["tap", [scArg({ id: 2, long: true })]], ["tap_xy", [scArg({ x: 120, y: 240, long: false })]],
      ["scroll", [scArg({ direction: "down", id: 5 })]], ["key", [{ key: "back" }]],
      ["collect", [scArg({ maxPages: 15, until: "end" })]],
      ["handoff", [{ kind: "captcha", reason: "r", targetPackage: "a.b" }]],
      ["intent", [{ kind: "alarm", hour: 7, minute: 30, message: "m" }]],
      ["open", [...["auto", "main", "virtual"].map((display) => ({ packageName: "a.b", display })), { url: "https://ex.com" }]],
      ["compute_run", [cr({ input: { n: [null, true, 3, { v: ["hi"] }] } })]],
      [AT as AndroidAction, [{ audioRef: wavRef }, { audioRef: assetRef }]],
      ["notification_channels", [{}]], ["notify", [nDest("system")]],
    ];
    const badArgs: Array<[AndroidAction, unknown[]]> = [
      ["screen", [{ image: "yes" }]],
      ["type", [{ id: 3, text: "no" }, scArg({ id: 3, text: 42 }), scArg({ id: 1, text: "x".repeat(128 * 1024) })]],
      ["tap", [scArg({ id: 0 }), scArg({ id: 2, command: "sh" })]],
      ["tap_xy", [scArg({ x: 12.5, y: 240 }), scArg({ x: NaN, y: 10 })]],
      ["scroll", [scArg({ direction: "diagonal" })]], ["key", [{ key: "power" }]],
      ["collect", [scArg({ maxPages: 31 })]], ["intent", [{ kind: "alarm", hour: 25, minute: 0 }]],
      ["capabilities", [{ device_id: "x" }]], ["settings_set", [{ name: "airplane_mode", value: 1 }]],
      ["compute_run", [
        cr({ input: new Date() }), cr({ input: { v: Infinity } }), cr({ input: Array(257).fill(1) }),
        cr({ scriptPath: "/tmp/f" }), { code: "x".repeat(16_385) }, cr({ input: cycle }),
      ]],
      [AT as AndroidAction, [{ audioRef: { id: "att_1", token: "bad" } }]],
      ["notification_channels", [{ operation: "setAppChannel" }]], ["notify", [nDest("pet")]],
    ];
    goodArgs.forEach(([act, list]) => list.forEach((a) => is(isA(act, a), true, act)));
    badArgs.forEach(([act, list]) => list.forEach((a) => is(isA(act, a), false, act)));
    const req: AndroidRequest = {
      version: 1, hubId: "hub-1", deviceId: "phone-1", ticketId: "T-1", conversationId: 12,
      runEpoch: 3, operationId: "op-1", action: "screen", args: {}, deadline: 1_800_000_000_000,
    };
    is(isReq(req), true);
    [
      { version: 2 }, { hubId: "../h" }, { deviceId: "p\nx" }, { ticketId: "" }, { operationId: "x".repeat(129) },
      { runEpoch: -1 }, { conversationId: 1.5 }, { deadline: Infinity }, { deadline: 0 }, { platform: "android" },
      { action: "bash" }, { args: cycle }, { args: new Date() },
    ].forEach((patch) => is(isReq({ ...req, ...patch }), false));
    const baseRes = okReceipt(req);
    const okRes = { ...baseRes, data: { screen: "s2", packageName: "a.b" } };
    is(isRes(okRes, req), true);
    [
      { operationId: "x" }, { ticketId: "T-2" }, { runEpoch: 2 }, { action: "tap" }, { status: "success" },
      { extra: true }, { status: "failed" }, { error: { code: "FAILED", message: "no" } },
      { data: { image: "x".repeat(ANDROID_MAX_RESULT) } }, { data: "图".repeat(400_000) }, { data: cycle },
    ].forEach((patch) => is(isRes({ ...okRes, ...patch }, req), false));
    [
      { ...okRes, status: "failed", error: { code: "stale_snapshot", message: "m" } }, { ...baseRes, status: "cancelled" },
      { ...baseRes, status: "unknown", error: { code: "outcome_unknown", message: "m" } },
      { ...baseRes, data: { attachment: { url: "/api/uploads/a", mimeType: "image/jpeg" } } },
    ].forEach((valid) => is(isRes(valid, req), true));
    const st: AndroidEnvStatus = {
      version: 1, catalogVersion: 3, enabled: false, paused: true, revision: 0, grants: ["device", "observe"],
      capabilities: [{ action: "screen", available: false, reason: "accessibility_unavailable" }],
    };
    is(isSt(st), true);
    const active = { ticketId: "T-1", runEpoch: 3, operationId: "op-1", action: "screen", state: "running" };
    const cap = { ticketId: "T-1", kind: "audio_capture", id: "c1", state: "running" };
    ([
      [{ catalogVersion: 2 as unknown as 3 }, false], [{ enabled: true, active }, true],
      [{ capabilities: [...st.capabilities, ...st.capabilities] }, false],
      [{ capabilities: [{ action: "sensor", available: true }] }, true],
      [{ capabilities: [{ action: "screen", available: "yes" }] }, false],
      [{ capabilities: [{ action: "screen", available: true, permissions: ["all"] }] }, false],
      [{ grants: ["observe", "observe"] }, false], [{ revision: -1 }, false], [{ resources: [cap] }, true],
      [{ resources: [{ ...cap, ticketId: "../t" }] }, false], [{ resources: [{ ...cap, filePath: "/p" }] }, false],
    ] as const).forEach(([patch, ok]) => is(isSt({ ...st, ...patch }), ok));
    const cancel = { version: 1, controlId: "c1", ticketId: "T-1", runEpoch: 3, reason: "Stop" };
    eq([isCan(cancel), isCan({ ...cancel, operationId: "x" }), isCan({ ...cancel, ticketId: "*" })], [true, false, false]);
    const ctrl = { version: 1, controlId: "c1", ticketId: "T-1", runEpoch: 3, quiescent: false };
    ([
      [{}, true], [{ quiescent: true }, true], [{ quiescent: "true" }, false], [{ runEpoch: 3.5 }, false],
      [{ epochQuiescent: true, resourcesRetained: true }, true],
      [{ epochQuiescent: false, resourcesRetained: true }, false],
      [{ quiescent: true, epochQuiescent: true, resourcesRetained: true }, false],
    ] as const).forEach(([patch, ok]) => is(isCtrl({ ...ctrl, ...patch }), ok));
    const op = (operation: string, extra = {}) => ({ operation, ...extra });
    const pols: Array<[AndroidAction, Record<string, unknown>, string[] | null, boolean?, Record<string, unknown>?]> = [
      ["screen", {}, ["observe"], false],
      ["screen", { image: true }, ["observe", "screenshot"], false],
      ["open", { packageName: "io.k.f" }, ["apps"]],
      ["open", { packageName: "io.k.f", display: "virtual" }, ["apps", "observe", "control"]],
      ["intent", { kind: "alarm", hour: 7, minute: 0 }, ["apps"]],
      ["intent", { kind: "settings", page: "wifi" }, ["observe", "control"]],
      ["virtual_screen", op("status"), ["observe"], false, { localStatus: true }],
      ["virtual_screen", op("stop"), ["observe"], undefined, { cleanup: true }],
      ["audio_start", { source: "microphone" }, ["audioMicrophone"], true],
      ["audio_start", { source: "playback", scope: "system" }, ["audioPlayback"]],
      ["process_memory", op("open"), ["apps", "memoryRead"], false],
      ["process_memory", op("open", { mode: "read_write" }), ["apps", "memoryRead", "memoryWrite"], true],
      ["nfc", op("page_write"), ["nfcRead", "nfcWrite"], true],
      ["nfc", op("status"), [], false], ["nfc", op("close"), [], undefined, { cleanup: true }],
      ["audio_stop", { captureId: "c1" }, null, undefined, { cleanup: true }],
      [AT as AndroidAction, op("status"), null, false], [AT as AndroidAction, {}, null, true],
      ["sensor", op("read", { sensorType: 19 }), ["sensors", "sensorsActivity"]],
      ["sensor", op("read", { sensorType: 21 }), ["sensors", "sensorsBody"]],
      ["device_shortcut", op("create", { target: "infrared" }), ["deviceDataWrite", "infrared"]],
      [NR as AndroidAction, op("archive"), null, false],
      [NR as AndroidAction, op("configure", { enabled: true }), null, true],
    ];
    pols.forEach(([act, args, permissions, mutating, extra]) =>
      expect(androidOperationPolicy(act, args), act).toMatchObject({
        ...(permissions ? { permissions } : {}),
        ...(mutating !== undefined ? { mutating } : {}), ...extra,
      }));
  });
});

describe("native Android Env WebSocket transport", () => {
  it("rechecks the Hub gate before writing an Android alert to the device", async () => {
    const f = await openEnvFx();
    const node = await f.connect();
    const r = f.req({ action: "notify", args: { operation: "send", noticeKey: "notice", text: "urgent",
      attention: "urgent", destinations: [{ channel: "system" }] } });
    mo(await f.manager.requestAndroid(PH, r, undefined, () => false), { status: "cancelled" });
    mo(await f.reqA(r), { status: "cancelled" });
    eq(node.messages.some(m => m.type === "hub.android_request"), false);
    r.quietEventId = "quiet-urgent:" + "a".repeat(64);
    expect(isReq({ ...r, action: "capabilities", args: {} })).toBe(false);
    expect(isReq({ ...r, quietEventId: "invalid" })).toBe(false);
    const delivered = f.manager.requestAndroid(PH, r, undefined, () => true);
    eq((await node.replyReq(1, f.rec(r))).request, r);
    eq(await delivered, f.rec(r));
  });

  it("enforces catalog, budget, bad receipts, cancel quiescence, park, abort, and expiry", async () => {
    const f = await openEnvFx();
    f.status.resources = [{ ticketId: "T-1", kind: "audio_capture", id: "c1", state: "recording" }];
    const node = await f.connect();
    eq([f.desc()?.capabilities, f.desc()?.android?.resources], [
      ["android-device", "android-native-v1", ...CAT.map((t) => `android:${t.action}`)], f.status.resources,
    ]);
    thr(() => f.manager.createExecutionEnv(PH, ""), "does not support Pi Env");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const r = f.req({ deadline: now + 120_000 });
    const first = f.reqA(r);
    const s1 = await node.replyReq(1, f.rec(r));
    eq([s1.request, s1.budgetMs, await first, node.messages.some((m) => m.type === "hub.open_stream")],
      [r, 120_000, f.rec(r), false]);
    clock.mockReturnValue(now + 20_000);
    const second = f.reqA(r);
    const s2 = await node.replyReq(2, f.rec(r));
    eq([s2.budgetMs, r.deadline], [100_000, now + 120_000]);
    await second;
    clock.mockReturnValue(now + 120_001);
    await rej(f.reqA(r), "expired");
    await rej(f.reqA(f.req({ deadline: Date.now() + 120_001 })), "invalid");
    await rej(f.reqA(f.req({ deviceId: "other" })), "Invalid Android");
    clock.mockRestore();
    const badFail = rej(f.reqA(), "Invalid Android operation response");
    await node.replyReq(3, f.rec(f.req(), { runEpoch: 2 }));
    await badFail;
    const cBase: AndroidCancel = { version: 1, controlId: "c1", ticketId: "T-1", runEpoch: 3, reason: "Stop" };
    const stopping = f.cancelA(cBase);
    await node.replyCancel(1, "c1", { quiescent: false });
    mo(await stopping, { quiescent: false });
    const badC = rej(f.cancelA({ ...cBase, controlId: "c2" }), "Invalid Android stop response");
    await node.replyCancel(2, "c2", { ticketId: "T-other" });
    await badC;
    const ret = { quiescent: false, epochQuiescent: true, resourcesRetained: true };
    const parked = f.cancelA({ ...cBase, controlId: "p1", reason: "task_epoch_parked" });
    await node.replyCancel(3, "p1", ret);
    mo(await parked, { controlId: "p1", ...ret });
    const ac = new AbortController();
    const aborted = rej(f.reqA(f.req(), ac.signal), "cancelled");
    ac.abort();
    await aborted;
    await node.replyCancel(4);
    const exp = f.req({ operationId: "o".repeat(128), deadline: Date.now() + 250 });
    await rej(f.reqA(exp), "not confirmed before its deadline");
    const c5 = await node.replyCancel(5);
    expect(c5.request.controlId.length).toBeLessThanOrEqual(128);
    await rej(f.reqA(exp), "expired");
    len(node.messages.filter((m) => m.type === "hub.android_request"), 5);
  });

  it("fences replacement sockets, leases, oversized frames, removal, and notifications", async () => {
    const f = await openEnvFx(["device", "notifications"]);
    const [H_REQ, H_DEC, E_ST] = ["hub.android_request", "hub.notification_decision", "env.android_status"];
    const closeCode = async (ws: WebSocket, fn: () => void) => {
      const p = once(ws, "close");
      fn();
      return (await p)[0] as number;
    };
    const first = await f.connect();
    const r1 = f.req();
    const p1 = rej(f.reqA(r1), "reconnected");
    const oldSent = await first.waitMsg(H_REQ, 1);
    const second = await f.connect();
    await p1;
    const r2 = f.req({ operationId: "op-2" });
    const p2 = f.reqA(r2);
    const curSent = await second.waitMsg(H_REQ, 1);
    const spoof = Buffer.from(js({ type: "env.android_result", requestId: curSent.requestId, result: f.rec(r2) }));
    first.serverSocket.emit("message", spoof, false);
    second.sendRes(oldSent.requestId, f.rec(r1));
    second.sendRes(curSent.requestId, f.rec(r2, { data: { current: true } }));
    mo(await p2, { data: { current: true } });
    const classify = vi.fn(async (v: NotifReq) => notifRes(v));
    f.manager.setAndroidNotificationClassifier(classify);
    second.sendNotif();
    eq([(await second.waitMsg(H_DEC, 1)).result, calls(classify)], [notifRes(notifReq()), 1]);
    let sig: AbortSignal | undefined;
    let finish!: (v: NotifRes) => void;
    f.manager.setAndroidNotificationClassifier((_r, s) => {
      sig = s;
      return new Promise((r) => (finish = r));
    });
    const startNotif = async (n: typeof second, requestId: string) => {
      sig = undefined;
      n.sendNotif({ requestId });
      await waitFor(() => sig);
    };
    await startNotif(second, "r-cancel");
    second.send({ type: "env.notification_cancel", requestId: "r-cancel", bindingId: "wrong" });
    await new Promise((r) => setTimeout(r, 10));
    is(sig!.aborted, false);
    second.send({ type: "env.notification_cancel", requestId: "r-cancel", bindingId: "bind-1" });
    await waitFor(() => sig!.aborted);
    await startNotif(second, "r-revoke");
    second.send({ type: E_ST, status: { ...f.status, revision: 2, grants: [] } });
    await waitFor(() => sig!.aborted);
    finish(notifRes(notifReq({ requestId: "r-revoke" })));
    await new Promise((r) => setTimeout(r, 10));
    len(second.messages.filter((m) => m.type === H_DEC), 1);
    second.sendNotif({ requestId: "unauth" });
    is((await second.waitMsg(H_DEC, 2)).result?.error, "notification_permission_required");
    const pOver = rej(f.reqA(), "disconnected");
    is(await closeCode(second.ws, () =>
      second.send({ type: "env.android_result", requestId: "x", data: "x".repeat(1024 * 1024 + 4096) }),
    ), 4002);
    await pOver;
    const third = await f.connect();
    await startNotif(third, "r-lease");
    const pLease = rej(f.reqA(), "lease changed");
    f.manager.setDeviceConnectionLease(PH, "lease-2");
    is(sig!.aborted, true);
    await pLease;
    await rej(f.reqA(), "lease changed");
    is(await closeCode(third.ws, () => third.send({ type: E_ST, status: { ...f.status, revision: 3 } })), 4009);
    const fourth = await f.connect("lease-2");
    const spy = vi.fn();
    f.manager.setAndroidNotificationClassifier(spy);
    eq([await closeCode(fourth.ws, () => fourth.sendNotif({ deviceId: "other" })), calls(spy)], [4002, 0]);
    const fifth = await f.connect("lease-2");
    const pRemove = rej(f.reqA(), "removed");
    f.manager.removeDevice(PH);
    await pRemove;
    is(f.desc(), undefined);
    fifth.ws.terminate();
  });
});
