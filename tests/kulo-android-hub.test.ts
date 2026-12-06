import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Message, Models, TranscriptContext } from "@earendil-works/pi-ai";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";
import {
  ANDROID_INITIAL_TOOLS,
  ANDROID_TOOL_CATALOG,
  isAndroidNotificationClassification,
  isAndroidNotificationClassificationResult,
  isAndroidNotificationDecision,
  isProtectedAndroidNotification,
  type AndroidEnvStatus,
  type AndroidNotificationClassification,
  type AndroidNotificationClassificationResult,
  type AndroidResult,
  type EnvNodeDescriptor,
  type TicketRecord,
} from "@kulo/protocol";
import {
  androidNotificationDecisionId,
  KuloAndroidNotifications,
  parseAndroidNotificationDecision,
} from "../packages/hub/src/android-notifications.js";
import { KuloStateDoc, ticketsShareWriteScope, toTicketCardView } from "../packages/hub/src/state.js";
import {
  androidOperationId,
  createAndroidTools,
  foldAndroidScreenMessages,
  type AndroidToolScope,
} from "../packages/hub/src/tools-android.js";
import {
  allToolResults,
  collectContextTools,
  createHubFixture,
  reportTurn,
  textTurn,
  toolResults,
  toolTurn,
} from "./helpers/hub-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAEggJ/59habAAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

afterEach(() => {
  vi.restoreAllMocks();
});

const okReceipt = (
  req: { operationId: string; action: string; ticketId: string; runEpoch: number },
  data?: unknown,
): AndroidResult => ({
  version: 1,
  operationId: req.operationId,
  action: req.action as AndroidResult["action"],
  ticketId: req.ticketId,
  runEpoch: req.runEpoch,
  status: "completed",
  ...(data === undefined ? {} : { data }),
});

async function openAndroidHub(options: { textOnly?: boolean } = {}) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) =>
    path.basename(String(file)) === ".env" ? false : exists(file),
  );
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "",
    OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "",
  });
  const initial: string[][] = [];
  const f = await createHubFixture({
    prefix: "kulo-android-hub-",
    enableLocalEnv: false,
    scripted: {
      provider: "openai",
      models: [{ id: "android-model", input: options.textOnly ? ["text"] : ["text", "image"] }],
      respond(ctx: TranscriptContext) {
        const tools = [...collectContextTools(ctx)];
        if (!tools.includes("kulo_report")) return textTurn("已收到。");
        const res = allToolResults(ctx);
        if (!res.length) initial.push(tools);
        if (allToolResults(ctx, "android_collect").length) return reportTurn("手机任务已经过新观察验证。");
        if (tools.includes("android_collect")) return toolTurn("android_collect", { screen: "s1" });
        if (allToolResults(ctx, "android_system_info").length) {
          return toolTurn("tool_search", { query: "android_collect", limit: 1 });
        }
        return toolTurn("android_system_info", { sections: ["battery"] });
      },
    },
    config: { model: { defaultProvider: "openai", defaultModel: "android-model", thinkingLevel: "off", apiKey: "" } },
  });
  f.hub.setAndroidHubIdentity("test-android-hub");
  const status: AndroidEnvStatus = {
    version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1,
    grants: ["device", "observe", "control", "apps"],
    capabilities: ANDROID_TOOL_CATALOG.map((t) => ({ action: t.action, available: true })),
  };
  const phones: EnvNodeDescriptor[] = ["phone-a", "phone-b"].map((id) => ({
    id, name: id, kind: "reverse-ws", online: true, platform: "android", arch: "arm64", rootDir: "",
    executionKind: "native-device", capabilities: ["android-device", "android-native-v1"],
    android: structuredClone(status), connectedAt: Date.now(), lastSeenAt: Date.now(),
  }));
  vi.spyOn(f.hub.envManager, "getEnvDescriptor").mockImplementation((id) => phones.find((p) => p.id === id));
  vi.spyOn(f.hub.envManager, "listEnvs").mockImplementation(() => structuredClone(phones));
  const filesystem = vi.spyOn(f.hub.envManager, "createWorkerExecutionEnv").mockImplementation(() => {
    throw new Error("Android must not acquire a computer filesystem");
  });
  const releaseFilesystem = vi.spyOn(f.hub.envManager, "releaseWorkerExecutionEnv").mockImplementation(async () => {
    throw new Error("Android must not release a computer filesystem");
  });
  const native = vi.spyOn(f.hub.envManager, "requestAndroid").mockImplementation(async (_id, req) =>
    okReceipt(req, { verified: true }),
  );
  let quiescent = true;
  const cancel = vi.spyOn(f.hub.envManager, "cancelAndroid").mockImplementation(async (_id, req) => ({
    version: 1, controlId: req.controlId, ticketId: req.ticketId, runEpoch: req.runEpoch, quiescent,
  }));
  const complete = async (id: string, clean = true) => {
    await vi.waitFor(async () => {
      const s = await f.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      expect(s?.tickets[id]?.status).toBe("ready");
      if (clean) expect(s?.tickets[id]?.cleanupPending).not.toBe(true);
    }, { timeout: 15_000, interval: 20 });
    return (await f.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))!.tickets[id]!;
  };
  const dispatch = (id: string, extra = {}) => f.hub.dispatchTicket({
    commandId: id, title: "检查手机", goal: "读取电量并打开测试应用", scope: "仅测试手机",
    role: "coder", envId: "phone-a", executionDomain: "android", ...extra,
  });
  const mockNativeData = (data: unknown) => native.mockImplementation(async (_id, req) => okReceipt(req, data));
  const quiet = (v: boolean) => { quiescent = v; };
  const onWorker = (fn: (ctx: TranscriptContext, tools: Set<string>) => ReturnType<typeof textTurn>) =>
    f.scripted!.setHandlers({
      respond(ctx) {
        const tools = collectContextTools(ctx);
        return tools.has("kulo_report") ? fn(ctx, tools) : textTurn("已收到。");
      },
    });
  return {
    ...f, phones, native, cancel, filesystem, releaseFilesystem, initial,
    complete, dispatch, mockNativeData, quiet, onWorker,
  };
}

