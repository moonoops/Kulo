import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  AssistantEntry, createRegistry, Harness, MemoryStorage,
  type Conversation, type EntryId, type EntryRecord,
} from "@earendil-works/pi-durable";
import {
  directExternalClientRoleId, type EnvNodeDescriptor, type ExternalAgentRequest,
  type ExternalAgentResponse, type ExternalClientConnection, type RolePreset,
} from "@kulo/protocol";
import {
  AssistantDoc, AssistantProactiveWakeService, CoordinatorEventEntry, KuloSettingsDoc, KuloStateDoc,
  WorkerRelayEntry, ensureAssistantState, extractDisplayMessages, type KuloDurableState,
} from "@kulo/hub";
import { submitAutomaticChatInput } from "../packages/hub/src/chat-control.js";
import { HubDeliveryCoordinator } from "../packages/hub/src/hub-delivery-coordinator.js";
import { HubHostActions } from "../packages/hub/src/hub-host-actions.js";
import {
  InlineDispatchWaiters, LiveSettingsStore, TurnContextReader, type HubRuntimeGates,
} from "../packages/hub/src/hub-kernel-ports.js";
import { MainBrainAcpRunner } from "../packages/hub/src/main-brain-acp-runner.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "../packages/hub/src/main-brain-wake-gate.js";
import { MainCheckinScheduler } from "../packages/hub/src/main-checkin-scheduler.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { ensureDefaultRootTopic, WorkerRecoveryEntry } from "../packages/hub/src/state.js";
import { TicketControlService, type TicketControlPorts } from "../packages/hub/src/ticket-control-service.js";
import { resolveDispatchAgentAndEnv, resolveDispatchDomain } from "../packages/hub/src/ticket-dispatch-plan.js";
import {
  hasModelDispatchOrigin, isModelDispatch, isTrustedManualDispatch, MAX_ORIGIN_TURN_INPUT_ENTRY_IDS,
  normalizeModelOriginTurn, resolveOriginTurnControlInputs, selectOriginTurnControlInputs,
  TicketDispatchService,
} from "../packages/hub/src/ticket-dispatch-service.js";
import { TicketReconciler } from "../packages/hub/src/ticket-reconciler.js";
import { KuloUiCards, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, createScriptedModels, textTurn } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const noop = () => {};
const asyncNoop = async () => {};
const rejCode = (p: Promise<unknown>, code: string, status?: number) =>
  expect(p).rejects.toMatchObject(status ? { code, status } : { code });
const CARD_SPEC = {
  root: "root",
  elements: {
    root: { type: "Card", props: { title: "Deploy" }, children: ["btn"] },
    btn: { type: "Button", props: { label: "Approve", actionId: "approve" } },
  },
};

const computerEnv = (id: string, name: string, rootDir: string, kind: "local" | "reverse-ws" = "local"): EnvNodeDescriptor =>
  makeEnvDescriptor({
    id, name, kind, rootDir,
    platform: process.platform === "win32" ? "win32" : "darwin",
    capabilities: ["shell", "files", "worker-isolation", "trusted-host-v1"],
  });

const mkClient = (kind: "codex" | "antigravity", envId = "local") =>
  ({ id: `${kind}:${envId}`, kind, envId, label: kind, verifiedAt: Date.now(), command: kind }) as unknown as ExternalClientConnection;

async function appendWritten(conv: Conversation, requestId: string, entry: { kind: string; data?: Record<string, unknown>; model?: unknown[] }) {
  const prevMax = Number((await conv.entries({ order: "descending" }, 1, undefined, ctx)).items[0]?.id ?? 0);
  await (await conv.submit({ type: "write", requestId, entry: entry as never }, ctx)).wait(ctx);
  const after = await conv.entries({ minEntryId: (prevMax + 1) as EntryId }, 20, undefined, ctx);
  const created = after.items.find((e) => Number(e.id) > prevMax && e.kind === entry.kind);
  if (!created) throw new Error(`Expected written ${entry.kind}`);
  return Number(created.id);
}

type UserSrc = { deviceId: string; name: string; kind: "computer" | "android" | "ios" | "watchos" };
const appendUser = (conv: Conversation, text: string, requestId: string, source?: UserSrc) =>
  appendWritten(conv, requestId, {
    kind: KuloUserEntry.kind,
    data: { kuloContentVersion: 1, text, attachments: [], requestId, ...(source ? { source } : {}), createdAt: Date.now() },
    model: [{ role: "user", content: text, timestamp: Date.now() }],
  });

async function setMainBrainMode(harness: Harness, active: boolean) {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(KuloSettingsDoc);
    if (active) doc.model.mainBrain = { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" };
    else delete doc.model.mainBrain;
  }, ctx);
}

const readContextOnly = async (conv: Conversation) =>
  (await conv.entries({ order: "ascending" }, 100, undefined, ctx)).items.filter(
    (e) => CoordinatorEventEntry.is(e) && (e.data as Record<string, unknown>)?.contextOnly === true,
  );

