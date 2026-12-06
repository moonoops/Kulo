import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Message, Models, TranscriptContext } from "@earendil-works/pi-ai";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";
import { EnvManager } from "@kulo/env";
import {
  ANDROID_ACTIONS, ANDROID_CATALOG_VERSION, ANDROID_INITIAL_ACTION_TOOLS,
  ANDROID_INITIAL_READ_TOOLS, ANDROID_INITIAL_TOOLS, ANDROID_MAX_RESULT,
  ANDROID_PERMISSION_GROUPS, ANDROID_TOOL_CATALOG, androidOperationPolicy,
  isAndroidArgs, isAndroidCancel, isAndroidControlResult, isAndroidEnvStatus,
  isAndroidNotificationClassification, isAndroidNotificationClassificationResult,
  isAndroidNotificationDecision, isAndroidRequest, isAndroidResult,
  isProtectedAndroidNotification, type AndroidAction, type AndroidCancel,
  type AndroidEnvStatus, type AndroidNotificationClassification as NotifReq,
  type AndroidNotificationClassificationResult as NotifRes, type AndroidRequest,
  type AndroidResult, type TicketRecord,
} from "@kulo/protocol";
import {
  androidNotificationDecisionId, KuloAndroidNotifications, parseAndroidNotificationDecision,
} from "../packages/hub/src/android-notifications.js";
import { KuloStateDoc, ticketsShareWriteScope, toTicketCardView } from "../packages/hub/src/state.js";
import {
  androidOperationId, createAndroidTools, foldAndroidScreenMessages, type AndroidToolScope,
} from "../packages/hub/src/tools-android.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  allToolResults, collectContextTools, createHubFixture, reportTurn,
  sendAndWait, textTurn, toolResults, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import { connectWsClient, listenServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, TINY_PNG, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

const BG = BACKGROUND_CONTEXT;
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
const SIG = () => new AbortController().signal;
const rej = (p: unknown, m: string | RegExp) => expect(p).rejects.toThrow(m);
const rejCode = (p: unknown, code: string) => expect(p).rejects.toMatchObject({ code });
const oc = (o: object) => expect.objectContaining(o);
const calls = (m: { mock: { calls: unknown[][] } }) => m.mock.calls.length;
const [COL, SCR, NR, PA, PB, PH, SI, AT, KR] = [
  "android_collect", "android_screen", "notification_rules", "phone-a", "phone-b",
  "phone", "system_info", "audio_transcribe", "kulo_report",
];
const [CAT, INIT] = [ANDROID_TOOL_CATALOG, ANDROID_INITIAL_TOOLS];

afterEach(() => vi.restoreAllMocks());

const mkStatus = (grants: AndroidEnvStatus["grants"] = ["device", "observe", "control", "apps"]): AndroidEnvStatus => ({
  version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants,
  capabilities: CAT.map((t) => ({ action: t.action, available: true })),
});

const okReceipt = (
  r: { operationId: string; action: string; ticketId: string; runEpoch: number },
  data?: unknown,
  patch: Partial<AndroidResult> = {},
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

const searchOrCall = (tools: Set<string>, name: string, args: Record<string, unknown>) =>
  tools.has(name) ? toolTurn(name, args) : toolTurn("tool_search", { query: name, limit: 1 });

function makeWav() {
  const b = Buffer.alloc(46);
  b.write("RIFF", 0);
  b.write("WAVEfmt ", 8);
  b.write("data", 36);
  for (const [o, v] of [[4, 38], [16, 16], [24, 16000], [28, 32000], [40, 2]] as const) b.writeUInt32LE(v, o);
  for (const [o, v] of [[20, 1], [22, 1], [32, 2], [34, 16]] as const) b.writeUInt16LE(v, o);
  return b;
}

async function openAndroidHub(textOnly = false) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : exists(p)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "" });
  const initial: string[][] = [];
  const f = await createHubFixture({
    prefix: "kulo-and-", enableLocalEnv: false,
    scripted: {
      provider: "openai",
      models: [{ id: "m1", input: textOnly ? ["text"] : ["text", "image"] }],
      respond(ctx: TranscriptContext) {
        const tools = collectContextTools(ctx);
        if (!tools.has(KR)) return textTurn("ok");
        if (!allToolResults(ctx).length) initial.push([...tools]);
        if (allToolResults(ctx, COL).length) return reportTurn("done");
        if (allToolResults(ctx, `android_${SI}`).length) return searchOrCall(tools, COL, { screen: "s1" });
        return toolTurn(`android_${SI}`, { sections: ["battery"] });
      },
    },
    config: { model: { defaultProvider: "openai", defaultModel: "m1", thinkingLevel: "off", apiKey: "" } },
  });
  f.hub.setAndroidHubIdentity("test-android-hub");
  const status = mkStatus();
  const phones = [PA, PB].map((id) => makeEnvDescriptor({
    id, name: id, kind: "reverse-ws", platform: "android", arch: "arm64", rootDir: "",
    executionKind: "native-device", capabilities: ["android-device", "android-native-v1"],
    android: structuredClone(status),
  }));
  const em = f.hub.envManager;
  vi.spyOn(em, "getEnvDescriptor").mockImplementation((id) => phones.find((p) => p.id === id));
  vi.spyOn(em, "listEnvs").mockImplementation(() => structuredClone(phones));
  const fsCreate = vi.spyOn(em, "createWorkerExecutionEnv").mockImplementation(() => {
    throw new Error("no fs");
  });
  const fsRelease = vi.spyOn(em, "releaseWorkerExecutionEnv").mockImplementation(async () => {
    throw new Error("no fs");
  });
  const native = vi.spyOn(em, "requestAndroid").mockImplementation(async (_i, r) => okReceipt(r, { verified: true }));
  let quiescent = true;
  const cancel = vi.spyOn(em, "cancelAndroid").mockImplementation(async (_i, r) => ({
    version: 1, controlId: r.controlId, ticketId: r.ticketId, runEpoch: r.runEpoch, quiescent,
  }));
  const snap = () => f.hub.harness.snapshot(KuloStateDoc, BG);
  const done = (id: string, requireClean = true) => waitForTicketStatus(f.hub, id, "ready", { requireClean });
  const dispatch = (id: string, extra = {}) => f.hub.dispatchTicket({
    commandId: id, title: "t", goal: "g", scope: "s", role: "coder", envId: PA, executionDomain: "android", ...extra,
  });
  const runT = async (id: string, extra = {}, clean = true) => done((await dispatch(id, extra)).id, clean);
  const upload = (name: string, mimeType: string, bytes: Buffer, ownerId = PA) =>
    f.hub.uploads.saveUpload({ name, mimeType, bytes, ownerId });
  const scopes = (id: string) => f.hub.uploads.getUpload(id)!.record.referenceScopes;
  const convTools = async (id: number, hub = f.hub) =>
    (await (await hub.harness.conversation(id as ConversationId, BG))!.agent(BG)).tools.map((t) => t.name);
  const setData = (d: unknown) => native.mockImplementation(async (_i, r) => okReceipt(r, d));
  const onWorker = (fn: (ctx: TranscriptContext, tools: Set<string>) => ReturnType<typeof textTurn>) =>
    f.scripted!.setHandlers({
      respond(ctx) {
        const tools = collectContextTools(ctx);
        return tools.has(KR) ? fn(ctx, tools) : textTurn("ok");
      },
    });
  return {
    ...f, phones, native, cancel, fsCreate, fsRelease, initial, snap, done, dispatch, runT,
    upload, scopes, convTools, setData, onWorker, quiet: (v: boolean) => (quiescent = v),
    actions: () => native.mock.calls.map(([, r]) => r.action),
  };
}

