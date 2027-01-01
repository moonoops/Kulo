import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { EnvManager } from "@kulo/env";
import {
  ANDROID_ACTIONS, ANDROID_CATALOG_VERSION, ANDROID_INITIAL_ACTION_TOOLS,
  ANDROID_INITIAL_READ_TOOLS, ANDROID_INITIAL_TOOLS as INIT, ANDROID_MAX_RESULT,
  ANDROID_PERMISSION_GROUPS, ANDROID_TOOL_CATALOG as CAT, androidOperationPolicy,
  isAndroidArgs as isA, isAndroidCancel as isCan, isAndroidControlResult as isCtrl,
  isAndroidEnvStatus as isSt, isAndroidRequest as isReq, isAndroidResult as isRes,
  type AndroidAction, type AndroidCancel, type AndroidEnvStatus, type AndroidRequest,
  type AndroidResult, type ConnectorEventBatch, type TicketRecord,
} from "@kulo/protocol";
import { KuloStateDoc, ticketsShareWriteScope, toTicketCardView } from "../packages/hub/src/state.js";
import { canReadTicketUpload } from "../packages/hub/src/ticket-review.js";
import { snapshotUploadScope } from "../packages/hub/src/upload-access.js";
import { startExternalAgentMcp } from "../packages/env/src/loopback-mcp-server.js";
import { createCapabilityKernel, type CapabilityCallContext } from "../packages/hub/src/capability-kernel.js";
import { McpOutputTurn } from "../packages/hub/src/external-agent-tools.js";
import { registerDataKey } from "../packages/hub/src/core/protected-sqlite.js";
import { isValidExternalToolRequestMessage } from "../packages/env/src/external-agent-validation.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  createHubFixture, lastUserText,
  sendAndWait, setExecutionTrustMode, textTurn, toolResults, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import {
  installMockExternalWorker, type MockExternalRunHelpers,
} from "./helpers/mock-external-worker.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { connectWsClient, listenServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, TINY_PNG, useTempDir, waitFor } from "./helpers/temp-env.js";

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
const js = JSON.stringify;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b);
const is = (a: unknown, b: unknown, msg?: string) => expect(a, msg).toBe(b);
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
const [SCR, PA, PB, PH, CAP] = ["android_screen", "phone-a", "phone-b", "phone", "capabilities"];

afterEach(() => vi.restoreAllMocks());