async function createHubTestCtx(opts: {
  roles?: Record<string, RolePreset>;
  externalClients?: Record<string, ExternalClientConnection>;
  mockEnvs?: boolean;
  mainBrain?: boolean;
} = {}) {
  let apiCalls = 0;
  const fx = await createHubFixture({
    prefix: "kulo-mbp-", provider: "mbp-test", modelId: "mbp-model", enableLocalEnv: true,
    config: { inlineDispatchWaitMs: 0 },
    respond: () => {
      apiCalls += 1;
      return textTurn("API reply");
    },
  });
  const { hub, identityDir, localEnvRoot } = fx;
  fs.writeFileSync(path.join(identityDir, "identity-agreement.md"), "# Test Identity\n");

  if (opts.mockEnvs !== false) {
    const localEnv = computerEnv(hub.envManager.localEnvId, "MacMini", localEnvRoot, "local");
    const envs = [localEnv, computerEnv("macbook", "MacBookPro", useTempDir("kulo-b4-remote-"), "reverse-ws")];
    vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => structuredClone(envs));
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => envs.find((e) => e.id === id));
    vi.spyOn(hub.envManager, "isLocalEnv").mockImplementation((id) => id === localEnv.id || id === "local");
    vi.spyOn(hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue(localEnv.id);
    vi.spyOn(hub.envManager, "pickDefaultEnvId").mockReturnValue(localEnv.id);
    vi.spyOn(hub.envManager, "createWorkerExecutionEnv").mockImplementation(() => ({}) as never);
  }
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(KuloSettingsDoc);
    if (opts.roles) doc.roles = { ...doc.roles, ...opts.roles };
    if (opts.externalClients) doc.externalClients = { ...(doc.externalClients ?? {}), ...opts.externalClients };
  }, ctx);
  if (opts.mainBrain) await setMainBrainMode(hub.harness, true);

  const liveSettings = new LiveSettingsStore(hub.config, identityDir);
  liveSettings.hydrate(JSON.parse(JSON.stringify(await hub.harness.snapshot(KuloSettingsDoc, ctx))));
  const runtimeGates: HubRuntimeGates = {
    isClosed: () => false, isRecovering: () => false, isHandoverBarrierActive: () => false,
    resumeIfNotRecovering: () => hub.harness.resume(), broadcastTickets: asyncNoop, recordTicketOutwardAction: asyncNoop,
  };
  const turnContext = new TurnContextReader(hub.harness);
  const workerTicketTask = createWorkerTicketTask({ onRun: asyncNoop } as never);
  const ticketDispatch = new TicketDispatchService({
    harness: hub.harness, getRootConversation: () => hub.rootConversation, inlineDispatchWaitMs: 0,
    envManager: hub.envManager, projects: hub.projects, uploads: hub.uploads,
    connectionManager: hub.connectionManager, liveSettings, runtimeGates,
    inlineWaiters: new InlineDispatchWaiters(), turnContext,
    workerOps: {
      workerTicketTask,
      resolveWorkerAgent: () => ({ model: { provider: "mbp-test", modelId: "mbp-model" }, thinkingLevel: "off" }),
      workerTools: () => ({ extensions: [], tools: [] }),
      discardTicketStagedWorkspace: asyncNoop,
    },
  });
  const makeControl = (hostActions: TicketControlPorts["hostActions"] = { execDeps: () => ({}) as never }) =>
    new TicketControlService({
      harness: hub.harness, envManager: hub.envManager, projects: hub.projects, uploads: hub.uploads,
      connectionManager: hub.connectionManager, actionConfirmations: hub.actionConfirmations, uiCards: hub.uiCards,
      liveSettings, delivery: new HubDeliveryCoordinator(hub.harness), runtimeGates,
      ports: {
        turnContext, watchdog: { untrack: noop }, computer: { clearHandoff: noop }, hostActions,
        stagedApply: { discardTicketStagedWorkspace: asyncNoop }, ticketDispatch,
        reconciler: { isParking: () => false, releaseTicketExecution: async () => ({ cleanupPending: false }), queueEnvReconcile: asyncNoop } as never,
        mediaJobs: () => ({ list: async () => [], stop: asyncNoop }) as never, workerTicketTask, transcribeVoiceAsset: asyncNoop,
      },
    });
  return { hub, localEnvRoot, liveSettings, runtimeGates, turnContext, workerTicketTask, ticketDispatch, makeControl, getApiCalls: () => apiCalls };
}