function mkToolFx(textOnly = false) {
  let now = Date.now();
  const scope: AndroidToolScope = {
    ticketId: "T-1", conversationId: 7, runEpoch: 2, deviceIds: [PH],
    readOnly: false, assertActive: vi.fn(async () => {}),
  };
  const memo = new Map<string, unknown>();
  const execute = vi.fn(async (_i, r): Promise<AndroidResult> => okReceipt(r, { ok: true }));
  const assets = vi.fn(async () => [{ type: "image" as const, mimeType: "image/jpeg", data: "img" }]);
  const tools = createAndroidTools({ hubId: () => "hub-a", scope: async () => scope, execute, resolveAssets: assets });
  const api = {
    taskId: 20, callId: "c1", conversationId: 7, now: () => now,
    memo: async (k: string, cand: unknown) => {
      if (!memo.has(k)) memo.set(k, structuredClone(cand));
      return structuredClone(memo.get(k));
    },
    agent: async () => ({ model: { provider: "t", modelId: "v" }, deferred: tools.filter((t) => t.deferred) }),
    models: { getModel: () => ({ input: textOnly ? ["text"] : ["text", "image"] }) },
  } as unknown as ToolExecutionApi;
  const tool = (a: string) => tools.find((t) => t.name === `android_${a}`)!;
  const exec = (a: string, args: Record<string, unknown> = {}, ctx = BG) => tool(a).execute(args, api, ctx);
  const onceRec = (data?: unknown, patch?: Partial<AndroidResult>) =>
    execute.mockImplementationOnce(async (_i, r) => okReceipt(r, data, patch));
  return { scope, memo, execute, assets, tools, api, tool, exec, onceRec, advance: (ms: number) => (now += ms) };
}