const mkStatus = (grants: AndroidEnvStatus["grants"] = ["observe", "screenshot", "control", "apps"]): AndroidEnvStatus => ({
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

const notifBatch = (envId: string, overrides: Partial<ConnectorEventBatch> = {}): ConnectorEventBatch => ({
  batchId: "batch-1",
  driverId: "android-notifications",
  streamId: `android-notifications:${envId}`,
  sourceEpoch: "epoch-1",
  cursorAfter: "1",
  events: [{
    nativeEventId: "notif-1",
    eventVersion: "1",
    appId: "com.tencent.mm",
    appLabel: "WeChat",
    title: "Alice",
    body: "Dinner at 7?",
    sender: "Alice",
    occurredAt: Date.now(),
    fidelity: "notification",
  }],
  ...overrides,
});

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
  const status = mkStatus(["observe", "screenshot", "control", "apps", "notifications", "files", "fileExport"]);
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
      await x.callHubTool(hub, "kulo_android", { action: CAP });
      await x.callHubTool(hub, "kulo_android", { action: "tap", args_json: js({ screen: "s1", id: 2 }) });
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

async function openEnvFx(grants: AndroidEnvStatus["grants"] = ["observe", "apps"]) {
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
    return { ...cli, serverSocket, waitMsg, sendCtrl, sendRes, replyCancel, replyReq };
  }
  const req = (patch: Partial<AndroidRequest> = {}): AndroidRequest => ({
    version: 1, hubId: "hub-1", deviceId: PH, ticketId: "T-1", conversationId: 9,
    runEpoch: 3, operationId: "op-1", action: CAP, args: {}, deadline: Date.now() + 10_000, ...patch,
  });
  const rec = (v: AndroidRequest, patch?: Partial<AndroidResult>) => okReceipt(v, { enabled: true }, patch);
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
    eq(f.native.mock.calls.map(([d, r]) => [d, r.action]), [[PA, CAP], [PA, "tap"]]);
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

  it("parks and resumes virtual screen phone resources until user stop", async () => {
    const f = await openAndroidHub();
    let [resumed, stopped] = [false, false];
    f.cancel.mockImplementation(async (_d, r) => ({
      version: 1, controlId: r.controlId, ticketId: r.ticketId, runEpoch: r.runEpoch,
      quiescent: stopped, ...(!stopped ? { epochQuiescent: true, resourcesRetained: true } : {}),
    }));
    f.setData({ state: "running", displayId: 42 });
    f.onWorker(async (x) => {
      const act = resumed ? "virtual_screen" : "open";
      const args = resumed ? { operation: "status" } : { packageName: "com.example.shop", display: "virtual" };
      await x.callHubTool(f.hub, "kulo_android", { action: act, args_json: js(args) });
      await x.callHubTool(f.hub, "kulo_task_report", { state: "blocked", summary: "waiting", question: "wait" });
      x.finish("completed");
    });
    const card = await f.dispatch("vs-1");
    const waitParked = () => waitFor(async () => {
      const s = await f.snap();
      const t = s?.tickets[card.id];
      return t?.status === "waiting" && t.cleanupPending === false && !s?.slots.holders.includes(card.id);
    }, 12_000);
    await waitParked();
    eq([f.actions(), f.cancel.mock.calls.every(([, r]) => r.reason === "task_epoch_parked")], [["open"], true]);
    resumed = true;
    await f.hub.steerTicket({ ticketId: card.id, commandId: "vs-2", text: "status" });
    await waitFor(() => calls(f.native) === 2, 12_000);
    await waitParked();
    eq([f.actions(), f.native.mock.calls[1]![1].runEpoch > f.native.mock.calls[0]![1].runEpoch], [["open", "virtual_screen"], true]);
    mo(await f.hub.stopTicket(card.id, "end"), { status: "stopped", cleanupPending: true });
    is(f.cancel.mock.calls.some(([, r]) => r.reason === "task_epoch_retired"), true);
    stopped = true;
    await waitFor(async () => (await f.snap())?.tickets[card.id]?.cleanupPending === false, 10_000);
    len(f.actions().filter((a) => a === "open"), 1);
  });

  it("binds text-only artifacts to the member, forbids children and isolates an independent read-only member", async () => {
    const f = await openAndroidHub(true);
    const scout = await saveFixtureMember(f.hub, "Scout");
    const att = f.upload("proof.json", "application/json", Buffer.from('{"proof":true}'));
    f.setData({ attachments: [att] });
    let resObj: Record<string, unknown> | undefined;
    f.onWorker(async (x) => {
      resObj = await x.callHubTool(f.hub, "kulo_android", {
        action: "files", args_json: js({ operation: "read", fileId: "f1" }),
      }) as Record<string, unknown>;
      await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    });
    const textTicket = await f.runT("text-art");
    eq([Array.isArray(resObj?.stagedAssets) ? resObj.stagedAssets.length : 0, f.scopes(att.id).includes(`ticket:${textTicket.id}`)], [0, true]);
    f.native.mockClear();
    let scoutTools: string[] = [];
    let tapError: unknown;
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
        await x.callHubTool(f.hub, "kulo_android", { action: "tap", args_json: js({ screen: "s1", id: 2 }) });
      } catch (e) {
        tapError = e;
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
    eq([calls(f.native), calls(f.fsCreate), readOnly.readOnly, readOnly.executionDomain, Boolean(tapError)], [0, 0, true, "android", true]);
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

  it("handles ephemeral observation vs stage_for_user artifact staging and shell shortcut", async () => {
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
    let stageError: Error | undefined;
    let accessAtFirstStage: Record<string, boolean | undefined> | undefined;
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
        for (const id of [1, 1]) {
          const result = await rpc(id, "tools/call", args);
          if (result.isError) {
            stageError = new Error(result.content[0]!.text);
            x.finish("failed", "Screenshot staging failed");
            return;
          }
          results.push(JSON.parse(result.content[0]!.text));
          if (results.length === 1) {
            const scope = await snapshotUploadScope(f.hub.harness, BG);
            const record = f.hub.uploads.getUpload(staged.id)!.record;
            const { taskId: ticketId, runEpoch } = x.run;
            const conversationId = scope.state.tickets[ticketId]!.workerConversationId;
            const callback = { ticketId, runEpoch, conversationId, androidDeviceId: PA };
            accessAtFirstStage = {
              producingCallback: canReadTicketUpload(scope, record, false, callback),
              ordinary: canReadTicketUpload(scope, record, false),
              personal: canReadTicketUpload(scope, record, true, callback),
              ticketOnly: canReadTicketUpload(scope, record, false, ticketId),
              wrongDevice: canReadTicketUpload(scope, record, false, { ...callback, androidDeviceId: PB }),
              ungrantedOwner: canReadTicketUpload(scope, { ...record, ownerId: PB }, false, { ...callback, androidDeviceId: PB }),
              otherEpoch: canReadTicketUpload(scope, record, false, { ...callback, runEpoch: runEpoch + 1 }),
              otherConversation: canReadTicketUpload(scope, record, false, { ...callback, conversationId: ephemT.workerConversationId }),
              otherTicket: canReadTicketUpload(scope, record, false, { ...callback, ticketId: ephemT.id }),
            };
          }
        }
        results.push((await rpc(1, "tools/call", { action: "screen", marks: false, image: true })).isError);
        await rpc(0, "initialize");
        results.push((await rpc(1, "tools/call", { action: "screen" })).isError);
        results.push((await rpc(2, "tools/call", { action: "shell", command: "getprop ro.product.model" })).isError);
      } finally { await mcp.close(); }
      await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "截图已暂存，已查询设备型号。" });
      x.finish("completed");
    });
    // The coordinator runs on the separate, isolated computer. Never create a file workspace on Android.
    f.envs.find(e => e.id === "local")!.capabilities.push("worker-isolation");
    vi.spyOn(f.hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue("local");
    f.fsCreate.mockImplementation((id, cwd) => {
      if (id !== "local") throw new Error("No filesystem on the phone");
      return new NodeExecutionEnv({ cwd });
    });
    f.fsRelease.mockImplementation(async id => {
      if (id !== "local") throw new Error("No filesystem on the phone");
      return { cleanupPending: false };
    });
    let started = false;
    f.scripted!.setHandlers({
      orchestrator: ctx => {
        if (started || !lastUserText(ctx).includes("请让 Coder")) return "已收到。";
        started = true;
        return toolTurn("kulo_dispatch", { command_id: "inline-1", inline_wait_ms: 10_000 });
      },
      worker: assignmentWorker(() => f.coder.id, "截取当前手机画面并查询设备型号", "已核对截图"),
    });
    await sendAndWait(f.hub, "请让 Coder 截取手机画面并查询设备型号。", {
      principalId: PA, requestId: "android-screen", source: { deviceId: PA, kind: "android", name: PA },
    });
    const doneT = await waitFor(async () => {
      if (stageError) throw stageError;
      return Object.values((await f.snap())!.tickets).find(t => t.commandId === "inline-1" && t.status === "ready" && !t.cleanupPending);
    }, {
      diagnose: async () => Object.values((await f.snap())!.tickets).map(t => [t.status, t.latestReport?.summary]),
    });
    mo(doneT, { role: "kulo", executionDomain: "computer", executionRoute: { kind: "own", requiredMemberIds: [f.coder.id] } });
    const child = Object.values((await f.snap())!.tickets).find(t => t.executionRoute?.kind === "assignment" && t.executionRoute.parentId === doneT.id);
    mo(child, { role: f.coder.id, executionDomain: "android", androidDeviceIds: [PA],
      executionRoute: { kind: "assignment", inspected: { runEpoch: 1 }, accepted: { runEpoch: 1 } } });
    mo(results[0], { stagedAssets: [{ id: staged.id, name: "shop.jpg", mimeType: "image/jpeg" }] });
    // Only the producing callback may continue to ordinary owner/scope checks. It never grants read access.
    expect(accessAtFirstStage).toStrictEqual({
      producingCallback: undefined, ordinary: false, personal: false, ticketOnly: false, wrongDevice: false,
      ungrantedOwner: false, otherEpoch: false, otherConversation: false, otherTicket: false,
    });
    eq(results, [results[0], results[0], true, undefined, undefined]);
    const requests = f.native.mock.calls.map(([, req]) => req);
    len(requests, 4);
    expect(f.native.mock.calls.every(([id, req]) => id === PA && req.ticketId === child!.id)).toBe(true);
    eq(requests[1], requests[0]);
    expect(requests[2]!.operationId).not.toBe(requests[0]!.operationId);
    mo(requests[3], { action: "shell", args: { command: "getprop ro.product.model" } });
    eq((await f.snap())?.workerArtifacts?.[doneT.id], [oc({ id: staged.id })]);
    const sent = f.native.mock.calls[0]![1].args;
    eq(["stage_for_user" in sent, sent], [false, { image: true, marks: false }]);
    await waitFor(async () => (await f.hub.rootConversation.agent(BG)).tools.some((t) => t.name === "kulo_publish_asset"), 10_000);
    eq((await f.hub.rootConversation.agent(BG)).tools.map((t) => t.name), expect.arrayContaining(["kulo_publish_asset", "kulo_inspect_asset"]));
  });

  it("ingests passive Android notifications into the Hub ledger and filters sensitive or unauthorized batches", async () => {
    const f = await openAndroidHub();
    const ack = await f.hub._ingestConnectorBatch(PA, notifBatch(PA));
    eq(ack.status, "accepted");
    eq(f.hub._rt.assistantActive, true);
    const events = await f.hub.assistantLedger.listUndigestedEvents({ limit: 10 });
    len(events, 1);
    mo(events[0], { driverId: "android-notifications", appId: "com.tencent.mm", title: "Alice" });

    // Sensitive OTP payload is silently dropped at ingestion
    const otpAck = await f.hub._ingestConnectorBatch(PA, notifBatch(PA, {
      batchId: "batch-otp",
      cursorAfter: "2",
      events: [{
        nativeEventId: "notif-otp",
        eventVersion: "2",
        appId: "com.android.mms",
        appLabel: "Messages",
        title: "Bank",
        body: "您的验证码是 123456，请勿泄露",
        occurredAt: Date.now(),
        fidelity: "notification",
      }],
    }));
    eq(otpAck.status, "accepted");
    len(await f.hub.assistantLedger.listUndigestedEvents({ limit: 10 }), 1);

    // Revoking notifications grant rejects further passive ingestion
    f.phones[0]!.android!.grants = ["observe", "control"];
    const deniedAck = await f.hub._ingestConnectorBatch(PA, notifBatch(PA, {
      batchId: "batch-denied",
      cursorAfter: "3",
      events: [{
        nativeEventId: "notif-2",
        eventVersion: "3",
        appId: "com.tencent.mm",
        appLabel: "WeChat",
        title: "Bob",
        body: "Ping",
        occurredAt: Date.now(),
        fidelity: "notification",
      }],
    }));
    eq(deniedAck.status, "rejected");
    len(await f.hub.assistantLedger.listUndigestedEvents({ limit: 10 }), 1);
  });
});