async function createWakeHarness(mainBrainActive: boolean) {
  let apiCalls = 0;
  const scripted = createScriptedModels({
    provider: "b6-api", modelId: "b6-model",
    respond: () => {
      apiCalls += 1;
      return textTurn("[COORDINATOR_OK]");
    },
  });
  const clock = { at: Date.UTC(2026, 11, 4, 10) };
  let harness!: Harness;
  const scheduler = new MainCheckinScheduler({
    get harness() {
      return harness;
    },
    now: () => clock.at, isClosed: () => false, isRecovering: () => false, canMutateState: () => true,
    redact: (t) => t, ensureConversationWatched: vi.fn(), resumeIfNotRecovering: () => harness.resume(),
  });
  const registry = createRegistry();
  registry.install(scheduler.extension);
  harness = await Harness.open(new MemoryStorage(), { models: scripted.models, registry, now: () => clock.at, onWake: noop }, ctx);
  registerCleanup(async () => {
    scheduler.close();
    await harness.close(ctx);
  });
  const root = await harness.root(ctx, { agent: { model: { provider: "b6-api", modelId: "b6-model" } } });
  await harness.commit(async (tx) => {
    ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
    const a = await tx.doc(AssistantDoc);
    ensureAssistantState(a);
    a.enabled = true;
    a.spark = { enabled: true };
  }, ctx);
  await setMainBrainMode(harness, mainBrainActive);
  const wakeSvc = new AssistantProactiveWakeService({
    harness, now: () => clock.at, agentName: () => "Kulo", redact: (s) => s,
    canMutateState: () => true, isVoiceCallActive: () => false, shouldSkipCloudWake: async () => false,
    queueChat: async (_t, fn) => fn(), resolveWatchedTopic: async (topicId) => ({ topicId, conversation: root }),
    resumeIfNotRecovering: () => harness.resume(), onItemsChanged: vi.fn(), onTopicsChanged: vi.fn(), emitNotification: vi.fn(),
  });
  registerCleanup(() => wakeSvc.close());
  return { harness, root, scheduler, clock, wakeSvc, getApiCalls: () => apiCalls };
}

const makeWakeInput = (at: number, id: string, title: string, summary: string) => ({
  situationId: `sit-${id}`, situationKey: `spark:${id}`, title, summary, isCritical: false, matchedRules: [], priorUpdatedAt: 0,
  digest: { id: `dig-${id}`, appId: "spark", appLabel: "Spark", category: "message", urgency: "high", digest: summary, eventCount: 1, startAt: at, endAt: at, createdAt: at } as never,
  events: [{ title, body: summary, occurredAt: at }] as never,
});