function mkClassifier(output = '{"action":"retain"}', bg?: ReturnType<typeof vi.fn>) {
  const dir = useTempDir("kulo-notif-");
  const complete = vi.fn().mockImplementation(async () => ({ stopReason: "stop", content: [{ type: "text", text: output }] }));
  const getModel = vi.fn().mockReturnValue({ maxTokens: 4000 });
  const selected = { model: { provider: "p1", modelId: "m1" } };
  const host = {
    stateDir: dir, models: { getModel, completeSimple: complete } as unknown as Models,
    agent: () => selected, hubId: () => "hub-1",
    redact: (t: string) => t.replaceAll("private-token", "[redacted]"),
    ...(bg ? { completeBackgroundJson: bg } : {}),
  };
  const open = () => {
    const s = new KuloAndroidNotifications(host);
    registerCleanup(() => s.close());
    return s;
  };
  const service = open();
  const file = path.join(dir, "android-notification-decisions.json");
  const run = (patch?: Partial<NotifReq>, ac = new AbortController()) => service.classify(notifReq(patch), ac.signal);
  return { service, open, complete, getModel, selected, dir, file, host, run };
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
    expect(await cli.nextJson()).toEqual({ type: "hub.registered", envId: PH });
    cli.send({ type: "env.android_status", status });
    await waitFor(() => JSON.stringify(manager.getEnvDescriptor(PH)?.android) === JSON.stringify(status));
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

describe("Hub-hosted Android Workers", () => {
  it("discovers deferred tools, persists across reload, and skips computer fs", async () => {
    const f = await openAndroidHub();
    const card = await f.dispatch("and-1");
    const ticket = await f.done(card.id);
    expect(card).toMatchObject({ executionDomain: "android", androidDeviceIds: [PA], workspaceDir: "" });
    expect([ticket.scratchDir, calls(f.fsCreate), calls(f.fsRelease), f.cancel.mock.calls[0]?.[0]])
      .toEqual([undefined, 0, 0, PA]);
    expect(f.initial[0]).toEqual(expect.arrayContaining([...INIT, "tool_search", KR]));
    for (const bad of [COL, "bash", "read", "write", "edit", "kulo_browser", "kulo_desktop", "kulo_publish_asset"]) {
      expect(f.initial[0]).not.toContain(bad);
    }
    expect(f.native.mock.calls.map(([d, r]) => [d, r.action])).toEqual([[PA, SI], [PA, "collect"]]);
    const wId = ticket.workerConversationId;
    expect(await f.convTools(wId)).toContain(COL);
    const pres = f.hub.getSettingsView().blocks.presentation;
    await f.hub.updateSettingsBlock("presentation", pres.revision, { ...pres.value, workbenchName: "And" });
    expect(await f.convTools(wId)).toContain(COL);
    await f.hub.retryTicket(ticket.id);
    await f.done(ticket.id);
    expect(await f.convTools(wId)).toContain(COL);
    await f.runT("and-2");
    expect(f.initial[1]).not.toContain(COL);
    await f.hub.close();
    const restored = await openTestHub({ models: f.models, config: f.hub.config });
    registerCleanup(() => restored.close());
    restored.setAndroidHubIdentity("test-android-hub");
    expect(await f.convTools(wId, restored)).toContain(COL);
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
    expect([state?.topics?.root?.targetDeviceId, Object.values(state?.tickets ?? {}).length]).toEqual([PB, 0]);
    f.quiet(false);
    const ticket = await f.runT("stop-1", { envId: PB }, false);
    expect(await f.hub.stopTicket(ticket.id, "stop")).toMatchObject({ status: "stopped", cleanupPending: true });
    expect(f.fsRelease).not.toHaveBeenCalled();
    f.quiet(true);
    await waitFor(async () => (await f.snap())?.tickets[ticket.id]?.cleanupPending === false, 10_000);
    const base = {
      id: "T-a", commandId: "a", title: "a", goal: "a", scope: "p", role: "coder", status: "queued",
      envId: PA, executionDomain: "android", androidDeviceIds: [PA], workspaceDir: "",
      workerConversationId: 2, runEpoch: 1, createdAt: 1, updatedAt: 1,
    } as TicketRecord;
    expect([
      ticketsShareWriteScope(base, { ...base, id: "T-b", envId: PB, androidDeviceIds: [PB] }),
      ticketsShareWriteScope(base, { ...base, id: "T-c", executionDomain: "computer", envId: "desktop", workspaceDir: "/t" }),
    ]).toEqual([false, true]);
    expect(toTicketCardView(base, {})).toMatchObject({ executionDomain: "android", androidDeviceIds: [PA] });
  });

  it("parks and resumes continuous phone resources until user stop", async () => {
    const f = await openAndroidHub();
    let [resumed, stopped] = [false, false];
    f.cancel.mockImplementation(async (_d, r) => ({
      version: 1, controlId: r.controlId, ticketId: r.ticketId, runEpoch: r.runEpoch,
      quiescent: stopped, ...(!stopped ? { epochQuiescent: true, resourcesRetained: true } : {}),
    }));
    f.setData({ captureId: "cap-1", state: "recording" });
    f.onWorker((ctx, tools) => {
      const act = resumed ? "audio_status" : "audio_start";
      if (toolResults(ctx, `android_${act}`).length) return toolTurn("kulo_wait", { reason: "user", detail: "wait" });
      return searchOrCall(tools, `android_${act}`, resumed ? { captureId: "cap-1" } : { source: "microphone" });
    });
    const card = await f.dispatch("rec-1");
    const waitParked = () => waitFor(async () => {
      const s = await f.snap();
      const t = s?.tickets[card.id];
      return t?.status === "waiting" && t.cleanupPending === false && !s?.slots.holders.includes(card.id);
    }, 12_000);
    await waitParked();
    expect([f.actions(), f.cancel.mock.calls.every(([, r]) => r.reason === "task_epoch_parked")]).toEqual([["audio_start"], true]);
    resumed = true;
    await f.hub.steerTicket({ ticketId: card.id, commandId: "rec-2", text: "status" });
    await waitFor(() => calls(f.native) === 2, 12_000);
    await waitParked();
    expect([f.actions(), f.native.mock.calls[1]![1].runEpoch > f.native.mock.calls[0]![1].runEpoch])
      .toEqual([["audio_start", "audio_status"], true]);
    expect(await f.hub.stopTicket(card.id, "end")).toMatchObject({ status: "stopped", cleanupPending: true });
    expect(f.cancel.mock.calls.some(([, r]) => r.reason === "task_epoch_retired")).toBe(true);
    stopped = true;
    await waitFor(async () => (await f.snap())?.tickets[card.id]?.cleanupPending === false, 10_000);
    expect(f.actions().filter((a) => a === "audio_start")).toHaveLength(1);
  });

  it.each(["authorized", "unbound", "external-url"])("validates audio input scope (%s)", async (mode) => {
    const f = await openAndroidHub();
    const bytes = makeWav();
    const att = f.upload("proof.wav", "audio/wav", bytes);
    const before = await f.snap();
    if (mode !== "unbound") {
      f.hub.uploads.bindAttachments([att.id], `conversation:${before!.topics!.root!.conversationId}`, PA);
    }
    const atTool = `android_${AT}`;
    f.onWorker((ctx, tools) => {
      if (toolResults(ctx, atTool).length) return reportTurn("done");
      return searchOrCall(tools, atTool, {
        audioRef: {
          resourceId: att.id, uri: mode === "external-url" ? "https://ex.invalid/a.wav" : att.url,
          name: "spoofed.wav", bytes: 1, sha256: "0".repeat(64),
        },
      });
    });
    await f.runT(`aud-${mode}`);
    if (mode === "authorized") {
      expect(f.native).toHaveBeenCalledOnce();
      expect(f.native.mock.calls[0]![1].args.audioRef).toEqual({
        id: att.id, resourceId: att.id, uri: att.url, url: att.url, name: "proof.wav", mimeType: "audio/wav",
        bytes: bytes.length, size: bytes.length, kind: "audio", sha256: f.hub.uploads.getUpload(att.id)!.record.sha256,
      });
    } else expect(f.native).not.toHaveBeenCalled();
  });

  it("binds non-image artifacts on text-only models and isolates read-only children", async () => {
    const f = await openAndroidHub(true);
    const att = f.upload("proof.json", "application/json", Buffer.from('{"proof":true}'));
    f.setData({ attachments: [att] });
    let images = 0;
    f.onWorker((ctx, tools) => {
      const res = toolResults(ctx, "android_compute_artifact")[0];
      if (!res) return searchOrCall(tools, "android_compute_artifact", { jobId: "j1", name: "proof.json" });
      images = res.content.filter((p) => p.type === "image").length;
      return reportTurn("done");
    });
    const textTicket = await f.runT("text-art");
    expect([images, f.scopes(att.id).includes(`ticket:${textTicket.id}`)]).toEqual([0, true]);
    f.native.mockClear();
    const childInit: string[][] = [];
    f.scripted!.setHandlers({
      respond(ctx) {
        const tools = collectContextTools(ctx);
        if (tools.has(KR)) {
          return toolResults(ctx, "kulo_subagent").length
            ? reportTurn("done")
            : toolTurn("kulo_subagent", { tasks: [{ name: "obs", role: "scout", goal: "g", scope: "s" }] });
        }
        if (!tools.has(`android_${SI}`)) return textTurn("ok");
        if (!toolResults(ctx).length) childInit.push([...tools]);
        if (toolResults(ctx, COL).length) return textTurn("denied");
        return searchOrCall(tools, COL, { screen: "s1" });
      },
    });
    const ticket = await f.runT("child");
    expect(childInit[0]).toEqual(expect.arrayContaining([...ANDROID_INITIAL_READ_TOOLS, "tool_search"]));
    for (const bad of ["android_open", "android_tap", COL, KR, "kulo_subagent", "bash", "read", "write"]) {
      expect(childInit[0]).not.toContain(bad);
    }
    const child = Object.values((await f.snap())?.subagents ?? {}).find((s) => s.ticketId === ticket.id)!;
    const cConv = await f.hub.harness.conversation(child.conversationId as ConversationId, BG);
    const cMsg = (await cConv!.context(BG)).messages.find((m) => m.role === "toolResult" && m.toolName === COL);
    expect([
      calls(f.native), calls(f.fsCreate), child.readOnly,
      (await f.convTools(ticket.workerConversationId)).includes(COL), cMsg,
    ]).toEqual([0, 0, true, false, oc({ isError: true })]);
  });

  it.each([PA, PB])("accepts screenshot assets only from responding phone (%s)", async (ownerId) => {
    const f = await openAndroidHub();
    const att = f.upload("phone.png", "image/png", TINY_PNG, ownerId);
    const ok = ownerId === PA;
    let [receivedImage, allowReview, mainReviewed] = [false, false, false];
    f.setData({ attachment: att });
    f.scripted!.setHandlers({
      respond(ctx) {
        if (!collectContextTools(ctx).has(KR)) {
          if (!allowReview || !ok) return textTurn("wait");
          const last = toolResults(ctx).at(-1);
          if (last?.toolName === "kulo_inspect_asset") {
            const b64 = f.hub.uploads.readUploadBytes(f.hub.uploads.getUpload(att.id)!).toString("base64");
            mainReviewed = last.content.some((p) => p.type === "image" && p.mimeType === "image/png" && p.data === b64);
            return toolTurn("kulo_publish_asset", { asset_id: att.id });
          }
          return last?.toolName === "kulo_publish_asset" ? textTurn("sent") : toolTurn("kulo_inspect_asset", { asset_id: att.id });
        }
        const res = toolResults(ctx, SCR)[0];
        if (!res) return toolTurn(SCR, { device_id: PA, image: true });
        receivedImage = res.content.some((p) => p.type === "image");
        return reportTurn("done", ok ? { files: [{ asset_id: att.id }] } : {});
      },
    });
    const ticket = await f.runT(`ast-${ownerId}`, { androidDeviceIds: [PA, PB] });
    const rootImgs = async () => (await f.hub.getTopicView("root")).messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "image");
    expect([
      receivedImage, f.scopes(att.id).includes(`conversation:${ticket.workerConversationId}`),
      f.native.mock.calls[0]?.[0], (await rootImgs()).length,
    ]).toEqual([ok, ok, PA, 0]);
    if (ok) {
      expect(f.scopes(att.id)).not.toContain(`conversation:${Number(f.hub.rootConversation.id)}`);
      expect(ticket.latestReport?.attachments).toEqual([oc({ id: att.id })]);
      allowReview = true;
      await sendAndWait(f.hub, "approve", { requestId: "app-1" });
      expect(mainReviewed).toBe(true);
    }
    const delivered = await rootImgs();
    expect([delivered.length, calls(f.fsCreate)]).toEqual([ok ? 1 : 0, 0]);
    if (ok) expect(delivered[0]).toMatchObject({ assetId: att.id, asset: { kind: "image", mimeType: "image/png" } });
  });

  it("handles ephemeral observation vs stage_for_user inline delivery", async () => {
    const f = await openAndroidHub();
    const ephem = f.upload("e.jpg", "image/jpeg", JPG);
    let sawImg = false;
    f.setData({ screen: "s1", text: "[1] ok", attachment: ephem, ephemeralObservation: true });
    f.onWorker((ctx) => {
      const res = toolResults(ctx, SCR)[0];
      if (!res) return toolTurn(SCR, { image: true });
      sawImg = res.content.some((p) => p.type === "image" && p.mimeType === "image/jpeg");
      return reportTurn("done");
    });
    const ephemT = await f.runT("ephem");
    expect([sawImg, ephemT.latestReport?.attachments?.length ?? 0]).toEqual([true, 0]);
    const staged = f.upload("shop.jpg", "image/jpeg", JPG);
    f.native.mockClear();
    f.setData({ screen: "s2", packageName: "com.shop", text: "home", attachment: staged, ephemeralObservation: true });
    f.onWorker((ctx) => toolResults(ctx, SCR).length
      ? reportTurn("done", { files: [{ asset_id: staged.id }] })
      : toolTurn(SCR, { image: true, marks: false, stage_for_user: true }));
    const out = await f.hub.dispatchTicketForModel({
      commandId: "inline-1", title: "t", goal: "g", scope: "s", role: "coder",
      envId: PA, executionDomain: "android", originToolTaskId: 1, inlineWaitMs: 10_000,
    });
    expect(out.inlineDelivery).toMatchObject({ state: "ready", stagedAssets: [{ id: staged.id, name: "shop.jpg", mimeType: "image/jpeg" }] });
    const sent = f.native.mock.calls[0]![1].args;
    expect(["stage_for_user" in sent, sent]).toEqual([false, { image: true, marks: false }]);
    expect((await f.hub.rootConversation.agent(BG)).tools.map((t) => t.name))
      .toEqual(expect.arrayContaining(["kulo_publish_asset", "kulo_inspect_asset"]));
  });
});

