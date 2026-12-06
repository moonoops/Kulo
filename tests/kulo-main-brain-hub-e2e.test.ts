import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import {
  AssistantDoc, CoordinatorEventEntry, KuloSettingsDoc, KuloStateDoc,
  type KuloHub, type KuloHubConfigOverrides,
} from "@kulo/hub";
import {
  defaultRolePresets, describeKuloError, type EnvNodeDescriptor, type ExternalAgentRequest,
  type ExternalAgentResponse, type ExternalClientConnection, type LiveStreamState, type ProjectView, type RolePreset,
} from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { fixedMainBrainFallbackMessage, generateMainBrainFallback } from "../packages/hub/src/main-brain-fallback.js";
import { buildContextOnlyWriteEntry } from "../packages/hub/src/main-brain-wake-gate.js";
import { buildMainBrainSystemPromptAppend, formatMainBrainUserPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { TicketDispatchService } from "../packages/hub/src/ticket-dispatch-service.js";
import { callMcpJsonRpc, createFakeAcpPipe, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, waitFor } from "./helpers/temp-env.js";

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const WAV_EMPTY = Buffer.from("UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=", "base64");
const TS_DEVICE_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), UTC[+-]\d{2}:\d{2}\) \| 发消息设备: /m;
const IPHONE = { deviceId: "device-iphone", name: "iPhone", kind: "ios" as const };
const MBP = { deviceId: "device-mbp", name: "Macbook", kind: "computer" as const };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "" });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function saveVoice(hub: KuloHub, name: string, transcript: string, recordedDuration?: number) {
  const asset = hub.uploads.saveUpload({
    name, mimeType: "audio/wav", bytes: WAV_EMPTY, ownerId: "local", presentation: "voice",
    ...(recordedDuration !== undefined ? { recordedDuration } : {}),
  });
  return hub.uploads.saveTranscript(asset.id, { text: transcript, status: "ready" });
}

async function enableMainBrain(hub: KuloHub) {
  const v = hub.getSettingsView().blocks.model;
  await hub.updateSettingsBlock("model", v.revision, {
    ...v.value, mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" },
  }, ctx);
}

const waitReply = (hub: KuloHub, match: string, topicId = "root") => waitFor(async () => {
  const v = await hub.getTopicView(topicId, ctx);
  return v.messages.some((m) => m.role === "assistant" && m.text.includes(match)) && !v.live.busy ? v : undefined;
}, 6_000);

const waitFail = (hub: KuloHub, match?: string) => waitFor(async () => {
  const v = await hub.getTopicView("root", ctx);
  if (v.live.busy || !v.live.runFailure) return undefined;
  return !match || v.live.runFailure.detail?.includes(match) ? v : undefined;
}, 6_000);

const mcpCall = (turn: FakeAcpTurnContext, id: number, name: string, args: Record<string, unknown>) =>
  callMcpJsonRpc(turn.mcpUrl!, turn.mcpAuth!, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const mcpText = (res?: Record<string, unknown>) =>
  ((res?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text) ?? "";
const hasAll = (text: string, items: readonly string[]) => {
  for (const s of items) expect(text).toContain(s);
};

async function createMainBrainFixture(opts: {
  enableMainBrain?: boolean;
  antigravityOnline?: boolean;
  enableLocalEnv?: boolean;
  memoryConfig?: KuloHubConfigOverrides["memory"];
  rejectSteer?: boolean;
  onAcpTurn: (turn: FakeAcpTurnContext) => void | Promise<void>;
}) {
  let apiCalls = 0;
  let mbHandler: MainBrainToolHandler | undefined;
  const origSet = EnvManager.prototype.setMainBrainToolHandler;
  vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler").mockImplementation(function (this: EnvManager, h) {
    mbHandler = h;
    origSet.call(this, h);
  });

  const externalClients: Record<string, ExternalClientConnection> = {
    "antigravity:local": {
      id: "antigravity:local", kind: "antigravity", envId: "local", label: "Antigravity @ Local",
      executable: process.execPath, verifiedAt: Date.now(), updatedAt: Date.now(),
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"], effortCapability: "supported", isDefault: true }],
    },
  };
  const roles: Record<string, RolePreset> = {
    codex: {
      id: "codex", label: "Codex Worker", whenToUse: "Local checks", prompt: "Do task.", enabled: true,
      readOnly: true, allowSubagents: false, provider: "native-client-only", modelId: "codex-native",
      external: { kind: "codex", envId: "local", verifiedAt: Date.now() },
    },
  };
  const fx = await createHubFixture({
    prefix: "kulo-mb-e2e-", provider: "openai", modelId: "hub-model", enableLocalEnv: opts.enableLocalEnv ?? false,
    config: { memory: opts.memoryConfig ?? ({ enabled: false } as KuloHubConfigOverrides["memory"]), model: { apiKey: "" }, roles },
    respond: () => {
      apiCalls += 1;
      return textTurn("got-polaris");
    },
  });
  const { hub, localEnvRoot: envRoot } = fx;
  await hub.harness.commit(async (tx) => {
    (await tx.doc(KuloSettingsDoc)).externalClients = structuredClone(externalClients);
  }, ctx);
  if (opts.enableMainBrain !== false) await enableMainBrain(hub);
  else {
    const v = hub.getSettingsView().blocks.model;
    await hub.updateSettingsBlock("model", v.revision, { ...v.value }, ctx);
  }

  const localEnv = makeEnvDescriptor({ id: "local", name: "Local Mac", online: opts.antigravityOnline !== false, platform: "darwin", arch: "arm64", rootDir: envRoot });
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "local" ? localEnv : undefined));
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => [structuredClone(localEnv)]);

  const acp = createFakeAcpPipe({ onTurn: opts.onAcpTurn });
  const extSvc = new ExternalAgentService({
    envId: "local", rootDir: envRoot,
    projectRegistry: new ProjectDirectoryRegistry({ deviceId: "local", filePath: path.join(envRoot, ".kulo-env", "grants.json"), scratchRoot: path.join(envRoot, "scratch") }),
    mainBrainToolHandler: async (inv) => {
      if (!mbHandler) throw new Error("No main brain handler");
      return mbHandler(inv);
    },
    pipeFactory: acp.pipeFactory,
  });
  registerCleanup(() => extSvc.close());

  const extRuns = new Map<string, { taskId: string; runEpoch: number; kind: "codex" | "claude-code" }>();
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(
    async (_envId: string, req: ExternalAgentRequest, sig?: AbortSignal): Promise<ExternalAgentResponse> => {
      if (req.operation === "run" && req.binding.kind !== "antigravity") {
        extRuns.set(req.requestId, { taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind });
        return { type: "run", run: { id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind, state: "running", text: "", events: [], permissions: [], nextSequence: 1, quiescent: false } };
      }
      if ((req.operation === "inspect" || req.operation === "cancel" || req.operation === "close") && !req.runId.startsWith("mb-")) {
        const m = extRuns.get(req.runId) ?? { taskId: "ext-worker", runEpoch: 1, kind: "codex" as const };
        return { type: "run", run: { id: req.runId, taskId: m.taskId, runEpoch: m.runEpoch, kind: m.kind, state: "completed", text: "log-ok", events: [], permissions: [], nextSequence: 1, quiescent: true } };
      }
      if (opts.rejectSteer && req.operation === "steer") throw new Error("External agent run is no longer active");
      return extSvc.request(req, sig);
    },
  );
  const mbSession = async (cid: number) => (await hub.harness.snapshot(MainBrainStateDoc, ctx))?.sessions?.[String(cid)];
  return { hub, acp, getApiCalls: () => apiCalls, mbSession };
}