function makeToolFixture(textOnly = false) {
  let now = Date.now();
  const scope: AndroidToolScope = {
    ticketId: "T-1", conversationId: 7, runEpoch: 2, deviceIds: ["phone"],
    readOnly: false, assertActive: vi.fn(async () => {}),
  };
  const memo = new Map<string, unknown>();
  const execute = vi.fn(async (_id, req): Promise<AndroidResult> => okReceipt(req, { ok: true }));
  const assets = vi.fn(async () => [{ type: "image" as const, mimeType: "image/jpeg", data: "test-image" }]);
  const tools = createAndroidTools({ hubId: () => "hub-a", scope: async () => scope, execute, resolveAssets: assets });
  const api = {
    taskId: 20, callId: "call-one", conversationId: 7, now: () => now,
    memo: async (k: string, cand: unknown) => {
      if (!memo.has(k)) memo.set(k, structuredClone(cand));
      return structuredClone(memo.get(k));
    },
    agent: async () => ({ model: { provider: "test", modelId: "vision" }, deferred: tools.filter((t) => t.deferred) }),
    models: { getModel: () => ({ input: textOnly ? ["text"] : ["text", "image"] }) },
  } as unknown as ToolExecutionApi;
  const tool = (action: string) => tools.find((t) => t.name === `android_${action}`)!;
  const exec = (action: string, args: Record<string, unknown> = {}, ctx = BACKGROUND_CONTEXT) =>
    tool(action).execute(args, api, ctx);
  const advance = (ms: number) => { now += ms; };
  return { scope, memo, execute, assets, tools, api, tool, exec, advance };
}