describe("kulo_android replay and scope", () => {
  function fixture() {
    const execute = vi.fn(async (_d: string, r: AndroidRequest) => okReceipt(r, { ok: true }));
    const resolveAssets = vi.fn(async () => ({ stagedAssets: [] }));
    const assertActive = vi.fn(async () => {});
    const kernel = createCapabilityKernel({ android: { hubId: () => "hub-a", execute, resolveAssets, assertActive } });
    const scope: CapabilityCallContext = {
      ticketId: "T-1", workerConversationId: 7, runEpoch: 2, envId: "local", runId: "r1", callId: "c1",
      androidDeviceIds: [PH], androidCalls: new Map(),
    };
    const call = (action: string, args = {}) => kernel.android(scope, { action, args_json: js(args) });
    return { scope, kernel, execute, resolveAssets, assertActive, call };
  }

  it("checks replay scope, arguments, original deadline, concurrency and independent operations", async () => {
    const f = fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await Promise.all([f.call(CAP), f.call(CAP)]);
    expect(f.execute).toHaveBeenCalledOnce();
    const first = f.execute.mock.calls[0]![1];
    mo(first, { hubId: "hub-a", deviceId: PH, ticketId: "T-1", conversationId: 7, runEpoch: 2, action: CAP });
    clock.mockReturnValue(now + 1000);
    await f.call(CAP);
    eq(f.execute.mock.calls[1]![1], first);
    await rejCode(f.call("screen", { image: true }), "android_intent_changed");
    f.scope.androidDeviceIds = [PH, PB];
    await rejCode(f.kernel.android(f.scope, { action: CAP, device_id: PB }), "android_intent_changed");
    f.scope.androidDeviceIds = [PH];
    clock.mockReturnValue(first.deadline);
    await rejCode(f.call(CAP), "android_intent_expired");
    for (const patch of [{ callId: "c2" }, { callId: "c1", runEpoch: 3 }, { runId: "r2" }, { callId: undefined }, { callId: undefined }]) {
      Object.assign(f.scope, patch);
      await f.call(CAP);
    }
    is(new Set(f.execute.mock.calls.map(([, req]) => req.operationId)).size, 6);
  });

  it("rechecks device grants, read-only rules, expiry and abort signals", async () => {
    const f = fixture();
    f.scope.androidDeviceIds = [PH, PB];
    await rej(f.call(CAP), "多设备");
    await rejCode(f.kernel.android(f.scope, { action: CAP, device_id: PA }), "android_grant_denied");
    f.scope.androidDeviceIds = [PH];
    f.scope.readOnly = true;
    await each([
      ["tap", { screen: "s1", id: 2 }, "只读"],
      ["tap", { screen: "s1", x: 100, y: 200 }, "只读"],
      ["shell", { command: "id" }, "只读"],
      ["open", { packageName: "io.k.f" }, "只读"],
      ["files", { operation: "export", grantId: "g1", name: "a.txt", text: "hi" }, "只读"],
      [CAP, { shell: "x" }, "参数无效"],
    ] as const, ([act, args, err]) => rej(f.call(act, args), err));
    f.scope.readOnly = false;
    f.assertActive.mockRejectedValueOnce(new Error("stale epoch"));
    await rej(f.call(CAP), "stale epoch");
    f.scope.signal = AbortSignal.abort();
    await rej(f.call(CAP));
    expect(f.execute).not.toHaveBeenCalled();
    await each([
      ["notifications", { limit: 10 }],
      ["open", { listApps: true }],
      ["files", { operation: "grants" }],
      ["files", { operation: "list", grantId: "g1" }],
      ["files", { operation: "read", fileId: "f1" }],
      ["virtual_screen", { operation: "status" }],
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
    await rejCode(bad.call(CAP), "android_receipt_mismatch");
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
    const msg = { requestId: "a".repeat(32), runId: "r1", taskId: "T-1", runEpoch: 1, cwd: "/", allowSubagents: false, name: "kulo_android", args: { action: CAP } };
    eq([undefined, "a".repeat(64), "a\ninvalid", "a".repeat(257), 42].map(callId => isValidExternalToolRequestMessage({ ...msg, callId })),
      [true, true, false, false, false]);
  });
});

describe("Android Env protocol and slimmed 12-action tool catalog", () => {
  it("exposes 12 core tools, 9 permission groups, and strict JSON schemas", () => {
    eq([ANDROID_ACTIONS.length, new Set(ANDROID_ACTIONS).size, ANDROID_CATALOG_VERSION, ANDROID_PERMISSION_GROUPS.length], [12, 12, 3, 9]);
    eq(CAT.map((t) => t.action), ANDROID_ACTIONS);
    eq(ANDROID_ACTIONS, [
      "capabilities", "screen", "tap", "type", "scroll", "key",
      "open", "handoff", "shell", "virtual_screen", "notifications", "files",
    ]);
    [
      "system_info", "apps", "wait_for", "tap_xy", "gesture", "intent", "collect",
      "notification_rules", "notification_channels", "notify", "audio_start", "audio_transcribe",
      "browser_open", "compute_run", "process_memory", "sensor", "bluetooth", "nfc", "wifi",
    ].forEach((dropped) => noc(ANDROID_ACTIONS, dropped));
    eq([ANDROID_INITIAL_READ_TOOLS, ANDROID_INITIAL_ACTION_TOOLS, INIT.length], [
      ["android_capabilities", SCR],
      ["android_tap", "android_type", "android_scroll", "android_key", "android_open", "android_handoff"], 8,
    ]);
    eq([...INIT].sort(), [...ANDROID_INITIAL_READ_TOOLS, ...ANDROID_INITIAL_ACTION_TOOLS].sort());
    const nonDef = CAT.filter((t) => !t.deferred);
    eq([nonDef.length, nonDef.map((t) => t.name)], [8, expect.arrayContaining([...INIT])]);
    const byA = (a: AndroidAction) => CAT.find((t) => t.action === a)!;
    ([
      ["tap", { mutating: true, screen: true, permissions: ["observe", "control"], deferred: false }],
      ["scroll", { mutating: true, screen: true, permissions: ["observe", "control"], deferred: false }],
      ["open", { mutating: true, screen: false, permissionSelector: "display", deferred: false }],
      ["shell", { mutating: true, screen: false, permissions: ["shell"], deferred: true }],
      ["virtual_screen", { mutating: true, screen: false, deferred: true }],
      ["notifications", { mutating: false, screen: false, permissions: ["notifications"], deferred: true }],
      ["files", { mutating: true, screen: false, deferred: true }],
    ] as const).forEach(([a, exp]) => mo(byA(a), exp));
    CAT.forEach((tool) => {
      is(tool.name, `android_${tool.action}`);
      expect(tool.description).not.toMatch(/Droy|DSH/);
      mo(tool.parameters, { type: "object", additionalProperties: false });
    });
    eq(byA("type").parameters.required, ["screen", "id", "text"]);
    eq(byA("shell").parameters.required, ["command"]);
    eq(byA("files").parameters.required, ["operation"]);
  });

  it("validates typed arguments, requests, receipts, status payloads, controls, and policies", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const scArg = (o: Record<string, unknown>) => ({ screen: "s1", ...o });
    const goodArgs: Array<[AndroidAction, unknown[]]> = [
      ["capabilities", [{}]],
      ["screen", [{}, { image: true, detail: false, marks: true, waitText: "Settings", timeoutMs: 3000 }]],
      ["type", [scArg({ id: 3, text: "hi", replace: true, submit: true })]],
      ["tap", [scArg({ id: 2, long: true }), scArg({ x: 120, y: 240, long: false })]],
      ["scroll", [
        scArg({ direction: "down", id: 5 }),
        scArg({
          pointers: [
            { points: [{ x: 100, y: 500 }, { x: 100, y: 200 }] },
            { points: [{ x: 400, y: 500 }, { x: 400, y: 800 }] },
          ],
        }),
      ]],
      ["key", [{ key: "back" }]],
      ["handoff", [{ kind: "captcha", reason: "r", targetPackage: "a.b" }]],
      ["open", [
        { listApps: true, query: "mail" },
        ...["auto", "main", "virtual"].map((display) => ({ packageName: "a.b", display })),
        { url: "https://ex.com" },
        { kind: "alarm", hour: 7, minute: 30, message: "m" },
        { kind: "settings", page: "wifi" },
      ]],
      ["shell", [{ command: "dumpsys battery" }, { command: "id", timeoutMs: 5000, useRoot: true }]],
      ["virtual_screen", [{ operation: "status" }, { operation: "present" }, { operation: "stop" }]],
      ["notifications", [{}, { limit: 20, packageName: "com.tencent.mm" }]],
      ["files", [
        { operation: "grants" },
        { operation: "list", grantId: "g1" },
        { operation: "read", fileId: "f1" },
        { operation: "export", grantId: "g1", name: "out.txt", text: "hello" },
      ]],
    ];
    const badArgs: Array<[AndroidAction, unknown[]]> = [
      ["screen", [{ image: "yes" }]],
      ["type", [{ id: 3, text: "no" }, scArg({ id: 3, text: 42 }), scArg({ id: 1, text: "x".repeat(128 * 1024) })]],
      ["tap", [scArg({}), scArg({ id: 0 }), scArg({ x: 120 }), scArg({ x: 12.5, y: 240 }), scArg({ id: 2, command: "sh" })]],
      ["scroll", [scArg({}), scArg({ direction: "diagonal" })]],
      ["key", [{ key: "power" }]],
      ["open", [{ kind: "alarm", hour: 25, minute: 0 }]],
      ["shell", [{}, { command: "" }, { command: "echo hi", timeoutMs: 99_999 }]],
      ["capabilities", [{ device_id: "x" }]],
      ["files", [{}, { operation: "delete" }]],
    ];
    goodArgs.forEach(([act, list]) => list.forEach((a) => is(isA(act, a), true, `${act}:${js(a)}`)));
    badArgs.forEach(([act, list]) => list.forEach((a) => is(isA(act, a), false, `${act}:${js(a)}`)));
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
      version: 1, catalogVersion: 3, enabled: false, paused: true, revision: 0, grants: ["observe", "apps"],
      capabilities: [{ action: "screen", available: false, reason: "accessibility_unavailable" }],
    };
    is(isSt(st), true);
    const active = { ticketId: "T-1", runEpoch: 3, operationId: "op-1", action: "screen", state: "running" };
    const vs = { ticketId: "T-1", kind: "virtual_display", id: "v1", state: "running" };
    ([
      [{ catalogVersion: 2 as unknown as 3 }, false], [{ enabled: true, active }, true],
      [{ capabilities: [...st.capabilities, ...st.capabilities] }, false],
      [{ capabilities: [{ action: "shell", available: true }] }, true],
      [{ capabilities: [{ action: "screen", available: "yes" }] }, false],
      [{ capabilities: [{ action: "screen", available: true, permissions: ["all"] }] }, false],
      [{ grants: ["observe", "observe"] }, false], [{ revision: -1 }, false], [{ resources: [vs] }, true],
      [{ resources: [{ ...vs, ticketId: "../t" }] }, false], [{ resources: [{ ...vs, filePath: "/p" }] }, false],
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
      ["open", { listApps: true }, ["apps"], false],
      ["open", { packageName: "io.k.f" }, ["apps"], true],
      ["open", { packageName: "io.k.f", display: "virtual" }, ["apps", "observe", "control"], true],
      ["open", { kind: "settings", page: "wifi" }, ["apps", "observe", "control"], true],
      ["shell", { command: "id" }, ["shell"], true],
      ["shell", { command: "id", useRoot: true }, ["shell", "root"], true],
      ["virtual_screen", op("status"), ["observe"], false, { localStatus: true }],
      ["virtual_screen", op("stop"), ["observe"], undefined, { cleanup: true }],
      ["notifications", {}, ["notifications"], false],
      ["files", op("grants"), ["files"], false],
      ["files", op("list", { grantId: "g1" }), ["files"], false],
      ["files", op("read", { fileId: "f1" }), ["files"], false],
      ["files", op("export", { grantId: "g1", name: "a", text: "b" }), ["files", "fileExport"], true],
    ];
    pols.forEach(([act, args, permissions, mutating, extra]) =>
      expect(androidOperationPolicy(act, args), act).toMatchObject({
        ...(permissions ? { permissions } : {}),
        ...(mutating !== undefined ? { mutating } : {}), ...extra,
      }));
  });
});

describe("native Android Env WebSocket transport", () => {
  it("enforces catalog, budget, bad receipts, cancel quiescence, park, abort, and expiry", async () => {
    const f = await openEnvFx();
    f.status.resources = [{ ticketId: "T-1", kind: "virtual_display", id: "v1", state: "running" }];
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

  it("fences replacement sockets, leases, oversized frames, removal, and passive android-notifications batches", async () => {
    const f = await openEnvFx(["observe", "notifications"]);
    const [H_REQ, E_ST] = ["hub.android_request", "env.android_status"];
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

    // Passive Android notification batch relay over env.connector_events
    const received: ConnectorEventBatch[] = [];
    f.manager.setConnectorHandlers({
      onEvents: async (_envId, batch) => {
        received.push(batch);
        return { batchId: batch.batchId, driverId: batch.driverId, streamId: batch.streamId, sourceEpoch: batch.sourceEpoch, cursorAfter: batch.cursorAfter, status: "accepted" };
      },
    });
    second.send({ type: "env.connector_events", batch: notifBatch(PH) });
    const ack1 = await second.waitMsg("hub.connector_ack", 1);
    eq([ack1.ack.status, received.length], ["accepted", 1]);

    // Wrong driverId is rejected without hitting onEvents
    second.send({ type: "env.connector_events", batch: notifBatch(PH, { batchId: "bad-drv", driverId: "macos-notifications", streamId: `macos-notifications:${PH}` }) });
    const ackBad = await second.waitMsg("hub.connector_ack", 2);
    eq([ackBad.ack.status, received.length], ["rejected", 1]);

    // Revoking notifications grant blocks further batches
    second.send({ type: E_ST, status: { ...f.status, revision: 2, grants: ["observe"] } });
    await waitFor(() => f.desc()?.android?.revision === 2);
    second.send({ type: "env.connector_events", batch: notifBatch(PH, { batchId: "revoked" }) });
    const ackRevoked = await second.waitMsg("hub.connector_ack", 3);
    eq([ackRevoked.ack.status, received.length], ["rejected", 1]);

    const pOver = rej(f.reqA(), "disconnected");
    is(await closeCode(second.ws, () =>
      second.send({ type: "env.android_result", requestId: "x", data: "x".repeat(1024 * 1024 + 4096) }),
    ), 4002);
    await pOver;
    const third = await f.connect();
    const pLease = rej(f.reqA(), "lease changed");
    f.manager.setDeviceConnectionLease(PH, "lease-2");
    await pLease;
    await rej(f.reqA(), "lease changed");
    is(await closeCode(third.ws, () => third.send({ type: E_ST, status: { ...f.status, revision: 3 } })), 4009);
    const fourth = await f.connect("lease-2");
    const pRemove = rej(f.reqA(), "removed");
    f.manager.removeDevice(PH);
    await pRemove;
    is(f.desc(), undefined);
    fourth.ws.terminate();
  });
});