describe("ACP Main Brain Hub end-to-end integration", () => {
  it("runs streaming ACP turns with zero blank flash (W1.1), idempotent retry (B2), MCP tools & live normalization (W1.3), UI cards (P1-1), and API provider reset", async () => {
    const liveLog: LiveStreamState[] = [];
    const frames: Array<{ busy: boolean; asst: number }> = [];
    const waitDispatch = deferred();
    const waitText = deferred();
    let turns = 0;
    let retainRes: Record<string, unknown> | undefined;
    let recallRes: Record<string, unknown> | undefined;
    let badAttachRes: Record<string, unknown> | undefined;
    let dispatchRes: Record<string, unknown> | undefined;
    let cardTurnSeen = false;

    const fx = await createMainBrainFixture({
      onAcpTurn: async (turn) => {
        turns += 1;
        if (turns === 1) {
          turn.emitThought("think-1");
          await sleep(40);
          turn.emitText("hi-kulo seamless-preview");
          await sleep(30);
        } else if (turns === 2) {
          turn.emitTool("Run mcp_kulo-brain_kulo_memory");
          retainRes = (await mcpCall(turn, 1, "kulo_memory", { action: "retain", content: "hotpot-wed" })).body;
          recallRes = (await mcpCall(turn, 2, "kulo_memory", { action: "recall", query: "hotpot" })).body;
          await waitDispatch.promise;
          turn.emitTool("Run mcp_kulo-brain_kulo_dispatch");
          badAttachRes = (await mcpCall(turn, 3, "kulo_dispatch", { goal: "peek", agent: "codex", read_only: true, attachments: ["att-unowned-999"] })).body;
          dispatchRes = (await mcpCall(turn, 4, "kulo_dispatch", { goal: "check-local-log", agent: "codex", read_only: true })).body;
          await waitText.promise;
          turn.emitText("saved-and-dispatched body-reply");
          await sleep(40);
        } else if (turn.promptText.includes('"type":"kulo.ui.action"')) {
          cardTurnSeen = true;
          turn.emitText("card-ack");
        }
        turn.finish("end_turn");
      },
    });
    registerCleanup(fx.hub.subscribe({
      onTopicView: (_tid, msgs, live) => {
        liveLog.push(structuredClone(live));
        frames.push({ busy: live.busy, asst: msgs.filter((m) => m.role === "assistant").length });
      },
    }));

    await fx.hub.sendUserMessage("hi", { requestId: "req-e2e-1" }, ctx);
    const v1 = await waitReply(fx.hub, "hi-kulo");
    expect([fx.getApiCalls(), turns]).toEqual([0, 1]);
    expect(liveLog.some((l) => l.busy && l.streamingThinking?.includes("think-1"))).toBe(true);
    expect(v1.messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    const firstBusy = frames.findIndex((f) => f.busy);
    expect(firstBusy).toBeGreaterThanOrEqual(0);
    expect(frames.slice(firstBusy).some((f) => !f.busy && f.asst === 0)).toBe(false);
    expect(frames.at(-1)).toEqual({ busy: false, asst: 1 });
    await waitFor(async () => ((await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.topics?.root?.lastMessagePreview?.includes("seamless-preview") ? true : undefined));

    const bind = await fx.mbSession(v1.conversationId);
    expect(bind).toMatchObject({ clientId: "antigravity:local", sessionId: expect.stringMatching(/^acp-sess-/) });
    expect(bind?.syncedThroughEntryId).toBeGreaterThan(0);

    await fx.hub.sendUserMessage("hi", { requestId: "req-e2e-1" }, ctx);
    expect([(await fx.hub.getTopicView("root", ctx)).messages.filter((m) => m.role === "user").length, turns]).toEqual([1, 1]);

    await fx.hub.sendUserMessage("remember hotpot and ask codex", { requestId: "req-mcp-1" }, ctx);
    const memView = await waitFor(async () => {
      const v = await fx.hub.getTopicView("root", ctx);
      return v.live.activeTools.length > 0 ? v : undefined;
    });
    expect(memView.live.activeTools).toMatchObject([{ name: "kulo_memory", actionMeta: { category: "other", labelKey: "memory_access", status: "running" } }]);
    expect(JSON.stringify(memView.live)).not.toContain("mcp_kulo-brain_");

    waitDispatch.resolve();
    const dispView = await waitFor(async () => {
      const v = await fx.hub.getTopicView("root", ctx);
      return v.live.activeTools.some((t) => t.name === "kulo_dispatch") ? v : undefined;
    });
    expect(dispView.live.activeTools).toMatchObject([{ actionMeta: { labelKey: "kulo_dispatch" } }]);

    waitText.resolve();
    const streamView = await waitFor(async () => {
      const v = await fx.hub.getTopicView("root", ctx);
      return v.live.streamingText?.includes("body-reply") || v.messages.filter((m) => m.role === "assistant").length >= 2 ? v : undefined;
    });
    expect(streamView.live.activeTools).toEqual([]);
    await waitReply(fx.hub, "saved-and-dispatched");
    expect([mcpText(retainRes).includes("builtin"), mcpText(recallRes).includes("hotpot-wed"), (badAttachRes?.result as { isError?: boolean })?.isError, mcpText(dispatchRes).includes("ticket")])
      .toEqual([true, true, true, true]);
    const tickets = Object.values((await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets ?? {});
    expect(tickets[0]).toMatchObject({ originConversationId: 1, goal: expect.stringContaining("check-local-log") });

    const card = await fx.hub.uiCards.show({
      title: "Confirm", fallbackText: "Confirm?",
      spec: { root: "root", elements: { root: { type: "Card", props: { title: "OK" }, children: ["btn"] }, btn: { type: "Button", props: { label: "OK", actionId: "ok" } } } },
      actions: [{ id: "ok", label: "OK", kind: "submit" }],
    }, { conversationId: 1, callId: "call-card-e2e-1", topicId: "root" });
    await fx.hub.uiCards.submit({ commandId: "cmd-card-e2e-1", cardId: card.cardId, revision: card.revision, actionId: card.actions[0]!.id, values: {} }, { conversationId: 1 });
    await waitReply(fx.hub, "card-ack");
    expect([cardTurnSeen, fx.getApiCalls()]).toEqual([true, 0]);

    expect(fx.hub.getSettingsView().blocks.model.value.mainBrain?.provider).toBe("acp:antigravity");
    const draft = await fx.hub.modelConfiguration.prepare({ clientId: "test-client", name: "Local API", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1" });
    const upd = await fx.hub.modelConfiguration.updateDraft({
      clientId: "test-client", draftId: draft.id, expectedRevision: draft.revision,
      provider: { ...draft.provider, authMode: "none", models: [{ id: "qwen3-test", name: "Qwen3" }] },
      selectedModelIds: ["qwen3-test"], defaultModelId: "qwen3-test",
    });
    const saved = await fx.hub.modelConfiguration.save({ clientId: "test-client", draftId: upd.id, expectedRevision: upd.revision, commandId: "cmd-save-default-api-1" });
    expect(saved.settings.blocks.model.value).toMatchObject({ defaultProvider: upd.provider.id, defaultModel: "qwen3-test" });
    expect(saved.settings.blocks.model.value.mainBrain).toBeUndefined();
  });

  it("cancels active turns (B3), advances sync cursor on voice abort/retry/follow-up, forwards steered attachments, and clears busy on empty or commit failure (W1.1)", async () => {
    let idx = 0;
    let cancelTriggered = false;
    const firstStream = deferred();
    const s1 = deferred();
    const s2 = deferred();
    const fx = await createMainBrainFixture({
      onAcpTurn: (turn) => {
        idx += 1;
        if (idx === 1) {
          turn.emitThought("thinking...");
          turn.emitText("partial...");
          firstStream.resolve();
          turn.onCancel(() => {
            cancelTriggered = true;
            turn.finish("cancelled");
          });
        } else if (idx === 2) {
          turn.emitText("retry-voice-ok");
          turn.finish("end_turn");
        } else if (idx === 3) {
          turn.emitText("followup-ok");
          turn.finish("end_turn");
        } else if (idx === 4) {
          turn.finish("end_turn");
        } else if (idx === 5) {
          turn.emitText("will-fail-commit");
          turn.finish("end_turn");
        } else if (idx === 6) {
          turn.emitText("voice-part...");
          s1.resolve();
          turn.onCancel(() => turn.finish("cancelled"));
        } else if (idx === 7 && !turn.isSteer) {
          turn.emitText("got-hey-bro,");
          s2.resolve();
        } else {
          turn.emitText(turn.isSteer ? "saw-steered-log" : "done");
          turn.finish("end_turn");
        }
      },
    });

    const voice = saveVoice(fx.hub, "abort-voice.wav", "aborted-voice-retry-text");
    await fx.hub.sendUserMessage("", { requestId: "req-abort-voice-1", attachments: [voice], source: IPHONE }, ctx);
    await firstStream.promise;
    await fx.hub.abortForegroundTurn("root", ctx, undefined, undefined, IPHONE);

    const afterAbort = await waitFor(async () => {
      const cur = await fx.hub.getTopicView("root", ctx);
      return !cur.live.busy && cur.messages.some((m) => m.role === "system_note" && m.text.includes("已停止回复")) ? cur : undefined;
    });
    expect([cancelTriggered || fx.acp.cancelCount > 0, afterAbort.messages.filter((m) => m.role === "assistant").length]).toEqual([true, 0]);
    const voiceId = afterAbort.messages.find((m) => m.role === "user")!.id;
    const bind = await fx.mbSession(afterAbort.conversationId);
    expect(bind?.sessionId).toMatch(/^acp-sess-/);
    expect(bind?.syncedThroughEntryId).toBeGreaterThanOrEqual(voiceId);

    expect(await fx.hub.retryTurn("root", "req-retry-voice-1", ctx)).toEqual({ retried: true });
    await waitReply(fx.hub, "retry-voice-ok");
    hasAll(fx.acp.seenPrompts[1]!, ["[KULO_TURN_ABORTED]", "aborted-voice-retry-text", `id=${voice.id}`]);
    const syncSec = fx.acp.seenPrompts[1]!.match(/<kulo_conversation_sync>[\s\S]*?<\/kulo_conversation_sync>/)?.[0] ?? "";
    expect([syncSec.includes("[KULO_TURN_ABORTED]"), syncSec.includes("aborted-voice-retry-text")]).toEqual([true, false]);

    await fx.hub.sendUserMessage("hey bro", { requestId: "req-followup-3" }, ctx);
    await waitReply(fx.hub, "followup-ok");
    expect(fx.acp.seenPrompts[2]).not.toContain("[KULO_TURN_ABORTED]");
    expect(fx.acp.seenSystemPromptAppends[0]).toContain("server restart");

    const beforeEmpty = (await fx.mbSession(afterAbort.conversationId))?.syncedThroughEntryId;
    await fx.hub.sendUserMessage("empty", { requestId: "req-empty-4" }, ctx);
    const emptyView = await waitFail(fx.hub, "Antigravity");
    expect(emptyView.live).toMatchObject({ busy: false, runFailure: { reason: "main_brain" } });
    expect((await fx.mbSession(afterAbort.conversationId))?.syncedThroughEntryId).toBe(beforeEmpty);

    let commitRejects = 0;
    const origConv = fx.hub.harness.conversation.bind(fx.hub.harness);
    const convSpy = vi.spyOn(fx.hub.harness, "conversation").mockImplementation(async (id, c) => {
      const conv = await origConv(id, c);
      if (!conv) return conv;
      const origSub = conv.submit.bind(conv);
      vi.spyOn(conv, "submit").mockImplementation(((first: unknown, second?: unknown) => {
        const d = (second && typeof second === "object" && "type" in second ? second : first) as { type?: string; entry?: { kind?: string } };
        if (d?.type === "write" && d.entry?.kind === AssistantEntry.kind) {
          commitRejects += 1;
          return Promise.reject(new Error("simulated commit storage failure"));
        }
        return origSub(first as never, second as never);
      }) as never);
      return conv;
    });
    await fx.hub.sendUserMessage("commit-err", { requestId: "req-w11-commit-err" }, ctx);
    const commitFail = await waitFor(async () => {
      const v = await fx.hub.getTopicView("root", ctx);
      return !v.live.busy && commitRejects > 0 && v.live.runFailure ? v : undefined;
    });
    convSpy.mockRestore();
    expect([commitRejects, fx.getApiCalls()]).toEqual([1, 0]);
    expect(commitFail.live).toMatchObject({ busy: false, runFailure: { reason: "main_brain" } });

    const t2 = await fx.hub.createTopic("t2", ctx);
    const pBase = fx.acp.seenPrompts.length;
    const voice2 = saveVoice(fx.hub, "aborted-once.wav", "aborted-once-voice-secret");
    await fx.hub.sendUserMessage("", { topicId: t2.id, requestId: "req-abort-direct-1", attachments: [voice2], source: IPHONE }, ctx);
    await s1.promise;
    await fx.hub.abortForegroundTurn(t2.id, ctx, undefined, undefined, IPHONE);
    await fx.hub.sendUserMessage("hey bro", { topicId: t2.id, requestId: "req-abort-direct-2", source: MBP }, ctx);
    await s2.promise;
    const steerLog = fx.hub.uploads.saveUpload({ name: "steer.txt", mimeType: "text/plain", bytes: Buffer.from("STEER_FILE_CONTENT_MARKER=42"), ownerId: "local" });
    await fx.hub.sendUserMessage("", { topicId: t2.id, requestId: "req-steer-file-3", attachments: [steerLog], source: MBP }, ctx);
    await waitReply(fx.hub, "saw-steered-log", t2.id);

    hasAll(fx.acp.seenPrompts[pBase + 1]!, ["[KULO_TURN_ABORTED]", "iPhone", "hey bro"]);
    expect(fx.acp.seenPrompts[pBase + 1]).not.toContain("aborted-once-voice-secret");
    hasAll(fx.acp.seenPrompts[pBase + 2]!, ["<kulo_attachments>", `id=${steerLog.id}`, "STEER_FILE_CONTENT_MARKER=42"]);
    expect([fx.acp.seenPrompts[pBase + 2]!.includes("(请查看附件)"), fx.getApiCalls()]).toEqual([false, 0]);
  });

  it("falls back safely with 0 paid API calls and handles all 5 main_brain* reasons in ZH/EN (W1.2)", async () => {
    const fx = await createMainBrainFixture({
      antigravityOnline: false,
      onAcpTurn: () => {
        throw new Error("should not be reached");
      },
    });
    await fx.hub.sendUserMessage("weather?", { requestId: "req-offline-1" }, ctx);
    const offlineView = await waitFail(fx.hub);
    expect(offlineView.live.runFailure).toMatchObject({ reason: "main_brain_offline", detail: expect.stringContaining("Antigravity") });
    expect(fx.getApiCalls()).toBe(0);

    vi.spyOn(fx.hub.ambientModel, "status").mockResolvedValue({ mode: "local-managed", engine: "omlx", modelId: "qwen3-4b", running: true, revision: 1 });
    const localSpy = vi.spyOn(fx.hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue("offline-no-paid-api");
    await fx.hub.sendUserMessage("retry", { requestId: "req-offline-2" }, ctx);
    const localView = await waitFail(fx.hub, "offline-no-paid-api");
    expect([localSpy.mock.calls.length, localSpy.mock.calls[0]?.[0]?.localOnly, fx.getApiCalls()]).toEqual([1, true, 0]);
    expect(localView.live.runFailure?.reason).toBe("main_brain_offline");
    expect(localView.messages.some((m) => m.role === "system_note" && m.text.includes("offline-no-paid-api"))).toBe(false);

    const longGuidance =
      "Antigravity subscription quota is temporarily exhausted and Kulo did not spend your paid API key sk-secret1234567890abcdef. " +
      "Available alternatives: Other online Antigravity devices: Mac Studio; Connected external clients: Codex (Local Mac); Configured API provider: openai/gpt-5.4. " +
      "Wait for quota refresh or switch models in Settings -> Models.";
    for (const c of [
      { reason: "main_brain_quota", kind: "quota", retryable: true },
      { reason: "main_brain_offline", kind: "gateway_unavailable", retryable: true },
      { reason: "main_brain_auth", kind: "auth", retryable: true },
      { reason: "main_brain_isolation", kind: "forbidden", retryable: false },
      { reason: "main_brain", kind: "unknown", retryable: true },
    ] as const) {
      const desc = describeKuloError({ reason: c.reason, detail: longGuidance });
      expect(desc, c.reason).toMatchObject({ kind: c.kind, retryable: c.retryable, suggestModelSettings: true });
      expect([desc.rawDetail, desc.hint.length > 180, desc.hint.includes("Settings -> Models"), desc.hint.includes("sk-secret1234567890abcdef")])
        .toEqual([undefined, true, true, false]);
    }

    const withRaw = describeKuloError({ reason: "main_brain_offline", detail: "Antigravity is offline.", rawMessage: "ECONNREFUSED Bearer tok_secret9876543210" });
    expect([withRaw.rawDetail?.includes("ECONNREFUSED"), withRaw.rawDetail?.includes("tok_secret9876543210"), withRaw.rawDetail?.includes("main_brain_offline")])
      .toEqual([true, false, false]);
    const enFixed = fixedMainBrainFallbackMessage("quota_exhausted", "Configured API provider: openai/gpt-5", "en");
    hasAll(enFixed, ["subscription quota is temporarily exhausted", "did not automatically switch to your paid API", "Available alternatives: Configured API provider: openai/gpt-5."]);
    expect(fixedMainBrainFallbackMessage("isolation_failed", undefined, "zh")).toContain("未通过隔离校验");

    const localComplete = vi.fn().mockResolvedValue("Antigravity offline, no paid API spent.");
    const enLocal = await generateMainBrainFallback({
      error: new Error("no_online_antigravity"), userMessage: "Check weather", language: "en-US",
      alternatives: { otherOnlineAntigravityDevices: ["Mac Studio"], otherExternalClients: ["Codex (Local Mac)"], apiProviderLabel: "openai/gpt-5" },
      ambientModel: { status: async () => ({ mode: "local-managed", engine: "omlx", modelId: "qwen3-4b", running: true, revision: 1 }), completeDedicatedBackgroundJson: localComplete },
    });
    expect(enLocal).toMatchObject({ reason: "main_brain_offline", usedLocalModel: true });
    expect(localComplete.mock.calls[0]?.[0]).toMatchObject({
      localOnly: true, systemPrompt: expect.stringContaining("plain English text only"),
      userContent: expect.stringContaining("Other online Antigravity devices: Mac Studio"),
    });
  });

  it("syncs API->ACP text & voice history (C4) and preserves concurrent mid-turn wakes under 24k cap with privateHealth (P1-3/P1-4)", async () => {
    const turn2Active = deferred();
    const turn2Started = deferred();
    let acpTurns = 0;

    const fx = await createMainBrainFixture({
      enableMainBrain: false,
      onAcpTurn: async (turn) => {
        acpTurns += 1;
        if (acpTurns === 1) turn.emitText("code-polaris-seen");
        else if (acpTurns === 2) {
          turn2Started.resolve();
          await turn2Active.promise;
          turn.emitText("TURN1_OWN_ACP_REPLY_MARKER");
        } else turn.emitText("health-wake-ack");
        turn.finish("end_turn");
      },
    });
    await fx.hub.sendUserMessage("api-turn: polaris", { requestId: "req-api-1", source: MBP }, ctx);
    await waitReply(fx.hub, "got-polaris");

    const voice = saveVoice(fx.hub, "api-voice.wav", "review-meeting-10am");
    await fx.hub.sendUserMessage("", { requestId: "req-api-voice-1", attachments: [voice], source: IPHONE }, ctx);
    await waitFor(async () => {
      const v = await fx.hub.getTopicView("root", ctx);
      return v.messages.filter((m) => m.role === "assistant").length >= 2 && !v.live.busy ? v : undefined;
    });
    expect(fx.getApiCalls()).toBe(2);

    await enableMainBrain(fx.hub);
    await fx.hub.sendUserMessage("recap?", { requestId: "req-acp-2", source: IPHONE }, ctx);
    await waitReply(fx.hub, "code-polaris-seen");
    expect(fx.getApiCalls()).toBe(2);
    const p0 = fx.acp.seenPrompts[0]!;
    expect(p0).toMatch(/\[用户\] \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), UTC[+-]\d{2}:\d{2}\) \| 发消息设备: Macbook \(device-mbp\)\] api-turn: polaris/);
    hasAll(p0, ["<kulo_conversation_sync>", "got-polaris", "发消息设备: iPhone (device-iphone)", "review-meeting-10am", `id=${voice.id}`]);

    await fx.hub.sendUserMessage("turn-1", { requestId: "req-conc-1" }, ctx);
    await turn2Started.promise;
    const rootConv = (await fx.hub.harness.conversation(1 as ConversationId, ctx))!;
    const writeWake = (requestId: string, text: string, extra: Record<string, unknown> = {}) =>
      fx.hub.harness.commit(async (tx) => {
        await rootConv.submit(tx, {
          type: "write", requestId,
          entry: buildContextOnlyWriteEntry(text, CoordinatorEventEntry.kind, { eventKind: "assistant_proactive_wake", createdAt: Date.now(), ...extra }),
        });
      }, ctx);
    await writeWake("kulo:old-bulky-wake", `OLD_BULKY_MARKER_${"X".repeat(20_000)}`);
    await writeWake("kulo:mid-turn-health-wake", "NEWEST_HEALTH_WAKE: 118 bpm", { privateContext: true });

    turn2Active.resolve();
    await waitReply(fx.hub, "TURN1_OWN_ACP_REPLY_MARKER");
    await fx.hub.sendUserMessage("alerts?", { requestId: "req-conc-2" }, ctx);
    await waitReply(fx.hub, "health-wake-ack");
    expect([fx.getApiCalls(), fx.acp.seenPrompts[2]!.includes("NEWEST_HEALTH_WAKE: 118 bpm"), fx.acp.seenPrompts[2]!.includes("TURN1_OWN_ACP_REPLY_MARKER")])
      .toEqual([2, true, false]);
    const entries = (await rootConv.entries({ order: "ascending" }, 50, undefined, ctx)).items;
    const reply = entries.find((e) => AssistantEntry.is(e) && JSON.stringify(e.model).includes("health-wake-ack"));
    expect((reply?.data as JsonObject | undefined)?.privateHealth).toBe(true);
  });

  it("forwards voice/redacted/binary/inline-PNG attachments & replyTo without disk paths (P1-5) and blocks forgotten terms before Hindsight HTTP (P1-2)", async () => {
    let blockedRetain: Record<string, unknown> | undefined;
    const fx = await createMainBrainFixture({
      enableLocalEnv: true,
      memoryConfig: { enabled: true, baseUrl: "http://127.0.0.1:1", privateBank: "kulo-core", sharedBank: "kulo-shared", apiKey: "test-hindsight-key" } as KuloHubConfigOverrides["memory"],
      onAcpTurn: async (turn) => {
        if (turn.promptText.includes("taboo-alpha")) {
          blockedRetain = (await mcpCall(turn, 9, "kulo_memory", { action: "retain", content: "remember taboo-alpha" })).body;
          turn.emitText("retain-tried");
        } else if (turn.promptText.includes("voice-ctx-check")) {
          turn.emitText("heard-voice");
        } else turn.emitText("saw-atts");
        turn.finish("end_turn");
      },
    });
    const voice = saveVoice(fx.hub, "watch-voice-test.wav", "voice-ctx-check", 10.4);
    await fx.hub.sendUserMessage("", { requestId: "req-voice-only-1", attachments: [voice], source: IPHONE }, ctx);
    const afterVoice = await waitReply(fx.hub, "heard-voice");
    const p1 = fx.acp.seenPrompts[0]!;
    hasAll(p1, ["发消息设备: iPhone (device-iphone)", "<kulo_attachments>", `id=${voice.id}`, "[语音消息]", "<audio_transcript", "voice-ctx-check"]);
    expect([p1.includes("(请查看附件)"), p1.includes(fx.hub.uploads.dir)]).toEqual([false, false]);

    const save = (name: string, mimeType: string, bytes: Buffer) => fx.hub.uploads.saveUpload({ name, mimeType, bytes, ownerId: "local" });
    const textAsset = save("error.log", "text/plain", Buffer.from("ERROR 502\nOPENAI_API_KEY=sk-proj-secret1234567890abcdef\n"));
    const pdfAsset = save("report.pdf", "application/pdf", Buffer.from("%PDF-1.4\n"));
    const smallImg = save("ok.png", "image/png", PNG_1X1);
    const bigImg = save("huge.png", "image/png", Buffer.concat([PNG_1X1, Buffer.alloc(3 * 1024 * 1024 + 1024)]));
    const prevAsst = afterVoice.messages.find((m) => m.role === "assistant")!;

    await fx.hub.sendUserMessage("check-atts", {
      requestId: "req-mixed-att-2", attachments: [textAsset, pdfAsset, smallImg, bigImg],
      replyTo: { messageId: prevAsst.id, role: "assistant", text: prevAsst.text }, source: MBP,
    }, ctx);
    await waitReply(fx.hub, "saw-atts");

    const p2 = fx.acp.seenPrompts[1]!;
    hasAll(p2, [
      `【回复消息：assistant #${prevAsst.id}】`, "> heard-voice",
      `<file_content id="${textAsset.id}" name="error.log">`, "ERROR 502", `id=${pdfAsset.id}`,
      "kulo_dispatch", `[图片 · 已附带视觉输入] id=${smallImg.id}`, "[图片 · 未内联视觉输入（单张图片超过 3 MiB 内联上限）", `id=${bigImg.id}`,
    ]);
    expect([p2.includes("sk-proj-secret1234567890abcdef"), p2.includes(fx.hub.uploads.dir)]).toEqual([false, false]);
    expect(fx.acp.seenPromptBlocks[1]!.filter((b) => b.type === "image")).toMatchObject([{ mimeType: "image/png", data: PNG_1X1.toString("base64") }]);

    await fx.hub.personality.addForgottenTerm("taboo-alpha", "user requested forget");
    await fx.hub.sendUserMessage("save taboo-alpha", { requestId: "req-forget-1" }, ctx);
    await waitReply(fx.hub, "retain-tried");
    hasAll(mcpText(blockedRetain), ["拒绝写入私有记忆", "taboo-alpha"]);
    expect(fx.getApiCalls()).toBe(0);
  });

  it("steers active turns with unified reply & both inputEntryIds in originTurn, and avoids busy bounce on deferred steer race", async () => {
    const turn1Started = deferred();
    const capturedOriginTurns: Array<{ conversationId: number; inputEntryIds: number[] }> = [];
    let steerDispatchBody: Record<string, unknown> | undefined;

    const fx = await createMainBrainFixture({
      onAcpTurn: async (turn) => {
        if (!turn.isSteer && turn.promptText.includes("q-color")) {
          turn.emitText("indigo.");
          turn1Started.resolve();
          return;
        }
        if (turn.isSteer && turn.promptText.includes("steer-1+1")) {
          steerDispatchBody = (await mcpCall(turn, 77, "kulo_dispatch", { goal: "check-log", target_device: "local", agent: "codex", read_only: true })).body;
          turn.emitText("\n\nans=2 dispatched.");
        } else turn.emitText("turn3-ok");
        turn.finish("end_turn");
      },
    });
    const origDispatch = TicketDispatchService.prototype.dispatchTicketForModel;
    vi.spyOn(TicketDispatchService.prototype, "dispatchTicketForModel").mockImplementation(function (this: TicketDispatchService, params, c) {
      if (params.originTurn) capturedOriginTurns.push(structuredClone(params.originTurn));
      return origDispatch.call(this, params, c);
    });

    const macSrc = { deviceId: "device-macbook", name: "Macbook", kind: "computer" as const };
    await fx.hub.sendUserMessage("q-color", { requestId: "req-steer-u1", source: macSrc }, ctx);
    await turn1Started.promise;
    await fx.hub.sendUserMessage("steer-1+1", { requestId: "req-steer-u2", source: macSrc }, ctx);

    const view = await waitReply(fx.hub, "ans=2");
    expect(view.messages.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
    hasAll(view.messages[2]!.text, ["indigo.", "ans=2"]);
    expect((steerDispatchBody?.result as { isError?: boolean } | undefined)?.isError).not.toBe(true);
    const [u1Id, u2Id] = [view.messages[0]!.id, view.messages[1]!.id];
    expect(capturedOriginTurns).toHaveLength(1);
    expect(capturedOriginTurns[0]?.inputEntryIds).toEqual(expect.arrayContaining([u1Id, u2Id]));
    expect((await fx.mbSession(view.conversationId))?.syncedThroughEntryId).toBeGreaterThanOrEqual(u2Id);
    expect(fx.acp.seenPrompts[0]).toMatch(TS_DEVICE_RE);
    expect(fx.acp.seenPrompts[0]).toContain("发消息设备: Macbook (device-macbook)");
    expect(fx.acp.seenPrompts[1]).toMatch(TS_DEVICE_RE);

    await fx.hub.sendUserMessage("q-cache", { requestId: "req-steer-u3", source: IPHONE }, ctx);
    await waitReply(fx.hub, "turn3-ok");
    expect(fx.acp.seenPrompts[2]).toMatch(TS_DEVICE_RE);
    expect([fx.acp.seenPrompts[2]!.includes("发消息设备: iPhone (device-iphone)"), fx.acp.seenPrompts[2]!.includes("steer-1+1")]).toEqual([true, false]);
    expect([fx.acp.seenSystemPromptAppends[0] === fx.acp.seenSystemPromptAppends[1], fx.getApiCalls()]).toEqual([true, 0]);

    const race1 = deferred();
    const race1Started = deferred();
    let raceTurns = 0;
    const steerFrames: Array<{ busy: boolean }> = [];
    const fxRace = await createMainBrainFixture({
      rejectSteer: true,
      onAcpTurn: async (turn) => {
        raceTurns += 1;
        if (raceTurns === 1) {
          race1Started.resolve();
          await race1.promise;
          turn.emitText("ans-1.");
        } else turn.emitText("ans-2.");
        turn.finish("end_turn");
      },
    });
    registerCleanup(fxRace.hub.subscribe({ onTopicView: (_tid, _msgs, live) => steerFrames.push({ busy: live.busy }) }));

    await fxRace.hub.sendUserMessage("m1", { requestId: "req-race-1" }, ctx);
    await race1Started.promise;
    await fxRace.hub.sendUserMessage("m2", { requestId: "req-race-2" }, ctx);
    await sleep(40);
    race1.resolve();

    const raceView = await waitReply(fxRace.hub, "ans-2.");
    expect(raceView.messages.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
    hasAll(raceView.messages[2]!.text, ["ans-1.", "ans-2."]);
    expect(fxRace.getApiCalls()).toBe(0);
    const tail = steerFrames.slice(steerFrames.findIndex((f) => f.busy)).map((f) => f.busy);
    const firstIdle = tail.indexOf(false);
    expect([firstIdle >= 0, tail.slice(firstIdle).includes(true)]).toEqual([true, false]);
  });

  it("W1.4 & W4.1: titles ACP topics via local-managed ambient model with 0 cloud spend and builds cache-stable localized prompts", async () => {
    let loopbackHits = 0;
    const mockLocal = await createMockHttpServer({
      "GET /v1/models": { data: [{ id: "qwen3-4b-local" }] },
      "POST /v1/chat/completions": () => {
        loopbackHits += 1;
        return { choices: [{ message: { content: '{"title":"router-dns"}' } }] };
      },
    });
    const fx = await createMainBrainFixture({
      onAcpTurn: (turn) => {
        turn.emitText("check-net");
        turn.finish("end_turn");
      },
    });
    const waitTitle = (tid: string, status: string) =>
      waitFor(async () => ((await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.topicTitles?.[tid]?.status === status ? true : undefined));

    const tAuto = await fx.hub.createTopic(undefined, ctx);
    await fx.hub.sendUserMessage("logrotate-issue", { topicId: tAuto.id, requestId: "req-w14-auto" }, ctx);
    await waitTitle(tAuto.id, "cancelled");
    expect(fx.getApiCalls()).toBe(0);

    await fx.hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).backgroundModel = { mode: "kulo-provider", providerId: "openai", modelId: "hub-model", revision: 1 };
    }, ctx);
    expect(await fx.hub.ambientModel.completeDedicatedBackgroundJson({ systemPrompt: "title", userContent: "test", localOnly: true })).toBeUndefined();
    const tCloud = await fx.hub.createTopic(undefined, ctx);
    await fx.hub.sendUserMessage("firewall-port", { topicId: tCloud.id, requestId: "req-w14-cloud" }, ctx);
    await waitTitle(tCloud.id, "cancelled");
    expect((await fx.hub.listTopics(ctx)).find((t) => t.id === tCloud.id)?.title).toBe("firewall-port");
    const cloudJob = (await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.topicTitles?.[tCloud.id];
    expect([cloudJob?.localOnly, cloudJob?.conversationId]).toEqual([true, undefined]);

    await fx.hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).backgroundModel = { mode: "local-managed", engine: "omlx", modelId: "qwen3-4b-local", port: mockLocal.port, revision: 2 };
    }, ctx);
    await fx.hub.ambientModel.start();
    const tLocal = await fx.hub.createTopic(undefined, ctx);
    await fx.hub.sendUserMessage("home-router-dns", { topicId: tLocal.id, requestId: "req-w14-local" }, ctx);
    await waitFor(async () => ((await fx.hub.listTopics(ctx)).find((t) => t.id === tLocal.id)?.title === "router-dns" ? true : undefined));
    expect([loopbackHits, fx.getApiCalls()]).toEqual([1, 0]);
    expect((await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.topicTitles?.[tLocal.id]).toMatchObject({ status: "done", localOnly: true });

    const envs: EnvNodeDescriptor[] = [makeEnvDescriptor({ id: "device-mbp", name: "Macbook", kind: "remote", platform: "darwin", arch: "arm64", rootDir: "/tmp/mbp" })];
    const clients: Record<string, ExternalClientConnection> = {
      "codex:device-mbp": { id: "codex:device-mbp", kind: "codex", envId: "device-mbp", models: [], updatedAt: 1 },
      "antigravity:device-mbp": { id: "antigravity:device-mbp", kind: "antigravity", envId: "device-mbp", models: [], updatedAt: 1 },
      "acp:device-mbp:custom": { id: "acp:device-mbp:custom", kind: "acp", envId: "device-mbp", label: "My Custom ACP", models: [], updatedAt: 1 },
      "acp:device-mbp:ref": { id: "acp:device-mbp:ref", kind: "acp", envId: "device-mbp", agentRef: "my-acp-ref", models: [], updatedAt: 1 },
    };
    const appA = buildMainBrainSystemPromptAppend({ agentName: "Kulo", nowMs: Date.UTC(2026, 0, 1, 8), sourceDeviceId: "device-mbp", envs, externalClients: clients });
    const appB = buildMainBrainSystemPromptAppend({ agentName: "Kulo", nowMs: Date.UTC(2026, 11, 5, 23, 59, 59), sourceDeviceId: "device-iphone", envs, externalClients: clients });
    expect(appA).toBe(appB);
    expect([appA.includes("- 当前本地时间："), appA.includes("- 当前发消息设备："), appA.includes("undefined")]).toEqual([false, false, false]);
    hasAll(appA, [
      "- Codex (id=codex:device-mbp, kind=codex, env=device-mbp)",
      "- Antigravity (id=antigravity:device-mbp, kind=antigravity, env=device-mbp)",
      "- My Custom ACP (id=acp:device-mbp:custom, kind=acp, env=device-mbp)",
      "- my-acp-ref (id=acp:device-mbp:ref, kind=acp, env=device-mbp)",
    ]);
    expect(formatMainBrainUserPrompt("check-desk", { receivedAt: Date.UTC(2026, 11, 4, 16, 56, 11), sourceDeviceId: "device-mbp", envs }))
      .toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), UTC[+-]\d{2}:\d{2}\) \| 发消息设备: Macbook \(device-mbp\)\]\ncheck-desk$/);

    const longWhen = "Use this specialist agent whenever you need deep repository-wide refactoring, multi-file migrations, or automated test diagnostics across monorepo packages.";
    const projects: ProjectView[] = [{
      id: "proj-moco", name: "Kulo Monorepo", deviceId: "device-mbp", workspaceDir: "/Users/owner/work/kulo-monorepo",
      directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1, availability: "ready", deviceName: "Macbook",
    }];
    const roles: Record<string, RolePreset> = {
      codex: { id: "codex", label: "Codex Worker", whenToUse: longWhen, prompt: "Work carefully.", enabled: true, readOnly: true, external: { kind: "codex", envId: "device-mbp", verifiedAt: 1 } },
    };
    const enPrompt = buildMainBrainSystemPromptAppend({
      agentName: "Kulo", language: "en", projects, roles: { ...roles, scout: defaultRolePresets("zh-CN").scout! },
      identityDocuments: [{ file: "SOUL.md", text: "Always stay calm; never leak sk-identitysecret1234567890." }],
      redact: (text) => text.replace(/custom-vault-secret/g, "[REDACTED]"),
    });
    hasAll(enPrompt, ["# Dynamic Runtime Context (Kulo Main Brain)", "Default to English", "server restart", "workspace=/Users/owner/work/kulo-monorepo", ", read-only) — when: ", "Scout (id=scout,"]);
    expect([enPrompt.includes("侦察"), enPrompt.includes("sk-identitysecret1234567890"), enPrompt.length < 32_000]).toEqual([false, false, true]);
    const enWhen = enPrompt.split("\n").find((l) => l.includes("Codex Worker"))!.split(" — when: ")[1]!;
    expect([Array.from(enWhen).length <= 80, enWhen.endsWith("…")]).toEqual([true, true]);

    const zhPrompt = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "zh", projects, roles });
    hasAll(zhPrompt, ["# 动态运行上下文（Kulo 主脑）", "默认使用中文回复", "workspace=/Users/owner/work/kulo-monorepo", "，只读) — 适用："]);
    const zhWhen = zhPrompt.split("\n").find((l) => l.includes("Codex Worker"))!.split(" — 适用：")[1]!;
    expect([Array.from(zhWhen).length <= 80, zhPrompt.length < 32_000]).toEqual([true, true]);
  });
});