describe("B4: Model Dispatch Provenance (originTurn)", () => {
  it("validates originTurn bounds and sets trustedManual=false in resolveDispatchAgentAndEnv", () => {
    expect([isTrustedManualDispatch({}), isModelDispatch({}), hasModelDispatchOrigin({})]).toEqual([true, false, false]);
    const originTurn = { conversationId: 3, inputEntryIds: [12, 10, 12] };
    expect([isTrustedManualDispatch({ originTurn }), isModelDispatch({ originTurn }), hasModelDispatchOrigin({ originTurn }), isTrustedManualDispatch({ originToolTaskId: 7 })])
      .toEqual([false, true, true, false]);

    expect(normalizeModelOriginTurn(originTurn, 3)).toEqual({ conversationId: 3, inputEntryIds: [10, 12] });
    expect(() => normalizeModelOriginTurn(originTurn, 4)).toThrow(/当前会话不一致/);
    expect(() => normalizeModelOriginTurn(originTurn, 3, 99)).toThrow(/不能同时指定/);
    for (const [bad, pat] of [
      [{ conversationId: 3, inputEntryIds: [] }, /缺少有效输入消息/],
      [{ conversationId: 0, inputEntryIds: [1] }, /来源会话无效/],
      [{ conversationId: 3, inputEntryIds: [-1] }, /无效消息编号/],
      [{ conversationId: 3, inputEntryIds: Array.from({ length: MAX_ORIGIN_TURN_INPUT_ENTRY_IDS + 1 }, (_, i) => i + 1) }, /缺少有效输入消息/],
    ] as const) {
      expect(() => normalizeModelOriginTurn(bad)).toThrow(pat);
    }

    const mkEnt = (id: number, kind: string, data: Record<string, unknown>) =>
      ({ id: id as EntryId, conversationId: 3, kind, data }) as unknown as EntryRecord;
    const internal = mkEnt(5, WorkerRecoveryEntry.kind, { ticketId: "T-0001" });
    const uA = mkEnt(6, KuloUserEntry.kind, { text: "a" });
    const uB = mkEnt(7, KuloUserEntry.kind, { text: "b" });
    expect(selectOriginTurnControlInputs([internal, uA, uB]).map((e) => Number(e.id))).toEqual([7, 6]);
    expect(selectOriginTurnControlInputs([internal]).map((e) => Number(e.id))).toEqual([5]);

    const localEnv = computerEnv("local", "MacMini", useTempDir("kulo-b4-plan-l-"), "local");
    const envs = [localEnv, computerEnv("macbook", "MacBookPro", useTempDir("kulo-b4-plan-m-"), "reverse-ws")];
    const codexClient = mkClient("codex");
    const directRoleId = directExternalClientRoleId(codexClient.id);
    const activeRoles: Record<string, RolePreset> = {
      coder: { id: "coder", label: "Coder", prompt: "code", enabled: true, dispatchPolicy: { defaultFor: ["coding"] } } as RolePreset,
      researcher: { id: "researcher", label: "Researcher", prompt: "research", enabled: true } as RolePreset,
    };
    const baseParams = { commandId: "cmd-plan", title: "Inspect", goal: "Inspect", scope: "Read", role: directRoleId, taskKind: "coding" as const, envId: "local" };
    const sender = { source: undefined, targetDeviceId: undefined, requestId: undefined, text: "帮我看一下代码" };
    const getEnv = (id: string) => envs.find((e) => e.id === id);
    const domain = resolveDispatchDomain({
      params: baseParams, sender, dispatchSource: {}, inputAttachmentIds: [], priorUserTurns: [],
      envs, activeRoles, getEnvDescriptor: getEnv,
    });
    const planArgs = {
      domain, inputs: [], dispatchSource: {}, envs, localEnvId: "local", localEnv, activeRoles,
      activeExternalClients: { [codexClient.id]: codexClient }, getEnvDescriptor: getEnv,
      isLocalEnv: (id: string) => id === "local", pickDefaultWorkerEnvId: () => "local",
    };

    expect(() => resolveDispatchAgentAndEnv({
      ...planArgs, params: { ...baseParams, originTurn: { conversationId: 1, inputEntryIds: [10] } }, modelDispatch: true, sender,
    })).toThrow(/仅在用户显式指定时直接调用/);
    const manual = resolveDispatchAgentAndEnv({ ...planArgs, params: baseParams, modelDispatch: false, sender: { ...sender, text: undefined } });
    expect([manual.routing, manual.routingEnv]).toEqual([expect.objectContaining({ role: directRoleId, source: "manual" }), "local"]);
  });

  it("enforces upload scope, agent intent, sender-device routing, contextual boundaries, and recovery/auto-stop guards", async () => {
    const codexClient = mkClient("codex");
    const directRoleId = directExternalClientRoleId(codexClient.id);
    const codexRole = {
      id: "codex-worker", label: "Codex", prompt: "Use codex", enabled: true, externalClientId: codexClient.id,
      external: { kind: "codex", envId: "local", command: "codex", verifiedAt: Date.now() },
    } as unknown as RolePreset;
    const fx = await createHubTestCtx({ roles: { "codex-worker": codexRole }, externalClients: { [codexClient.id]: codexClient } });
    const { hub, ticketDispatch } = fx;
    const ticketControl = fx.makeControl();
    const dModel = (commandId: string, conversationId: number, inputEntryIds: number[], ex: Record<string, unknown> = {}) =>
      ticketDispatch.dispatchTicketForModel({ commandId, title: "T", goal: "G", scope: "S", originTurn: { conversationId, inputEntryIds }, ...ex } as never, ctx);
    const dManual = (commandId: string, originConversationId: number, ex: Record<string, unknown> = {}) =>
      ticketDispatch.dispatchTicket({ commandId, title: "T", goal: "G", scope: "S", originConversationId, ...ex } as never, ctx);
    const newConv = () => hub.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);

    const [convA, convB] = [await newConv(), await newConv()];
    const [convAId, convBId] = [Number(convA.id), Number(convB.id)];
    const entryB = await appendUser(convB, "请分析附件里的日志", "req-b-1");
    const saveBound = (name: string, cid: number) => {
      const u = hub.uploads.saveUpload({ name, mimeType: "text/plain", bytes: Buffer.from(name), ownerId: `agent:${cid}` });
      hub.uploads.bindAttachments([u.id], `conversation:${cid}`, `agent:${cid}`);
      return u;
    };
    const [foreignUp, ownedUp] = [saveBound("secret-a.txt", convAId), saveBound("allowed-b.txt", convBId)];
    await rejCode(dModel("cmd-up-foreign", convBId, [entryB], { attachmentIds: [foreignUp.id] }), "attachment_forbidden", 403);
    expect((await dModel("cmd-up-owned", convBId, [entryB], { attachmentIds: [ownedUp.id] })).ticket.id).toMatch(/^T-/);
    expect((await dManual("cmd-up-manual", convBId, { attachmentIds: [foreignUp.id] })).id).toMatch(/^T-/);

    const conv = hub.rootConversation;
    const convId = Number(conv.id);
    const e1 = await appendUser(conv, "check build log", "req-intent-1");
    await rejCode(dModel("cmd-uninvited", convId, [e1], { role: directRoleId }), "direct_client_explicit_only");
    const manDirect = await dManual("cmd-man-direct", convId, { role: directRoleId });
    expect([manDirect.role, (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[manDirect.id]?.agentAssignment?.source])
      .toEqual([directRoleId, "manual"]);

    const e2 = await appendUser(conv, "请用 Codex 重构登录", "req-intent-2");
    await appendUser(conv, "chat only", "req-intent-3");
    const routed = await dModel("cmd-explicit-codex", convId, [e2], { role: "coder" });
    expect(routed.ticket.role).toBe("codex-worker");
    expect((await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[routed.ticket.id]?.agentAssignment)
      .toMatchObject({ agentId: "codex-worker", source: "explicit", sourceEntryId: e2 });

    const convS = await newConv();
    const convSId = Number(convS.id);
    const macSrc: UserSrc = { deviceId: "macbook", name: "MacBookPro", kind: "computer" };
    const localSrc: UserSrc = { deviceId: "local", name: "MacMini", kind: "computer" };
    const eMac = await appendUser(convS, "检查本机桌面日志", "req-sender-mac", macSrc);
    const eOther = await appendUser(convA, "other-conv", "req-other-conv");
    await rejCode(dModel("cmd-mismatch", convSId, [eMac], { originConversationId: convAId }), "origin_turn_conversation_mismatch", 409);
    await rejCode(resolveOriginTurnControlInputs(hub.harness, { conversationId: convSId, inputEntryIds: [eOther] }, ctx), "origin_turn_entries_missing", 409);
    const asstId = await appendWritten(convS, "req-asst-only", { kind: AssistantEntry.kind, model: [textTurn("hi")] });
    await rejCode(resolveOriginTurnControlInputs(hub.harness, { conversationId: convSId, inputEntryIds: [asstId] }, ctx), "agent_assignment_source_missing", 409);

    await rejCode(dModel("cmd-conflict", convSId, [eMac], { envId: "local" }), "source_device_conflict", 409);
    const toSender = await dModel("cmd-sender-ok", convSId, [eMac]);
    expect([toSender.ticket.envId, (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[toSender.ticket.id]?.envBinding])
      .toEqual(["macbook", "sender_local"]);
    const eLocal = await appendUser(convS, "看这里的文件", "req-sender-local", localSrc);
    await rejCode(dModel("cmd-ambig", convSId, [eMac, eLocal]), "source_device_ambiguous", 409);
    expect((await dModel("cmd-disamb", convSId, [eMac, eLocal], { sourceRequestId: "req-sender-mac" })).ticket.envId).toBe("macbook");

    const convCtx = await newConv();
    const convCtxId = Number(convCtx.id);
    const tA = await appendUser(convCtx, "run tests", "req-ctx-1", localSrc);
    const tB = await appendUser(convCtx, "在 MacBookPro 上查配置", "req-ctx-2", localSrc);
    const tC = await appendUser(convCtx, "check build", "req-ctx-3", localSrc);
    await rejCode(dModel("cmd-ctx-a", convCtxId, [tA], { envId: "macbook" }), "source_device_conflict", 409);
    expect(tB).toBeGreaterThan(tA);
    expect((await dModel("cmd-ctx-c", convCtxId, [tC], { envId: "macbook" })).ticket.envId).toBe("macbook");

    const convRec = await newConv();
    const convRecId = Number(convRec.id);
    const [first, second] = [await dManual("cmd-seed-1", convRecId), await dManual("cmd-seed-2", convRecId)];
    const startedAt = Date.now();
    await hub.harness.commit(async (tx) => {
      const f = ((await tx.doc(KuloStateDoc)) as KuloDurableState).tickets[first.id]!;
      f.status = "failed";
      f.recovery = { state: "recovering", attempts: 0, startedAt, deadlineAt: startedAt + 600_000, nextAttemptAt: startedAt + 60_000, rootTicketId: f.id };
    }, ctx);
    const recId = await appendWritten(convRec, "req-recovery-turn", {
      kind: WorkerRecoveryEntry.kind, data: { ticketId: first.id, rootTicketId: first.id, startedAt, attempt: 0, runEpoch: 1 },
      model: [{ role: "user", content: "[KULO_WORKER_RECOVERY]", timestamp: Date.now() }],
    });
    const recTurn = { conversationId: convRecId, inputEntryIds: [recId] };
    await rejCode(dModel("cmd-rec-sched", convRecId, [recId], { executeAt: new Date(Date.now() + 3600_000).toISOString(), supersedes: [{ ticketId: first.id, reason: "retry" }] }), "recovery_schedule_denied", 403);
    await expect(dModel("cmd-rec-nosup", convRecId, [recId])).rejects.toThrow(/替代方案必须关联原任务/);
    await rejCode(ticketControl.stopTicket(first.id, "Stop", ctx, "cmd-rec-stop", { originTurn: recTurn }), "recovery_stop_denied", 409);
    await expect(ticketControl.closeTicket({ commandId: "cmd-rec-close", ticketId: first.id, kind: "abandoned", reason: "give up", originTurn: recTurn }, ctx)).rejects.toThrow(/未解决的失败不能在自动恢复中忽略/);
    await expect(ticketControl.steerTicket({ commandId: "cmd-rec-steer", ticketId: second.id, text: "Continue", originTurn: recTurn }, ctx)).rejects.toThrow(/自动恢复只能推进当前失败任务/);

    const autoId = await appendWritten(convRec, "req-auto-wake", {
      kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", wakeId: "wake-1", createdAt: Date.now() },
      model: [{ role: "user", content: "[KULO_PROACTIVE_WAKE]", timestamp: Date.now() }],
    });
    await rejCode(ticketControl.stopTicket(second.id, "Auto", ctx, "cmd-auto-stop", { originTurn: { conversationId: convRecId, inputEntryIds: [autoId] } }), "automatic_stop_denied", 409);
    const userStopId = await appendUser(convRec, "stop task", "req-user-stop");
    expect((await ticketControl.stopTicket(second.id, "User", ctx, "cmd-user-stop-ok", { originTurn: { conversationId: convRecId, inputEntryIds: [autoId, userStopId] } })).status).toBe("stopped");
  });
});

describe("B6: Async Wake Gate for ACP Main Brain", () => {
  it("gates orchestrator wakes, relays check-in/proactive/worker events into ACP delta, routes UI cards, and preserves API mode wakes", async () => {
    const state = {
      topics: { root: { conversationId: 1 }, t1: { conversationId: 2 } },
      conversationToTopic: { "1": "root", "2": "t1" }, conversationToTicket: { "10": "T-0001" }, conversationToSubagent: { "11": "sub-1" },
    };
    expect([
      shouldSubmitAsContextOnlyWrite(false, 1, state), shouldSubmitAsContextOnlyWrite(true, 1, state),
      shouldSubmitAsContextOnlyWrite(true, 2, state), shouldSubmitAsContextOnlyWrite(true, 10, state),
      shouldSubmitAsContextOnlyWrite(true, 11, state),
    ]).toEqual([false, true, true, false, false]);
    const draft = buildContextOnlyWriteEntry("[KULO_TEST_WAKE]", CoordinatorEventEntry.kind, { eventKind: "assistant_proactive_wake" });
    expect(draft).toMatchObject({ kind: CoordinatorEventEntry.kind, data: { contextOnly: true } });
    expect(draft.model).toHaveLength(1);

    const fxAcp = await createWakeHarness(true);
    const convId = Number(fxAcp.root.id);
    const checkin = await fxAcp.scheduler.create({
      domain: "general", topicId: "root", boundConversationId: convId, enabled: true,
      title: "Morning review", instruction: "Check open items", schedule: { kind: "interval", everySeconds: 1800 },
    });
    fxAcp.clock.at += 1800 * 1000;
    fxAcp.harness.resume();
    await vi.waitFor(async () => expect((await readContextOnly(fxAcp.root)).some((e) => e.data.eventKind === "main_scheduled_checkin" && e.data.checkinId === checkin.id)).toBe(true), { timeout: 3_000 });
    expect((await fxAcp.wakeSvc.executeWake(makeWakeInput(fxAcp.clock.at, "acp-1", "Build finished", "CI failed"))).status).toBe("woken");

    const relayEntry = { kind: WorkerRelayEntry.kind, data: { ticketId: "T-0099", title: "Run tests", role: "coder", state: "ready", summary: "all passed", deliverable: null, question: null } };
    const subRelay = (content: unknown) => fxAcp.harness.commit((tx) => submitAutomaticChatInput(tx, fxAcp.root, {
      type: "input", whenBusy: "followUp", requestId: "kulo:worker-relay:T-0099:1", content: content as never, entry: relayEntry,
    }), ctx);
    expect(await subRelay([{ type: "text", text: "[KULO_WORKER_RELAY] Task T-0099 completed." }, { type: "text", text: "Summary: all passed." }])).toBeDefined();
    expect(await subRelay("[KULO_WORKER_RELAY] duplicate")).toBeUndefined();

    fxAcp.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect([fxAcp.getApiCalls(), (await fxAcp.harness.inspect(ctx)).tasks.filter((t) => t.name === "pi.generation").length]).toEqual([0, 0]);

    const written = await readContextOnly(fxAcp.root);
    expect(written.map((e) => e.data.eventKind)).toEqual(expect.arrayContaining(["main_scheduled_checkin", "assistant_proactive_wake"]));
    const relayWritten = written.find((e) => e.data.sourceEntryKind === WorkerRelayEntry.kind)!;
    expect(relayWritten.data).toMatchObject({ sourceEntryKind: WorkerRelayEntry.kind, ticketId: "T-0099" });
    const relayContent = (relayWritten.model?.[0] as { content?: string } | undefined)?.content ?? "";
    expect([relayContent.includes("[KULO_WORKER_RELAY] Task T-0099 completed."), relayContent.includes("Summary: all passed.")]).toEqual([true, true]);
    expect(extractDisplayMessages((await fxAcp.root.entries({ order: "ascending" }, 100, undefined, ctx)).items, fxAcp.root.id)).toHaveLength(0);

    const capturedPrompts: string[] = [];
    const localEnv = computerEnv("local", "MacMini", "/tmp", "local");
    const agyClient = mkClient("antigravity");
    const runner = new MainBrainAcpRunner({
      harness: fxAcp.harness,
      envManager: {
        localEnvId: "local", listEnvs: () => [localEnv], getEnvDescriptor: (id) => (id === "local" ? localEnv : undefined),
        requestExternalAgent: async (_envId: string, req: ExternalAgentRequest): Promise<ExternalAgentResponse> => {
          if (req.operation === "run") capturedPrompts.push(req.prompt);
          return {
            type: "run",
            run: { id: req.operation === "run" ? req.requestId : "run", taskId: req.operation === "run" ? req.taskId : "t", runEpoch: req.operation === "run" ? req.runEpoch : 1, state: "completed", text: "收到。", sessionId: "acp-sess-1", events: [] } as never,
          };
        },
      },
      getSettings: () => ({
        model: { defaultProvider: "b6-api", defaultModel: "b6-model", thinkingLevel: "medium", mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" } },
        roles: {}, externalClients: { [agyClient.id]: agyClient }, presentation: { agentName: "Kulo" },
      }),
      listProjects: async () => [], readIdentity: async () => ({}), onLiveChange: noop, pollIntervalMs: 10,
    });
    registerCleanup(() => runner.close());

    const userId = await appendUser(fxAcp.root, "最近有什么新提醒吗？", "req-next-user");
    await runner.enqueueTurn({ topicId: "root", conversationId: convId, inputEntryId: userId, promptText: "最近有什么新提醒吗？", requestId: "req-next-user" }).done;
    expect(capturedPrompts).toHaveLength(1);
    for (const s of ["[系统事件]", "[KULO_MAIN_CHECKIN]", "[KULO_ASSISTANT_WAKE]", "最近有什么新提醒吗？"]) {
      expect(capturedPrompts[0]).toContain(s);
    }

    const showAndSub = async (ui: KuloUiCards, cid: number, callId: string, commandId: string) => {
      const c = await ui.show({ title: "Confirm", fallbackText: "Confirm?", spec: CARD_SPEC, actions: [{ id: "approve", label: "Approve", kind: "submit" }] }, { conversationId: cid, callId, topicId: "root" });
      const args = { commandId, cardId: c.cardId, revision: c.revision, actionId: c.actions[0]!.id, values: {} };
      return { first: await ui.submit(args, { conversationId: cid }), args };
    };
    const onAcpCard = vi.fn();
    const uiAcp = new KuloUiCards({ harness: fxAcp.harness, isAcpMainBrainActive: () => true, onAcpMainBrainCardTurn: onAcpCard });
    const subAcp = await showAndSub(uiAcp, convId, "call-card-1", "cmd-card-acp-1");
    expect([subAcp.first.status, (await uiAcp.submit(subAcp.args, { conversationId: convId })).deduplicated]).toEqual(["submitted", true]);
    fxAcp.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect([fxAcp.getApiCalls(), onAcpCard.mock.calls.length]).toEqual([0, 1]);
    const payload = onAcpCard.mock.calls[0]![0];
    expect(payload).toMatchObject({ topicId: "root", conversationId: convId, requestId: `kulo:ui-action:${convId}:cmd-card-acp-1`, inputEntryId: expect.any(Number), promptText: expect.stringContaining('"type":"kulo.ui.action"') });
    const afterCard = (await fxAcp.root.entries({ order: "ascending" }, 100, undefined, ctx)).items;
    expect(afterCard.find((e) => KuloUserEntry.is(e) && Number(e.id) === payload.inputEntryId)?.model?.[0]?.role).toBe("user");

    const fxApi = await createWakeHarness(false);
    expect((await fxApi.wakeSvc.executeWake(makeWakeInput(fxApi.clock.at, "api-1", "API alert", "Normal"))).status).toBe("woken");
    await vi.waitFor(() => expect(fxApi.getApiCalls()).toBeGreaterThanOrEqual(1), { timeout: 4_000 });
    const apiWake = (await fxApi.root.entries({ order: "ascending" }, 50, undefined, ctx)).items
      .find((e) => CoordinatorEventEntry.is(e) && e.data.eventKind === "assistant_proactive_wake");
    expect(apiWake).toBeDefined();
    expect((apiWake!.data as Record<string, unknown>).contextOnly).toBeUndefined();

    const callsBefore = fxApi.getApiCalls();
    const onAcpApi = vi.fn();
    await showAndSub(new KuloUiCards({ harness: fxApi.harness, isAcpMainBrainActive: () => false, onAcpMainBrainCardTurn: onAcpApi }), Number(fxApi.root.id), "call-card-api-1", "cmd-card-api-1");
    expect(onAcpApi).not.toHaveBeenCalled();
    fxApi.harness.resume();
    await vi.waitFor(() => expect(fxApi.getApiCalls()).toBeGreaterThan(callsBefore), { timeout: 4_000 });
  });

  it("writes context-only entries in ACP mode for HubHostActions, TicketControlService, and TicketReconciler", async () => {
    const fx = await createHubTestCtx({ mockEnvs: false, mainBrain: true });
    const { hub, localEnvRoot, liveSettings, runtimeGates, turnContext, workerTicketTask } = fx;
    const conv = hub.rootConversation;
    const convId = Number(conv.id);
    const ticketId = "T-0001";
    const workerConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    await hub.harness.commit(async (tx) => {
      const state = (await tx.doc(KuloStateDoc)) as KuloDurableState;
      ensureDefaultRootTopic(state);
      state.tickets[ticketId] = {
        id: ticketId, commandId: "cmd-b6-1", title: "Deploy check", goal: "Check", scope: "deploy", role: "coder",
        status: "running", envId: hub.envManager.localEnvId, executionDomain: "computer", workspaceDir: localEnvRoot,
        readOnly: false, workerConversationId: Number(workerConv.id), runEpoch: 1, createdAt: Date.now(),
        updatedAt: Date.now(), accumulatedRunningMs: 0, originTopicId: "root", originConversationId: convId,
      } as never;
      state.conversationToTicket[String(workerConv.id)] = ticketId;
    }, ctx);

    const hostActions = new HubHostActions({
      harness: hub.harness, envManager: hub.envManager, projects: hub.projects,
      actionConfirmations: hub.actionConfirmations, connectionManager: hub.connectionManager,
      inlineWaiters: new InlineDispatchWaiters(), runtimeGates, turnContext, steerTicket: asyncNoop,
    });
    const pendingReq = await hub.actionConfirmations.createPendingOrchestratorRequest({
      conversationId: convId, kind: "host_action", fingerprint: "fp-b6-1",
      payload: { kind: "host_action", envId: hub.envManager.localEnvId, envName: "MacMini", summary: "Restart nginx", commands: ["echo ok"], ticketId, runEpoch: 1, requestId: "call-b6-1", executionMode: "trusted" },
    }, ctx);
    await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.status = "waiting";
      t.waiting = { reason: "coordinator", since: Date.now(), detail: "Restart nginx", waitToken: `host-action-req:${pendingReq.id}`, requestId: pendingReq.id };
    }, ctx);
    await hostActions.relayRequest(ticketId);

    vi.spyOn(hub.envManager, "requestHostAction").mockResolvedValue({ ok: true, exitCode: 0, stdout: "done", stderr: "" } as never);
    const directReq = await hub.actionConfirmations.createPendingOrchestratorRequest({
      conversationId: convId, kind: "host_action", fingerprint: "fp-b6-direct",
      payload: { kind: "host_action", envId: hub.envManager.localEnvId, envName: "MacMini", summary: "Check uptime", commands: ["uptime"], executionMode: "trusted" },
    }, ctx);
    const approvedDirect = await hub.actionConfirmations.resolveProgrammatically(
      directReq.id, { status: "approved", selectedChoiceId: "confirm", resultSummary: "ok", markExecuted: false }, ctx,
    );
    await hostActions.executeResolvedHostAction(approvedDirect!, convId);

    const control = fx.makeControl({ execDeps: () => hostActions.execDeps() });
    await control.steerTicket({ ticketId, commandId: "cmd-b6-manual-detail", text: "先检查配置文件再重启" }, ctx);

    const connReqSpy = vi.spyOn(hub.connectionManager, "getRequest")
      .mockResolvedValue({ id: "conn-req-b6", ticketId, connectionId: "conn-ssh-1", reason: "Need SSH", status: "pending" } as never);
    const reconciler = new TicketReconciler({
      harness: hub.harness, envManager: hub.envManager, projects: hub.projects,
      connectionManager: hub.connectionManager, usageCaps: hub.usageCaps, liveSettings, runtimeGates,
      ports: {
        watchdog: { untrack: noop }, computer: { buildTicketSessionCleanupTasks: () => [] },
        hostActions: { relayRequest: asyncNoop }, connectionsBridge: { resumeConnectionDecision: asyncNoop },
        stagedApply: { discardTicketStagedWorkspace: async () => false },
        mediaJobs: () => ({ list: async () => [], stop: asyncNoop }) as never, workerTicketTask,
        notifyInlineWaiters: noop, ensureTopicWatchedByConversation: asyncNoop,
        broadcastProjects: asyncNoop, steerTicket: async () => ({} as never),
      },
    });

    await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.status = "waiting";
      t.waiting = { reason: "connection", since: Date.now(), waitToken: "conn-req-b6" };
    }, ctx);
    await reconciler.relayConnectionRequest(ticketId);
    expect(connReqSpy).toHaveBeenCalled();

    await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.status = "running";
      t.waiting = undefined;
      t.latestReport = { state: "blocked", summary: "Need staging credentials", question: "Use staging?", at: Date.now() };
    }, ctx);
    await reconciler.parkTicket(ticketId, { reason: "coordinator", since: Date.now(), detail: "Use staging?" });

    hub.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect(fx.getApiCalls()).toBe(0);
    const written = await readContextOnly(conv);
    expect(written.map((e) => e.data.eventKind)).toEqual(expect.arrayContaining(["host_action_request", "host_action_result", "user_task_instruction", "connection_request"]));
    expect(written.some((e) => e.data.ticketId === ticketId && (e.data as Record<string, unknown>).state === "blocked")).toBe(true);
    expect(extractDisplayMessages((await conv.entries({ order: "ascending" }, 100, undefined, ctx)).items, conv.id)).toHaveLength(0);
  });
});