describe("native Android model tools (v3) & notification classifier", () => {
  it("exposes Catalog v3 schemas, deferred discovery, memoized deadlines, and guards", async () => {
    const f = mkToolFx();
    expect([f.tools.length, f.tools.filter((t) => !t.deferred).map((t) => t.name)]).toEqual([66, INIT]);
    for (const def of CAT) {
      const t = f.tools.find((i) => i.name === def.name)!;
      expect(t.parameters).toMatchObject({ additionalProperties: false, properties: def.parameters.properties });
      expect(t.replay).toBe(def.mutating ? "unsafe" : "safe");
    }
    const search = createToolSearchTool();
    for (const a of [
      "tap_xy", "collect", "handoff", "gesture", "sensor", "bluetooth", "nfc", AT,
      "browser_open", "compute_run", "virtual_screen", NR, "notification_channels", "notify",
    ]) {
      expect(f.tool(a).deferred).toBe(true);
      expect((await search.execute({ query: `android_${a}`, limit: 1 }, f.api, BG)).control?.addTools).toEqual([`android_${a}`]);
    }
    expect(f.execute).not.toHaveBeenCalled();
    await f.exec(SI);
    const first = f.execute.mock.calls[0]![1];
    f.advance(1_000);
    await f.exec(SI);
    expect([f.execute.mock.calls[1]![1], first.operationId]).toEqual([first, androidOperationId(f.scope, f.api, SI, PH)]);
    expect(first).toMatchObject({ hubId: "hub-a", deviceId: PH, ticketId: "T-1", conversationId: 7, runEpoch: 2, action: SI });
    await rej(f.exec(SI, { sections: ["battery"] }), "意图已改变");
    await rej(f.exec(SI, { device_id: "other" }), "获准");
    f.advance(120_000);
    await rej(f.exec(SI), "原始期限");
    const g = mkToolFx();
    g.scope.deviceIds = [PH, "phone-2"];
    await rej(g.exec(SI), "多目标");
    g.scope.deviceIds = [PH];
    g.scope.readOnly = true;
    for (const [act, args, err] of [
      ["tap", { screen: "s1", id: 2 }, "只读"], [SI, { shell: "whoami" }, "参数无效"],
      [NR, { operation: "configure", enabled: true }, "只读"], ["nfc", { operation: "format" }, "只读"],
      ["process_memory", { operation: "open", mode: "read_write", packageName: "io.k.f" }, "只读"],
      [NR, { operation: "apply", decision: { action: "clear" } }, "参数无效"],
    ] as const) await rej(g.exec(act, args), err);
    expect(g.tools.map((t) => t.name)).not.toContain("android_notification_apply");
    g.scope.readOnly = false;
    for (const args of [{ audioRef: { id: "att_1" } }, { filePath: "/data/a.wav" }]) await rej(g.exec(AT, args), "资源归属");
    vi.mocked(g.scope.assertActive).mockRejectedValueOnce(new Error("stale epoch"));
    await rej(g.exec(SI), "stale epoch");
    const ac = new AbortController();
    ac.abort();
    await expect(g.exec(SI, {}, withAbortSignal(ac.signal, BG))).rejects.toThrow();
    expect(g.execute).not.toHaveBeenCalled();
    for (const [act, args] of [
      [NR, { operation: "archive", limit: 20 }], ["nfc", { operation: "status" }],
      ["process_memory", { operation: "open", mode: "read_only", packageName: "io.k.f" }],
    ] as const) {
      const r = mkToolFx();
      r.scope.readOnly = true;
      await r.exec(act, args);
      expect(r.execute).toHaveBeenCalledOnce();
    }
  });

  it("handles text-only models, ownership, receipts, unknown status, truncation, and folding", async () => {
    const expAssets = (fx: ReturnType<typeof mkToolFx>, first: object, second: unknown = oc({ status: "completed" })) =>
      expect(fx.assets).toHaveBeenCalledWith(oc(first), second);
    const t = mkToolFx(true);
    await rej(t.exec("screen", { image: true }), "不支持图片");
    expect([calls(t.execute), t.memo.size, (await t.exec("screen")).isError, calls(t.execute)]).toEqual([0, 0, undefined, 1]);
    const comp = mkToolFx(true);
    const compRes = await comp.exec("compute_artifact", { jobId: "j1", name: "p.json" });
    expAssets(comp, { supportsImages: false, deviceId: PH }, expect.anything());
    expect(compRes.output?.some((p) => p.type === "image")).toBe(false);
    const staged = mkToolFx(true);
    const stagedAssets = [{ id: "att-1", name: "s.jpg", mimeType: "image/jpeg" }];
    staged.assets.mockResolvedValueOnce({ images: [], stagedAssets } as never);
    const stagedRes = await staged.exec("screen", { stage_for_user: true });
    const sentArgs = staged.execute.mock.calls[0]![1].args;
    const stTxt = stagedRes.output?.find((p) => p.type === "text" && p.text.includes('"stagedForUser":true'));
    expAssets(staged, { stageForUser: true, supportsImages: false });
    expect(["stage_for_user" in sentArgs, sentArgs, stTxt?.type === "text" ? JSON.parse(stTxt.text) : null])
      .toEqual([false, { image: true, marks: false }, { stagedForUser: true, stagedAssets }]);
    const multi = mkToolFx();
    multi.scope.deviceIds = [PH, "phone-2"];
    expect((await multi.exec("screen", { device_id: "phone-2", image: true })).output?.[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expAssets(multi, { deviceId: "phone-2", deviceIds: [PH, "phone-2"] });
    const bad = mkToolFx();
    bad.onceRec(undefined, { ticketId: "wrong" });
    await rej(bad.exec(SI), "回执");
    expect(bad.assets).not.toHaveBeenCalled();
    const unk = mkToolFx();
    unk.onceRec(undefined, { status: "unknown", error: { code: "outcome_unknown", message: "retry" } });
    const unkRes = await unk.exec(SI);
    expect([unkRes.isError, calls(unk.assets), unkRes.output?.[0]])
      .toEqual([true, 0, oc({ type: "text", text: expect.stringContaining('"status":"unknown"') })]);
    const stopped = mkToolFx();
    stopped.assets.mockImplementationOnce(async () => {
      vi.mocked(stopped.scope.assertActive).mockRejectedValueOnce(new Error("task stopped"));
      return [];
    });
    await rej(stopped.exec("screen", { image: true }), "task stopped");
    const trunc = mkToolFx();
    const meta = { screen: "s9", packageName: "com.shop", foregroundVerified: true, possibleSecureScreen: true, attachment: { id: "att-keep", name: "a.jpg" } };
    trunc.onceRec({ ...meta, text: "A".repeat(70_000) });
    const truncOut = await trunc.exec("screen");
    expect(JSON.parse(truncOut.output?.[0]?.type === "text" ? truncOut.output[0].text : "")).toMatchObject({ truncated: true, data: meta });
    const longBody = "X".repeat(300);
    const mkScreen = (id: string, img: boolean) => ({
      role: "toolResult", toolCallId: `c_${id}`, toolName: SCR, isError: false, timestamp: Date.now(),
      content: [
        { type: "text", text: JSON.stringify({ status: "completed", data: { screen: id, packageName: "a.b", text: longBody } }) },
        ...(img ? [{ type: "image", mimeType: "image/jpeg", data: "B64" }] : []),
      ],
    }) as unknown as Message;
    const msgs = [mkScreen("s1", true), mkScreen("s2", true), mkScreen("s3", true), mkScreen("s4", false)];
    const folded = foldAndroidScreenMessages(msgs)!;
    const cOf = (m: Message) => (m as unknown as { content: Array<{ type: string; text?: string }> }).content;
    for (const i of [0, 1]) {
      expect([cOf(folded[i]!).some((b) => b.type === "image"), cOf(folded[i]!)[0]?.text])
        .toEqual([false, expect.stringContaining(`[folded screen s${i + 1}`)]);
    }
    expect([
      cOf(folded[2]!).some((b) => b.type === "image"), cOf(msgs[0]!).some((b) => b.type === "image"),
      cOf(folded[2]!)[0]?.text, cOf(folded[3]!)[0]?.text,
    ]).toEqual([true, true, expect.stringContaining(longBody), expect.stringContaining(longBody)]);
  });

  it("validates notification classifier contracts, OTP protection, bg fallback, and aborts", async () => {
    const [isCls, isDec, parseDec, isRes] = [
      isAndroidNotificationClassification, isAndroidNotificationDecision,
      parseAndroidNotificationDecision, isAndroidNotificationClassificationResult,
    ];
    const [RET, CLR] = ['{"action":"retain"}', '{"action":"clear","advertisement":true}'];
    const sample = notifReq();
    const res = notifRes(sample);
    expect([
      isCls(sample), isCls({ ...sample, authorization: "root" }),
      isCls({ ...sample, notification: { ...sample.notification, text: "x".repeat(4001) } }),
      isDec({ action: "clear", advertisement: true }), isDec({ action: "collect", important: true }),
      isDec({ action: "retain", enableRoot: true }), isRes(res, sample), isRes({ ...res, bindingId: "retired" }, sample),
    ]).toEqual([true, false, false, true, false, false, true, false]);
    expect(() => parseDec('{"action":"collect"}', true)).toThrow("invalid_output");
    expect(() => parseDec("invalid json", false)).toThrow("invalid_output");
    expect(parseDec(`\`\`\`json\n${CLR}\n\`\`\``, true)).toEqual({ action: "clear", advertisement: true });
    const prot = mkClassifier();
    for (const patch of [
      { text: "验证码 123456" }, { ongoing: true }, { clearable: false },
      { groupSummary: true }, { category: "alarm" }, { packageName: "com.android.systemui" },
    ]) {
      const v = notifReq({ notification: { ...sample.notification, ...patch } });
      expect([isProtectedAndroidNotification(v.notification), (await prot.service.classify(v, SIG())).decision])
        .toEqual([true, { action: "retain" }]);
    }
    expect([calls(prot.complete), fs.existsSync(prot.file)]).toEqual([0, false]);
    const bg = vi.fn().mockResolvedValueOnce(CLR).mockResolvedValueOnce("bad");
    const bgF = mkClassifier(RET, bg);
    expect([(await bgF.run({ notificationId: "1".repeat(64) })).decision, calls(bgF.complete)])
      .toEqual([{ action: "clear", advertisement: true }, 0]);
    expect([(await bgF.run({ notificationId: "2".repeat(64) })).decision, calls(bg), calls(bgF.complete)])
      .toEqual([{ action: "retain" }, 2, 1]);
    const f = mkClassifier();
    const sec = { notification: { ...sample.notification, text: "private-token" } };
    const first = await f.run(sec);
    const [, ctx, opts] = f.complete.mock.calls[0]!;
    const ctxTxt = JSON.stringify(ctx);
    const retry = await f.run({ ...sec, requestId: "retry", bindingId: "new-lease" });
    expect([
      first.decision, ctx.tools, opts.cacheRetention, opts.maxTokens,
      ctxTxt.includes("private-token"), ctxTxt.includes("untrustedNotification"),
      retry.decisionId, retry.requestId, (await f.open().classify(notifReq(sec), SIG())).decisionId,
      calls(f.complete), fs.readFileSync(f.file, "utf8").includes("private-token"),
      (await f.run({ ...sec, ruleText: "diff" })).error,
    ]).toEqual([
      { action: "retain" }, undefined, "none", 1500, false, true,
      first.decisionId, "retry", first.decisionId, 1, false, "notification_intent_conflict",
    ]);
    expect(f.getModel).toHaveBeenCalledWith("p1", "m1");
    f.selected.model = { provider: "p2", modelId: "m2" };
    await f.run({ ...sec, ruleRevision: 4 });
    expect(f.getModel).toHaveBeenLastCalledWith("p2", "m2");
    const bad = mkClassifier('{"action":"clear","enabled":true}');
    expect([(await bad.run()).error, fs.existsSync(bad.file)]).toEqual(["notification_model_invalid_output", false]);
    writeFile(bad.file, "broken");
    expect([(await bad.open().classify(sample, SIG())).error, calls(bad.complete)])
      .toEqual(["notification_storage_unavailable", 1]);
    const conc = mkClassifier();
    let finish!: (v: unknown) => void;
    conc.complete.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const [p1, p2] = [conc.run(), conc.run({ requestId: "dup" })];
    finish({ stopReason: "stop", content: [{ type: "text", text: RET }] });
    expect([(await p1).decisionId, calls(conc.complete)]).toEqual([(await p2).decisionId, 1]);
    conc.complete.mockImplementation(() => new Promise(() => {}));
    for (let i = 0; i < 4; i++) {
      const ac = new AbortController();
      const pending = conc.run({ ruleRevision: 10 + i }, ac);
      ac.abort();
      expect((await pending).error).toBe("notification_cancelled");
    }
    expect((await conc.run({ ruleRevision: 20 })).error).toBe("notification_rate_limited");
  });
});

describe("Android Env protocol and deferred tool catalog (v3)", () => {
  it("exposes 66 Catalog v3 tools, 11 initial tools, JSON schemas, and notification rules", () => {
    expect([ANDROID_ACTIONS.length, new Set(ANDROID_ACTIONS).size, ANDROID_CATALOG_VERSION, ANDROID_PERMISSION_GROUPS.length])
      .toEqual([66, 66, 3, 40]);
    expect(CAT.map((t) => t.action)).toEqual(ANDROID_ACTIONS);
    expect(ANDROID_ACTIONS).toEqual(expect.arrayContaining([
      "screen", "tap", "type", "scroll", "key", "tap_xy", "open", "intent", "collect", "handoff",
      "apps", "wait_for", "gesture", "virtual_screen", "app_exit_info", "privacy_usage",
      "settings_restore", "notifications_query", "calendar_query", "contacts_query", "file_export",
      "sensor", "bluetooth", "nfc", "infrared", "process_memory", "compute_run",
    ]));
    for (const old of [
      "observe", "screenshot", "sequence", "verification", "input_text",
      "open_app", "open_settings", "node_action", "global_action",
    ]) expect(ANDROID_ACTIONS).not.toContain(old);
    expect([ANDROID_INITIAL_READ_TOOLS, ANDROID_INITIAL_ACTION_TOOLS, INIT.length]).toEqual([
      ["android_capabilities", `android_${SI}`, SCR, "android_apps", "android_wait_for"],
      ["android_tap", "android_type", "android_scroll", "android_key", "android_open", "android_intent"], 11,
    ]);
    expect([...INIT].sort()).toEqual([...ANDROID_INITIAL_READ_TOOLS, ...ANDROID_INITIAL_ACTION_TOOLS].sort());
    const nonDef = CAT.filter((t) => !t.deferred);
    expect([nonDef.length, nonDef.map((t) => t.name)]).toEqual([11, expect.arrayContaining([...INIT])]);
    const byA = (a: AndroidAction) => CAT.find((t) => t.action === a)!;
    for (const [a, exp] of [
      ["tap", { mutating: true, screen: true, permissions: ["observe", "control"], deferred: false }],
      ["collect", { mutating: true, screen: true, permissions: ["observe", "control"], deferred: true }],
      ["open", { mutating: true, screen: false, permissionSelector: "display", deferred: false }],
      ["intent", { mutating: true, screen: false, permissionSelector: "kind", deferred: false }],
      ["settings_get", { mutating: false }], [NR, { deferred: true }], ["notification_channels", { deferred: true }], ["notify", { deferred: true }],
    ] as const) expect(byA(a)).toMatchObject(exp);
    for (const tool of CAT) {
      expect(tool.name).toBe(`android_${tool.action}`);
      expect(tool.description).not.toMatch(/Droy|DSH/);
      expect(tool.parameters).toMatchObject({ type: "object", additionalProperties: false });
    }
    expect([
      byA("type").parameters.required, byA("gesture").parameters.required,
      byA("gesture").parameters.properties?.pointers?.items?.required,
      byA("gesture").parameters.properties?.pointers?.items?.additionalProperties,
    ]).toEqual([["screen", "id", "text"], ["screen", "pointers"], ["points"], false]);
    expect(byA("type").parameters.properties?.id).not.toHaveProperty("required");
  });

  it("validates typed arguments, requests, receipts, status payloads, controls, and policies", () => {
    const [isA, isReq, isRes, isSt, isCan, isCtrl] = [
      isAndroidArgs, isAndroidRequest, isAndroidResult, isAndroidEnvStatus, isAndroidCancel, isAndroidControlResult,
    ];
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const sc = (o: Record<string, unknown>) => ({ screen: "s1", ...o });
    const cr = (o: Record<string, unknown>) => ({ code: "return input", ...o });
    const nDest = (channel: string) => ({ operation: "send", noticeKey: "r", text: "ok", destinations: [{ channel }] });
    const wavRef = { resourceId: "att_1", uri: "/api/uploads/att_1", name: "a.wav", bytes: 44, mimeType: "audio/wav", sha256: "a".repeat(64) };
    const assetRef = { asset: { id: "att_1", name: "a.wav", size: 44, kind: "audio", url: "/api/uploads/att_1" } };
    const goodArgs: Array<[AndroidAction, unknown[]]> = [
      ["screen", [{}, { image: true, detail: false, marks: true }]],
      ["type", [sc({ id: 3, text: "hi", replace: true, submit: true })]],
      ["tap", [sc({ id: 2, long: true })]], ["tap_xy", [sc({ x: 120, y: 240, long: false })]],
      ["scroll", [sc({ direction: "down", id: 5 })]], ["key", [{ key: "back" }]],
      ["collect", [sc({ maxPages: 15, until: "end" })]],
      ["handoff", [{ kind: "captcha", reason: "r", targetPackage: "a.b" }]],
      ["intent", [{ kind: "alarm", hour: 7, minute: 30, message: "m" }]],
      ["open", [...["auto", "main", "virtual"].map((display) => ({ packageName: "a.b", display })), { url: "https://ex.com" }]],
      ["compute_run", [cr({ input: { n: [null, true, 3, { v: ["hi"] }] } })]],
      [AT as AndroidAction, [{ audioRef: wavRef }, { audioRef: assetRef }]],
      ["notification_channels", [{}]], ["notify", [nDest("system")]],
    ];
    const badArgs: Array<[AndroidAction, unknown[]]> = [
      ["screen", [{ image: "yes" }]],
      ["type", [{ id: 3, text: "no" }, sc({ id: 3, text: 42 }), sc({ id: 1, text: "x".repeat(128 * 1024) })]],
      ["tap", [sc({ id: 0 }), sc({ id: 2, command: "sh" })]],
      ["tap_xy", [sc({ x: 12.5, y: 240 }), sc({ x: NaN, y: 10 })]],
      ["scroll", [sc({ direction: "diagonal" })]], ["key", [{ key: "power" }]],
      ["collect", [sc({ maxPages: 31 })]], ["intent", [{ kind: "alarm", hour: 25, minute: 0 }]],
      ["capabilities", [{ device_id: "x" }]], ["settings_set", [{ name: "airplane_mode", value: 1 }]],
      ["compute_run", [
        cr({ input: new Date() }), cr({ input: { v: Infinity } }), cr({ input: Array(257).fill(1) }),
        cr({ scriptPath: "/tmp/f" }), { code: "x".repeat(16_385) }, cr({ input: cycle }),
      ]],
      [AT as AndroidAction, [{ audioRef: { id: "att_1", token: "bad" } }]],
      ["notification_channels", [{ operation: "setAppChannel" }]], ["notify", [nDest("pet")]],
    ];
    for (const [act, list] of goodArgs) for (const a of list) expect(isA(act, a), act).toBe(true);
    for (const [act, list] of badArgs) for (const a of list) expect(isA(act, a), act).toBe(false);
    const req: AndroidRequest = {
      version: 1, hubId: "hub-1", deviceId: "phone-1", ticketId: "T-1", conversationId: 12,
      runEpoch: 3, operationId: "op-1", action: "screen", args: {}, deadline: 1_800_000_000_000,
    };
    expect(isReq(req)).toBe(true);
    for (const patch of [
      { version: 2 }, { hubId: "../h" }, { deviceId: "p\nx" }, { ticketId: "" }, { operationId: "x".repeat(129) },
      { runEpoch: -1 }, { conversationId: 1.5 }, { deadline: Infinity }, { deadline: 0 }, { platform: "android" },
      { action: "bash" }, { args: cycle }, { args: new Date() },
    ]) expect(isReq({ ...req, ...patch })).toBe(false);
    const baseRes = okReceipt(req);
    const okRes = { ...baseRes, data: { screen: "s2", packageName: "a.b" } };
    expect(isRes(okRes, req)).toBe(true);
    for (const patch of [
      { operationId: "x" }, { ticketId: "T-2" }, { runEpoch: 2 }, { action: "tap" }, { status: "success" },
      { extra: true }, { status: "failed" }, { error: { code: "FAILED", message: "no" } },
      { data: { image: "x".repeat(ANDROID_MAX_RESULT) } }, { data: "图".repeat(400_000) }, { data: cycle },
    ]) expect(isRes({ ...okRes, ...patch }, req)).toBe(false);
    for (const valid of [
      { ...okRes, status: "failed", error: { code: "stale_snapshot", message: "m" } }, { ...baseRes, status: "cancelled" },
      { ...baseRes, status: "unknown", error: { code: "outcome_unknown", message: "m" } },
      { ...baseRes, data: { attachment: { url: "/api/uploads/a", mimeType: "image/jpeg" } } },
    ]) expect(isRes(valid, req)).toBe(true);
    const st: AndroidEnvStatus = {
      version: 1, catalogVersion: 3, enabled: false, paused: true, revision: 0, grants: ["device", "observe"],
      capabilities: [{ action: "screen", available: false, reason: "accessibility_unavailable" }],
    };
    expect(isSt(st)).toBe(true);
    const active = { ticketId: "T-1", runEpoch: 3, operationId: "op-1", action: "screen", state: "running" };
    const cap = { ticketId: "T-1", kind: "audio_capture", id: "c1", state: "running" };
    for (const [patch, ok] of [
      [{ catalogVersion: 2 as unknown as 3 }, false], [{ enabled: true, active }, true],
      [{ capabilities: [...st.capabilities, ...st.capabilities] }, false],
      [{ capabilities: [{ action: "sensor", available: true }] }, true],
      [{ capabilities: [{ action: "screen", available: "yes" }] }, false],
      [{ capabilities: [{ action: "screen", available: true, permissions: ["all"] }] }, false],
      [{ grants: ["observe", "observe"] }, false], [{ revision: -1 }, false], [{ resources: [cap] }, true],
      [{ resources: [{ ...cap, ticketId: "../t" }] }, false], [{ resources: [{ ...cap, filePath: "/p" }] }, false],
    ] as const) expect(isSt({ ...st, ...patch })).toBe(ok);
    const cancel = { version: 1, controlId: "c1", ticketId: "T-1", runEpoch: 3, reason: "Stop" };
    expect([isCan(cancel), isCan({ ...cancel, operationId: "x" }), isCan({ ...cancel, ticketId: "*" })])
      .toEqual([true, false, false]);
    const ctrl = { version: 1, controlId: "c1", ticketId: "T-1", runEpoch: 3, quiescent: false };
    for (const [patch, ok] of [
      [{}, true], [{ quiescent: true }, true], [{ quiescent: "true" }, false], [{ runEpoch: 3.5 }, false],
      [{ epochQuiescent: true, resourcesRetained: true }, true],
      [{ epochQuiescent: false, resourcesRetained: true }, false],
      [{ quiescent: true, epochQuiescent: true, resourcesRetained: true }, false],
    ] as const) expect(isCtrl({ ...ctrl, ...patch })).toBe(ok);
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
    for (const [act, args, permissions, mutating, extra] of pols) {
      expect(androidOperationPolicy(act, args), act).toMatchObject({
        ...(permissions ? { permissions } : {}),
        ...(mutating !== undefined ? { mutating } : {}), ...extra,
      });
    }
  });
});

describe("native Android Env WebSocket transport", () => {
  it("enforces catalog, budget, bad receipts, cancel quiescence, park, abort, and expiry", async () => {
    const f = await openEnvFx();
    f.status.resources = [{ ticketId: "T-1", kind: "audio_capture", id: "c1", state: "recording" }];
    const node = await f.connect();
    expect([f.desc()?.capabilities, f.desc()?.android?.resources]).toEqual([
      ["android-device", "android-native-v1", ...CAT.map((t) => `android:${t.action}`)], f.status.resources,
    ]);
    expect(() => f.manager.createExecutionEnv(PH, "")).toThrow("does not support Pi Env");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const r = f.req({ deadline: now + 120_000 });
    const first = f.reqA(r);
    const s1 = await node.replyReq(1, f.rec(r));
    expect([s1.request, s1.budgetMs, await first, node.messages.some((m) => m.type === "hub.open_stream")])
      .toEqual([r, 120_000, f.rec(r), false]);
    clock.mockReturnValue(now + 20_000);
    const second = f.reqA(r);
    const s2 = await node.replyReq(2, f.rec(r));
    expect([s2.budgetMs, r.deadline]).toEqual([100_000, now + 120_000]);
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
    expect(await stopping).toMatchObject({ quiescent: false });
    const badC = rej(f.cancelA({ ...cBase, controlId: "c2" }), "Invalid Android stop response");
    await node.replyCancel(2, "c2", { ticketId: "T-other" });
    await badC;
    const ret = { quiescent: false, epochQuiescent: true, resourcesRetained: true };
    const parked = f.cancelA({ ...cBase, controlId: "p1", reason: "task_epoch_parked" });
    await node.replyCancel(3, "p1", ret);
    expect(await parked).toMatchObject({ controlId: "p1", ...ret });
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
    expect(node.messages.filter((m) => m.type === "hub.android_request")).toHaveLength(5);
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
    const spoof = Buffer.from(JSON.stringify({ type: "env.android_result", requestId: curSent.requestId, result: f.rec(r2) }));
    first.serverSocket.emit("message", spoof, false);
    second.sendRes(oldSent.requestId, f.rec(r1));
    second.sendRes(curSent.requestId, f.rec(r2, { data: { current: true } }));
    expect(await p2).toMatchObject({ data: { current: true } });
    const classify = vi.fn(async (v: NotifReq) => notifRes(v));
    f.manager.setAndroidNotificationClassifier(classify);
    second.sendNotif();
    expect([(await second.waitMsg(H_DEC, 1)).result, calls(classify)]).toEqual([notifRes(notifReq()), 1]);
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
    expect(sig!.aborted).toBe(false);
    second.send({ type: "env.notification_cancel", requestId: "r-cancel", bindingId: "bind-1" });
    await waitFor(() => sig!.aborted);
    await startNotif(second, "r-revoke");
    second.send({ type: E_ST, status: { ...f.status, revision: 2, grants: [] } });
    await waitFor(() => sig!.aborted);
    finish(notifRes(notifReq({ requestId: "r-revoke" })));
    await new Promise((r) => setTimeout(r, 10));
    expect(second.messages.filter((m) => m.type === H_DEC)).toHaveLength(1);
    second.sendNotif({ requestId: "unauth" });
    expect((await second.waitMsg(H_DEC, 2)).result?.error).toBe("notification_permission_required");
    const pOver = rej(f.reqA(), "disconnected");
    expect(await closeCode(second.ws, () =>
      second.send({ type: "env.android_result", requestId: "x", data: "x".repeat(1024 * 1024 + 4096) }),
    )).toBe(4002);
    await pOver;
    const third = await f.connect();
    await startNotif(third, "r-lease");
    const pLease = rej(f.reqA(), "lease changed");
    f.manager.setDeviceConnectionLease(PH, "lease-2");
    expect(sig!.aborted).toBe(true);
    await pLease;
    await rej(f.reqA(), "lease changed");
    expect(await closeCode(third.ws, () => third.send({ type: E_ST, status: { ...f.status, revision: 3 } }))).toBe(4009);
    const fourth = await f.connect("lease-2");
    const spy = vi.fn();
    f.manager.setAndroidNotificationClassifier(spy);
    expect([await closeCode(fourth.ws, () => fourth.sendNotif({ deviceId: "other" })), calls(spy)]).toEqual([4002, 0]);
    const fifth = await f.connect("lease-2");
    const pRemove = rej(f.reqA(), "removed");
    f.manager.removeDevice(PH);
    await pRemove;
    expect(f.desc()).toBeUndefined();
    fifth.ws.terminate();
  });
});