function makeWav() {
  const b = Buffer.alloc(46);
  b.write("RIFF");
  b.writeUInt32LE(38, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16_000, 24);
  b.writeUInt32LE(32_000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(2, 40);
  return b;
}

const notifReq = (patch: Partial<AndroidNotificationClassification> = {}): AndroidNotificationClassification => ({
  version: 1, requestId: "request-one", bindingId: "binding-one", hubId: "hub-one", deviceId: "phone",
  ruleRevision: 3, notificationId: "a".repeat(64), notificationVersion: "b".repeat(64),
  ruleText: "保留有用通知，清除明确的广告", defaultRule: true,
  notification: {
    packageName: "example.messages", appName: "Messages", title: "Delivery", text: "Your parcel arrived",
    subtext: "", postedAtMs: 1_700_000_000_000, channelId: "deliveries", category: "msg",
    ongoing: false, clearable: true, groupSummary: false,
  },
  ...patch,
});

function makeClassifier(output = '{"action":"retain"}', bg?: ReturnType<typeof vi.fn>) {
  const dir = useTempDir("kulo-notifications-");
  const complete = vi.fn().mockImplementation(async () => ({ stopReason: "stop", content: [{ type: "text", text: output }] }));
  const getModel = vi.fn().mockReturnValue({ maxTokens: 4000 });
  const selected = { model: { provider: "provider-one", modelId: "model-one" } };
  const host = {
    stateDir: dir, models: { getModel, completeSimple: complete } as unknown as Models,
    agent: () => selected, hubId: () => "hub-one",
    redact: (text: string) => text.replaceAll("private-token", "[redacted]"),
    ...(bg ? { completeBackgroundJson: bg } : {}),
  };
  const service = new KuloAndroidNotifications(host);
  registerCleanup(() => service.close());
  const run = (patch?: Partial<AndroidNotificationClassification>, ac = new AbortController()) =>
    service.classify(notifReq(patch), ac.signal);
  return { service, complete, getModel, selected, dir, host, run };
}

describe("Hub-hosted Android Workers", () => {
  it("discovers deferred tools, persists across reload, and never allocates a computer filesystem", async () => {
    const f = await openAndroidHub();
    const card = await f.dispatch("android-first");
    const ticket = await f.complete(card.id);
    expect(card).toMatchObject({ executionDomain: "android", androidDeviceIds: ["phone-a"], workspaceDir: "" });
    expect(ticket.scratchDir).toBeUndefined();
    expect(f.filesystem).not.toHaveBeenCalled();
    expect(f.releaseFilesystem).not.toHaveBeenCalled();
    expect(f.initial[0]).toEqual(expect.arrayContaining([...ANDROID_INITIAL_TOOLS, "tool_search", "kulo_report"]));
    for (const bad of ["android_collect", "bash", "read", "write", "edit", "kulo_browser", "kulo_desktop", "kulo_publish_asset"]) {
      expect(f.initial[0]).not.toContain(bad);
    }
    expect(f.native.mock.calls.map(([dev, r]) => [dev, r.action])).toEqual([["phone-a", "system_info"], ["phone-a", "collect"]]);
    expect(f.cancel.mock.calls[0]?.[0]).toBe("phone-a");

    const conv = await f.hub.harness.conversation(ticket.workerConversationId as ConversationId, BACKGROUND_CONTEXT);
    expect((await conv!.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name)).toContain("android_collect");
    const s = f.hub.getSettingsView();
    await f.hub.updateSettingsBlock("presentation", s.blocks.presentation.revision, {
      ...s.blocks.presentation.value, workbenchName: "Android verification",
    });
    expect((await conv!.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name)).toContain("android_collect");
    await f.hub.retryTicket(ticket.id);
    await f.complete(ticket.id);
    expect((await conv!.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name)).toContain("android_collect");

    await f.complete((await f.dispatch("android-second")).id);
    expect(f.initial[1]).not.toContain("android_collect");
    await f.hub.close();
    const restored = await openTestHub({ models: f.models, config: f.hub.config });
    registerCleanup(() => restored.close());
    restored.setAndroidHubIdentity("test-android-hub");
    const branch = await restored.harness.conversation(ticket.workerConversationId as ConversationId, BACKGROUND_CONTEXT);
    expect((await branch!.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name)).toContain("android_collect");
  });

  it("enforces immutable message target intent, write-scope serialization, and quiescence on stop", async () => {
    const f = await openAndroidHub();
    const send = (text: string, opts: { requestId: string; targetDeviceId?: string }) =>
      f.hub.sendUserMessage(text, opts).then((r) => r.wait(BACKGROUND_CONTEXT));
    await send("检查手机", { requestId: "target-message", targetDeviceId: "phone-a" });
    await expect(send("检查手机", { requestId: "target-message", targetDeviceId: "phone-b" }))
      .rejects.toMatchObject({ code: "request_intent_conflict" });
    await expect(f.dispatch("wrong-phone", { envId: "phone-b" })).rejects.toMatchObject({ code: "target_device_conflict" });
    await expect(f.dispatch("expanded-phones", { androidDeviceIds: ["phone-a", "phone-b"] }))
      .rejects.toMatchObject({ code: "target_device_conflict" });
    await send("改看另一台", { requestId: "target-next", targetDeviceId: "phone-b" });
    await expect(send("旧消息重试", { requestId: "target-message" })).rejects.toMatchObject({ code: "request_intent_conflict" });
    await send("检查手机", { requestId: "target-message", targetDeviceId: "phone-a" });
    const state = await f.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    expect(state?.topics?.root?.targetDeviceId).toBe("phone-b");
    expect(Object.values(state?.tickets ?? {})).toHaveLength(0);

    f.quiet(false);
    const ticket = await f.complete((await f.dispatch("android-uncertain-stop", { envId: "phone-b" })).id, false);
    expect(await f.hub.stopTicket(ticket.id, "本机接管")).toMatchObject({ status: "stopped", cleanupPending: true });
    expect(f.releaseFilesystem).not.toHaveBeenCalled();
    f.quiet(true);
    await vi.waitFor(async () => {
      const snap = await f.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      expect(snap?.tickets[ticket.id]?.cleanupPending).toBe(false);
    }, { timeout: 10_000 });

    const base = {
      id: "T-a", commandId: "a", title: "a", goal: "a", scope: "phone", role: "coder", status: "queued",
      envId: "phone-a", executionDomain: "android", androidDeviceIds: ["phone-a"], workspaceDir: "",
      workerConversationId: 2, runEpoch: 1, createdAt: 1, updatedAt: 1,
    } as TicketRecord;
    expect(ticketsShareWriteScope(base, { ...base, id: "T-b", envId: "phone-b", androidDeviceIds: ["phone-b"] })).toBe(false);
    expect(ticketsShareWriteScope(base, { ...base, id: "T-c", executionDomain: "computer", envId: "desktop", workspaceDir: "/test" })).toBe(true);
    expect(toTicketCardView(base, {})).toMatchObject({ executionDomain: "android", androidDeviceIds: ["phone-a"] });
  });

  it("parks and resumes a continuous phone resource without recreating it until user stop", async () => {
    const f = await openAndroidHub();
    let resumed = false;
    let stopped = false;
    f.cancel.mockImplementation(async (_dev, req) => ({
      version: 1, controlId: req.controlId, ticketId: req.ticketId, runEpoch: req.runEpoch,
      quiescent: stopped, ...(!stopped ? { epochQuiescent: true, resourcesRetained: true } : {}),
    }));
    f.mockNativeData({ captureId: "capture-one", state: "recording" });
    f.onWorker((ctx, tools) => {
      const action = resumed ? "audio_status" : "audio_start";
      if (toolResults(ctx, `android_${action}`).length) {
        return toolTurn("kulo_wait", { reason: "user", detail: "录音继续，等待下一条用户指令。" });
      }
      return tools.has(`android_${action}`)
        ? toolTurn(`android_${action}`, resumed ? { captureId: "capture-one" } : { source: "microphone" })
        : toolTurn("tool_search", { query: `android_${action}`, limit: 1 });
    });
    const card = await f.dispatch("continuous-recording");
    await vi.waitFor(async () => {
      const s = await f.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      expect(s?.tickets[card.id]).toMatchObject({ status: "waiting", cleanupPending: false });
      expect(s?.slots.holders).not.toContain(card.id);
    }, { timeout: 12_000 });
    expect(f.native.mock.calls.map(([, r]) => r.action)).toEqual(["audio_start"]);
    expect(f.cancel.mock.calls.every(([, r]) => r.reason === "task_epoch_parked")).toBe(true);

    resumed = true;
    await f.hub.steerTicket({ ticketId: card.id, commandId: "continuous-status", text: "查询录音状态。" });
    await vi.waitFor(async () => {
      expect(f.native.mock.calls.map(([, r]) => r.action)).toEqual(["audio_start", "audio_status"]);
      const s = await f.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      expect(s?.tickets[card.id]).toMatchObject({ status: "waiting", cleanupPending: false });
    }, { timeout: 12_000 });
    expect(f.native.mock.calls[1]![1].runEpoch).toBeGreaterThan(f.native.mock.calls[0]![1].runEpoch);
    expect(await f.hub.stopTicket(card.id, "用户结束录音")).toMatchObject({ status: "stopped", cleanupPending: true });
    expect(f.cancel.mock.calls.some(([, r]) => r.reason === "task_epoch_retired")).toBe(true);
    stopped = true;
    await vi.waitFor(async () => {
      const s = await f.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      expect(s?.tickets[card.id]?.cleanupPending).toBe(false);
    }, { timeout: 10_000 });
    expect(f.native.mock.calls.filter(([, r]) => r.action === "audio_start")).toHaveLength(1);
  });

  it.each(["authorized", "unbound", "external-url"])("validates audio input scope (%s)", async (mode) => {
    const f = await openAndroidHub();
    const bytes = makeWav();
    const att = f.hub.uploads.saveUpload({ name: "proof.wav", mimeType: "audio/wav", bytes, ownerId: "phone-a" });
    const before = await f.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    if (mode !== "unbound") {
      f.hub.uploads.bindAttachments([att.id], `conversation:${before!.topics!.root!.conversationId}`, "phone-a");
    }
    f.onWorker((ctx, tools) => {
      if (toolResults(ctx, "android_audio_transcribe").length) return reportTurn("已核对音频引用边界。");
      if (tools.has("android_audio_transcribe")) {
        return toolTurn("android_audio_transcribe", {
          audioRef: {
            resourceId: att.id,
            uri: mode === "external-url" ? "https://example.invalid/private.wav" : att.url,
            name: "spoofed.wav",
            bytes: 1,
            sha256: "0".repeat(64),
          },
        });
      }
      return toolTurn("tool_search", { query: "android_audio_transcribe", limit: 1 });
    });
    await f.complete((await f.dispatch(`audio-input-${mode}`)).id);
    if (mode === "authorized") {
      expect(f.native).toHaveBeenCalledOnce();
      expect(f.native.mock.calls[0]![1].args.audioRef).toEqual({
        id: att.id, resourceId: att.id, uri: att.url, url: att.url, name: "proof.wav", mimeType: "audio/wav",
        bytes: bytes.length, size: bytes.length, kind: "audio", sha256: f.hub.uploads.getUpload(att.id)!.record.sha256,
      });
    } else {
      expect(f.native).not.toHaveBeenCalled();
    }
  });

  it("binds non-image artifacts on text-only models and enforces isolated read-only child discovery", async () => {
    const f = await openAndroidHub({ textOnly: true });
    const att = f.hub.uploads.saveUpload({
      name: "proof.json", mimeType: "application/json", ownerId: "phone-a", bytes: Buffer.from('{"proof":true}'),
    });
    f.mockNativeData({ attachments: [att] });
    let images = 0;
    f.onWorker((ctx, tools) => {
      const res = toolResults(ctx, "android_compute_artifact")[0];
      if (res) {
        images = res.content.filter((p) => p.type === "image").length;
        return reportTurn("计算产物已绑定。");
      }
      return tools.has("android_compute_artifact")
        ? toolTurn("android_compute_artifact", { jobId: "job-one", name: "proof.json" })
        : toolTurn("tool_search", { query: "android_compute_artifact", limit: 1 });
    });
    const textTicket = await f.complete((await f.dispatch("native-artifact-text-model")).id);
    expect(images).toBe(0);
    expect(f.hub.uploads.getUpload(att.id)!.record.referenceScopes).toContain(`ticket:${textTicket.id}`);

    f.native.mockClear();
    const childInitial: string[][] = [];
    f.scripted!.setHandlers({
      respond(ctx) {
        const tools = [...collectContextTools(ctx)];
        if (tools.includes("kulo_report")) {
          return toolResults(ctx, "kulo_subagent").length
            ? reportTurn("已验证只读子任务边界。")
            : toolTurn("kulo_subagent", { tasks: [{ name: "phone-observer", role: "scout", goal: "只读检查", scope: "仅当前手机" }] });
        }
        if (!tools.includes("android_system_info")) return textTurn("已收到。");
        if (!toolResults(ctx).length) childInitial.push(tools);
        if (toolResults(ctx, "android_collect").length) return textTurn("只读边界已拒绝。");
        return tools.includes("android_collect")
          ? toolTurn("android_collect", { screen: "s1" })
          : toolTurn("tool_search", { query: "android_collect", limit: 1 });
      },
    });
    const ticket = await f.complete((await f.dispatch("android-child")).id);
    expect(childInitial[0]).toEqual(expect.arrayContaining([
      "android_capabilities", "android_system_info", "android_screen", "android_apps", "android_wait_for", "tool_search",
    ]));
    for (const bad of ["android_open", "android_tap", "android_collect", "kulo_report", "kulo_subagent", "bash", "read", "write"]) {
      expect(childInitial[0]).not.toContain(bad);
    }
    expect(f.native).not.toHaveBeenCalled();
    expect(f.filesystem).not.toHaveBeenCalled();
    const state = await f.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    const child = Object.values(state?.subagents ?? {}).find((s) => s.ticketId === ticket.id)!;
    expect(child.readOnly).toBe(true);
    const parent = await f.hub.harness.conversation(ticket.workerConversationId as ConversationId, BACKGROUND_CONTEXT);
    expect((await parent!.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name)).not.toContain("android_collect");
    const childConv = await f.hub.harness.conversation(child.conversationId as ConversationId, BACKGROUND_CONTEXT);
    const childMsg = (await childConv!.context(BACKGROUND_CONTEXT)).messages
      .find((m) => m.role === "toolResult" && m.toolName === "android_collect");
    expect(childMsg).toMatchObject({ isError: true });
  });

  it.each(["phone-a", "phone-b"])("accepts screenshot assets only from responding phone (%s)", async (ownerId) => {
    const f = await openAndroidHub();
    const att = f.hub.uploads.saveUpload({ name: "phone.png", mimeType: "image/png", ownerId, bytes: TINY_PNG });
    let receivedImage = false;
    let allowReview = false;
    let mainReviewed = false;
    f.mockNativeData({ attachment: att });
    f.scripted!.setHandlers({
      respond(ctx) {
        if (!collectContextTools(ctx).has("kulo_report")) {
          if (!allowReview || ownerId !== "phone-a") return textTurn("待主 Agent 审核。");
          const latest = toolResults(ctx).at(-1);
          if (latest?.toolName === "kulo_inspect_asset") {
            const rawB64 = f.hub.uploads.readUploadBytes(f.hub.uploads.getUpload(att.id)!).toString("base64");
            mainReviewed = latest.content.some((p) => p.type === "image" && p.mimeType === "image/png" && p.data === rawB64);
            return toolTurn("kulo_publish_asset", { asset_id: att.id });
          }
          if (latest?.toolName === "kulo_publish_asset") return textTurn("已审核并发送截图。");
          return toolTurn("kulo_inspect_asset", { asset_id: att.id });
        }
        const res = toolResults(ctx, "android_screen")[0];
        if (res) {
          receivedImage = res.content.some((p) => p.type === "image");
          return reportTurn("截图归属已核对。", ownerId === "phone-a" ? { files: [{ asset_id: att.id }] } : {});
        }
        return toolTurn("android_screen", { device_id: "phone-a", image: true });
      },
    });
    const ticket = await f.complete((await f.dispatch(`android-asset-${ownerId}`, { androidDeviceIds: ["phone-a", "phone-b"] })).id);
    expect(receivedImage).toBe(ownerId === "phone-a");
    const stored = f.hub.uploads.getUpload(att.id)!;
    expect(stored.record.referenceScopes.includes(`conversation:${ticket.workerConversationId}`)).toBe(ownerId === "phone-a");
    expect(f.native.mock.calls[0]?.[0]).toBe("phone-a");
    const rootImages = async () =>
      (await f.hub.getTopicView("root")).messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "image");
    expect(await rootImages()).toHaveLength(0);
    if (ownerId === "phone-a") {
      expect(stored.record.referenceScopes).not.toContain(`conversation:${Number(f.hub.rootConversation.id)}`);
      expect(ticket.latestReport?.attachments).toEqual([expect.objectContaining({ id: att.id })]);
      allowReview = true;
      await (await f.hub.sendUserMessage("审核截图后发给我。", { requestId: "approve-screenshot" })).wait(BACKGROUND_CONTEXT);
      expect(mainReviewed).toBe(true);
    }
    const delivered = await rootImages();
    expect(delivered).toHaveLength(ownerId === "phone-a" ? 1 : 0);
    if (ownerId === "phone-a") expect(delivered[0]).toMatchObject({ assetId: att.id, asset: { kind: "image", mimeType: "image/png" } });
    expect(f.filesystem).not.toHaveBeenCalled();
  });

  it("handles ephemeral observation screenshots vs stage_for_user inline delivery", async () => {
    const f = await openAndroidHub();
    const ephem = f.hub.uploads.saveUpload({ name: "ephemeral.jpg", mimeType: "image/jpeg", ownerId: "phone-a", bytes: TINY_JPG });
    let modelSawImage = false;
    f.mockNativeData({ screen: "s1", text: "[1] 确认", attachment: ephem, ephemeralObservation: true });
    f.onWorker((ctx) => {
      const res = toolResults(ctx, "android_screen")[0];
      if (res) {
        modelSawImage = res.content.some((p) => p.type === "image" && p.mimeType === "image/jpeg");
        return reportTurn("已观察完成。");
      }
      return toolTurn("android_screen", { image: true });
    });
    const ephemTicket = await f.complete((await f.dispatch("ephemeral-screen-obs")).id);
    expect(modelSawImage).toBe(true);
    expect(ephemTicket.latestReport?.attachments ?? []).toHaveLength(0);

    const staged = f.hub.uploads.saveUpload({ name: "taobao.jpg", mimeType: "image/jpeg", ownerId: "phone-a", bytes: TINY_JPG });
    f.native.mockClear();
    f.mockNativeData({ screen: "s2", packageName: "com.taobao.taobao", text: "淘宝首页", attachment: staged, ephemeralObservation: true });
    f.onWorker((ctx) =>
      toolResults(ctx, "android_screen").length
        ? reportTurn("已完成高清截屏。", { files: [{ asset_id: staged.id }] })
        : toolTurn("android_screen", { image: true, marks: false, stage_for_user: true }),
    );
    const outcome = await f.hub.dispatchTicketForModel({
      commandId: "inline-android-screenshot", title: "截屏", goal: "截屏", scope: "仅操作 phone-a",
      role: "coder", envId: "phone-a", executionDomain: "android", originToolTaskId: 1, inlineWaitMs: 10_000,
    });
    expect(outcome.inlineDelivery).toMatchObject({
      state: "ready",
      stagedAssets: [{ id: staged.id, name: "taobao.jpg", mimeType: "image/jpeg" }],
    });
    const sentArgs = f.native.mock.calls[0]![1].args;
    expect("stage_for_user" in sentArgs).toBe(false);
    expect(sentArgs).toEqual({ image: true, marks: false });
    const rootTools = (await f.hub.rootConversation.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
    expect(rootTools).toEqual(expect.arrayContaining(["kulo_publish_asset", "kulo_inspect_asset"]));
  });
});

describe("native Android model tools (v3) & notification classifier", () => {
  it("exposes Catalog v3 schemas, deferred discovery, memoized deadlines, and boundary guards", async () => {
    const f = makeToolFixture();
    expect(f.tools).toHaveLength(66);
    expect(f.tools.filter((t) => !t.deferred).map((t) => t.name)).toEqual(ANDROID_INITIAL_TOOLS);
    for (const def of ANDROID_TOOL_CATALOG) {
      const t = f.tools.find((item) => item.name === def.name)!;
      expect(t.parameters).toMatchObject({ additionalProperties: false, properties: def.parameters.properties });
      expect(t.replay).toBe(def.mutating ? "unsafe" : "safe");
    }
    const search = createToolSearchTool();
    for (const action of [
      "tap_xy", "collect", "handoff", "gesture", "sensor", "bluetooth", "nfc", "audio_transcribe",
      "browser_open", "compute_run", "virtual_screen", "notification_rules", "notification_channels", "notify",
    ]) {
      expect(f.tool(action).deferred).toBe(true);
      const found = await search.execute({ query: `android_${action}`, limit: 1 }, f.api, BACKGROUND_CONTEXT);
      expect(found.control?.addTools).toEqual([`android_${action}`]);
    }
    expect(f.execute).not.toHaveBeenCalled();

    await f.exec("system_info");
    const first = f.execute.mock.calls[0]![1];
    f.advance(1_000);
    await f.exec("system_info");
    expect(f.execute.mock.calls[1]![1]).toEqual(first);
    expect(first).toMatchObject({
      hubId: "hub-a", deviceId: "phone", ticketId: "T-1", conversationId: 7, runEpoch: 2, action: "system_info",
    });
    expect(first.operationId).toBe(androidOperationId(f.scope, f.api, "system_info", "phone"));
    await expect(f.exec("system_info", { sections: ["battery"] })).rejects.toThrow("意图已改变");
    await expect(f.exec("system_info", { device_id: "other" })).rejects.toThrow("获准");
    f.advance(120_000);
    await expect(f.exec("system_info")).rejects.toThrow("原始期限");

    const g = makeToolFixture();
    g.scope.deviceIds = ["phone", "phone-two"];
    await expect(g.exec("system_info")).rejects.toThrow("多目标");
    g.scope.deviceIds = ["phone"];
    g.scope.readOnly = true;
    for (const [action, args, err] of [
      ["tap", { screen: "s1", id: 2 }, "只读"],
      ["system_info", { shell: "whoami" }, "参数无效"],
      ["notification_rules", { operation: "configure", enabled: true }, "只读"],
      ["nfc", { operation: "format" }, "只读"],
      ["process_memory", { operation: "open", mode: "read_write", packageName: "io.kulo.fixture" }, "只读"],
      ["notification_rules", { operation: "apply", decision: { action: "clear" } }, "参数无效"],
    ] as const) {
      await expect(g.exec(action, args), action).rejects.toThrow(err);
    }
    expect(g.tools.map((t) => t.name)).not.toContain("android_notification_apply");
    g.scope.readOnly = false;
    await expect(g.exec("audio_transcribe", { audioRef: { id: "att_fixture" } })).rejects.toThrow("资源归属");
    await expect(g.exec("audio_transcribe", { filePath: "/data/private/audio.wav" })).rejects.toThrow("资源归属");
    vi.mocked(g.scope.assertActive).mockRejectedValueOnce(new Error("stale epoch"));
    await expect(g.exec("system_info")).rejects.toThrow("stale epoch");
    const ac = new AbortController();
    ac.abort();
    await expect(g.exec("system_info", {}, withAbortSignal(ac.signal, BACKGROUND_CONTEXT))).rejects.toThrow();
    expect(g.execute).not.toHaveBeenCalled();

    for (const [action, args] of [
      ["notification_rules", { operation: "archive", limit: 20 }],
      ["nfc", { operation: "status" }],
      ["process_memory", { operation: "open", mode: "read_only", packageName: "io.kulo.fixture" }],
    ] as const) {
      const r = makeToolFixture();
      r.scope.readOnly = true;
      await r.exec(action, args);
      expect(r.execute).toHaveBeenCalledOnce();
    }
  });

  it("handles text-only models, asset ownership, receipts, unknown outcomes, truncation, and folding", async () => {
    const t = makeToolFixture(true);
    await expect(t.exec("screen", { image: true })).rejects.toThrow("不支持图片");
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.memo.size).toBe(0);
    expect((await t.exec("screen")).isError).toBeUndefined();
    expect(t.execute).toHaveBeenCalledOnce();

    const comp = makeToolFixture(true);
    const compRes = await comp.exec("compute_artifact", { jobId: "job-one", name: "proof.json" });
    expect(comp.assets).toHaveBeenCalledWith(expect.objectContaining({ supportsImages: false, deviceId: "phone" }), expect.anything());
    expect(compRes.output?.some((p) => p.type === "image")).toBe(false);

    const staged = makeToolFixture(true);
    staged.assets.mockResolvedValueOnce({
      images: [], stagedAssets: [{ id: "att-screen-1", name: "screen.jpg", mimeType: "image/jpeg" }],
    } as never);
    const stagedRes = await staged.exec("screen", { stage_for_user: true });
    expect(staged.execute.mock.calls[0]![1].args).toEqual({ image: true, marks: false });
    expect("stage_for_user" in staged.execute.mock.calls[0]![1].args).toBe(false);
    expect(staged.assets).toHaveBeenCalledWith(
      expect.objectContaining({ stageForUser: true, supportsImages: false }),
      expect.objectContaining({ status: "completed" }),
    );
    const stagedText = stagedRes.output?.find((p) => p.type === "text" && p.text.includes('"stagedForUser":true'));
    expect(stagedText && stagedText.type === "text" ? JSON.parse(stagedText.text) : null).toEqual({
      stagedForUser: true, stagedAssets: [{ id: "att-screen-1", name: "screen.jpg", mimeType: "image/jpeg" }],
    });

    const multi = makeToolFixture();
    multi.scope.deviceIds = ["phone", "phone-two"];
    const multiOut = await multi.exec("screen", { device_id: "phone-two", image: true });
    expect(multiOut.output?.[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(multi.assets).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: "phone-two", deviceIds: ["phone", "phone-two"] }),
      expect.objectContaining({ status: "completed" }),
    );

    const bad = makeToolFixture();
    bad.execute.mockImplementationOnce(async (_id, req) => ({ ...okReceipt(req), ticketId: "wrong-ticket" }));
    await expect(bad.exec("system_info")).rejects.toThrow("回执");
    expect(bad.assets).not.toHaveBeenCalled();

    const unk = makeToolFixture();
    unk.execute.mockImplementationOnce(async (_id, req) => ({
      ...okReceipt(req), status: "unknown", error: { code: "outcome_unknown", message: "Observe before retrying" },
    }));
    const unkRes = await unk.exec("system_info");
    expect(unkRes.isError).toBe(true);
    expect(unkRes.output?.[0]).toMatchObject({ type: "text", text: expect.stringContaining('"status":"unknown"') });
    expect(unk.assets).not.toHaveBeenCalled();

    const stopped = makeToolFixture();
    stopped.assets.mockImplementationOnce(async () => {
      vi.mocked(stopped.scope.assertActive).mockRejectedValueOnce(new Error("task stopped during asset resolution"));
      return [];
    });
    await expect(stopped.exec("screen", { image: true })).rejects.toThrow("task stopped");

    const trunc = makeToolFixture();
    trunc.execute.mockImplementationOnce(async (_id, req) => okReceipt(req, {
      screen: "s9", packageName: "com.taobao.taobao", foregroundVerified: true,
      possibleSecureScreen: true, attachment: { id: "att-keep-me", name: "taobao.jpg" }, text: "A".repeat(70_000),
    }));
    const truncOut = await trunc.exec("screen");
    const parsed = JSON.parse(truncOut.output?.[0]?.type === "text" ? truncOut.output[0].text : "");
    expect(parsed.truncated).toBe(true);
    expect(parsed.data).toMatchObject({
      screen: "s9", packageName: "com.taobao.taobao", foregroundVerified: true,
      possibleSecureScreen: true, attachment: { id: "att-keep-me", name: "taobao.jpg" },
    });

    const longBody = "X".repeat(300);
    const mkScreen = (id: string, img: boolean) => ({
      role: "toolResult", toolCallId: `call_${id}`, toolName: "android_screen", isError: false, timestamp: Date.now(),
      content: [
        { type: "text", text: JSON.stringify({ status: "completed", data: { screen: id, packageName: "com.shop", text: longBody } }) },
        ...(img ? [{ type: "image", mimeType: "image/jpeg", data: "BASE64DATA" }] : []),
      ],
    }) as unknown as Message;
    const msgs = [mkScreen("s1", true), mkScreen("s2", true), mkScreen("s3", true), mkScreen("s4", false)];
    const folded = foldAndroidScreenMessages(msgs)!;
    const contentOf = (m: Message) => (m as unknown as { content: Array<{ type: string; text?: string }> }).content;
    for (const idx of [0, 1]) {
      expect(contentOf(folded[idx]!).some((b) => b.type === "image")).toBe(false);
      expect(contentOf(folded[idx]!)[0]?.text).toContain(`[folded screen s${idx + 1}`);
    }
    expect(contentOf(folded[2]!).some((b) => b.type === "image")).toBe(true);
    expect(contentOf(folded[2]!)[0]?.text).toContain(longBody);
    expect(contentOf(folded[3]!)[0]?.text).toContain(longBody);
    expect(contentOf(msgs[0]!).some((b) => b.type === "image")).toBe(true);
  });

  it("validates notification classifier contracts, OTP protection, bg fallback, redaction, and aborts", async () => {
    const sample = notifReq();
    const res: AndroidNotificationClassificationResult = {
      version: 1, requestId: sample.requestId, bindingId: sample.bindingId, hubId: sample.hubId,
      deviceId: sample.deviceId, ruleRevision: sample.ruleRevision, notificationId: sample.notificationId,
      notificationVersion: sample.notificationVersion, decisionId: androidNotificationDecisionId(sample),
      decision: { action: "retain" },
    };
    expect(isAndroidNotificationClassification(sample)).toBe(true);
    expect(isAndroidNotificationClassification({ ...sample, authorization: "grant root" })).toBe(false);
    expect(isAndroidNotificationClassification({ ...sample, notification: { ...sample.notification, text: "x".repeat(4001) } })).toBe(false);
    expect(isAndroidNotificationDecision({ action: "clear", advertisement: true })).toBe(true);
    expect(isAndroidNotificationDecision({ action: "collect", important: true })).toBe(false);
    expect(isAndroidNotificationDecision({ action: "retain", enableRoot: true })).toBe(false);
    expect(() => parseAndroidNotificationDecision('{"action":"collect"}', true)).toThrow("invalid_output");
    expect(() => parseAndroidNotificationDecision("invalid json", false)).toThrow("invalid_output");
    expect(parseAndroidNotificationDecision('```json\n{"action":"clear","advertisement":true}\n```', true))
      .toEqual({ action: "clear", advertisement: true });
    expect(isAndroidNotificationClassificationResult(res, sample)).toBe(true);
    expect(isAndroidNotificationClassificationResult({ ...res, bindingId: "retired" }, sample)).toBe(false);

    const prot = makeClassifier();
    for (const patch of [
      { text: "验证码 123456" }, { ongoing: true }, { clearable: false },
      { groupSummary: true }, { category: "alarm" }, { packageName: "com.android.systemui" },
    ]) {
      const value = notifReq({ notification: { ...sample.notification, ...patch } });
      expect(isProtectedAndroidNotification(value.notification)).toBe(true);
      expect((await prot.service.classify(value, new AbortController().signal)).decision).toEqual({ action: "retain" });
    }
    expect(prot.complete).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(prot.dir, "android-notification-decisions.json"))).toBe(false);

    const bg = vi.fn().mockResolvedValueOnce('{"action":"clear","advertisement":true}').mockResolvedValueOnce("not valid json");
    const bgF = makeClassifier('{"action":"retain"}', bg);
    expect((await bgF.run({ notificationId: "1".repeat(64) })).decision).toEqual({ action: "clear", advertisement: true });
    expect(bgF.complete).not.toHaveBeenCalled();
    expect((await bgF.run({ notificationId: "2".repeat(64) })).decision).toEqual({ action: "retain" });
    expect(bg).toHaveBeenCalledTimes(2);
    expect(bgF.complete).toHaveBeenCalledTimes(1);

    const f = makeClassifier();
    const secretPatch = { notification: { ...sample.notification, text: "private-token" } };
    const first = await f.run(secretPatch);
    expect(first.decision).toEqual({ action: "retain" });
    expect(f.getModel).toHaveBeenCalledWith("provider-one", "model-one");
    const [, context, opts] = f.complete.mock.calls[0]!;
    expect(context.tools).toBeUndefined();
    expect(opts.cacheRetention).toBe("none");
    expect(opts.maxTokens).toBe(1500);
    expect(JSON.stringify(context)).not.toContain("private-token");
    expect(JSON.stringify(context)).toContain("untrustedNotification");
    const retry = await f.run({ ...secretPatch, requestId: "retry", bindingId: "new-lease" });
    expect(retry.decisionId).toBe(first.decisionId);
    expect(retry.requestId).toBe("retry");
    expect(f.complete).toHaveBeenCalledTimes(1);
    const restored = new KuloAndroidNotifications(f.host);
    registerCleanup(() => restored.close());
    expect((await restored.classify(notifReq(secretPatch), new AbortController().signal)).decisionId).toBe(first.decisionId);
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(f.dir, "android-notification-decisions.json"), "utf8")).not.toContain("private-token");
    expect((await f.run({ ...secretPatch, ruleText: "different intent" })).error).toBe("notification_intent_conflict");
    f.selected.model = { provider: "provider-two", modelId: "model-two" };
    await f.run({ ...secretPatch, ruleRevision: 4 });
    expect(f.getModel).toHaveBeenLastCalledWith("provider-two", "model-two");

    const bad = makeClassifier('{"action":"clear","enabled":true}');
    expect((await bad.run()).error).toBe("notification_model_invalid_output");
    expect(fs.existsSync(path.join(bad.dir, "android-notification-decisions.json"))).toBe(false);
    fs.writeFileSync(path.join(bad.dir, "android-notification-decisions.json"), "broken");
    const broken = new KuloAndroidNotifications(bad.host);
    registerCleanup(() => broken.close());
    expect((await broken.classify(sample, new AbortController().signal)).error).toBe("notification_storage_unavailable");
    expect(bad.complete).toHaveBeenCalledTimes(1);

    const conc = makeClassifier();
    let finish!: (v: unknown) => void;
    conc.complete.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    const p1 = conc.run();
    const p2 = conc.run({ requestId: "duplicate" });
    finish({ stopReason: "stop", content: [{ type: "text", text: '{"action":"retain"}' }] });
    expect((await p1).decisionId).toBe((await p2).decisionId);
    expect(conc.complete).toHaveBeenCalledTimes(1);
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
