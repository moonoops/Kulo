import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  type Conversation,
} from "@earendil-works/pi-durable";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
  type EnvNodeDescriptor,
  type ExternalAgentRequest,
  type ExternalAgentResponse,
  type ExternalClientConnection,
} from "@kulo/protocol";
import { KuloActionConfirmations } from "../packages/hub/src/action-confirmations.js";
import { AssistantProactiveWakeService } from "../packages/hub/src/assistant-proactive-wake.js";
import { AssistantDoc, ensureAssistantState } from "../packages/hub/src/assistant-state.js";
import { submitAutomaticChatInput } from "../packages/hub/src/chat-control.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { HubDeliveryCoordinator } from "../packages/hub/src/hub-delivery-coordinator.js";
import { extractDisplayMessages } from "../packages/hub/src/hub-display-projection.js";
import { HubHostActions } from "../packages/hub/src/hub-host-actions.js";
import {
  InlineDispatchWaiters,
  LiveSettingsStore,
  TurnContextReader,
  type HubRuntimeGates,
} from "../packages/hub/src/hub-kernel-ports.js";
import { MainBrainAcpRunner } from "../packages/hub/src/main-brain-acp-runner.js";
import {
  buildContextOnlyWriteEntry,
  shouldSubmitAsContextOnlyWrite,
} from "../packages/hub/src/main-brain-wake-gate.js";
import { MainCheckinScheduler } from "../packages/hub/src/main-checkin-scheduler.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import {
  CoordinatorEventEntry,
  KuloStateDoc,
  WorkerRelayEntry,
  ensureDefaultRootTopic,
  type KuloDurableState,
} from "../packages/hub/src/state.js";
import { TicketControlService, type TicketControlPorts } from "../packages/hub/src/ticket-control-service.js";
import { TicketReconciler } from "../packages/hub/src/ticket-reconciler.js";
import { KuloUiCards, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import type { KuloHub } from "../packages/hub/src/hub.js";
import { openTestHub } from "./helpers/secure-hub.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `kulo-b6-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

async function setMainBrainMode(harness: Harness, active: boolean): Promise<void> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(KuloSettingsDoc);
    if (active) {
      doc.model.mainBrain = {
        provider: "acp:antigravity",
        modelId: "gemini-4-neon",
        thinkingLevel: "medium",
      };
    } else {
      delete doc.model.mainBrain;
    }
  }, BACKGROUND_CONTEXT);
}

async function createWakeHarness(mainBrainActive: boolean) {
  let apiCalls = 0;
  const faux = fauxProvider({ provider: "b6-api", models: [{ id: "b6-model" }] });
  faux.setResponses(
    Array.from({ length: 20 }, () => () => {
      apiCalls += 1;
      return fauxAssistantMessage([fauxText("[COORDINATOR_OK]")]);
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);

  const epoch = Date.UTC(2026, 11, 4, 10, 0, 0);
  const clock = { at: epoch };
  let harness!: Harness;
  const scheduler = new MainCheckinScheduler({
    get harness() { return harness; },
    now: () => clock.at,
    isClosed: () => false,
    isRecovering: () => false,
    canMutateState: () => true,
    redact: (text) => text,
    ensureConversationWatched: vi.fn(),
    resumeIfNotRecovering: () => harness.resume(),
  });
  const registry = createRegistry();
  registry.install(scheduler.extension);

  harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, now: () => clock.at, onWake: () => {} },
    BACKGROUND_CONTEXT,
  );
  cleanups.push(async () => {
    scheduler.close();
    await harness.close(BACKGROUND_CONTEXT);
  });

  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "b6-api", modelId: "b6-model" } },
  });
  await harness.commit(async (tx) => {
    const state = await tx.doc(KuloStateDoc);
    ensureDefaultRootTopic(state);
    const assistant = await tx.doc(AssistantDoc);
    ensureAssistantState(assistant);
    assistant.enabled = true;
    assistant.spark = { enabled: true };
  }, BACKGROUND_CONTEXT);
  await setMainBrainMode(harness, mainBrainActive);

  return {
    harness,
    root,
    scheduler,
    clock,
    getApiCalls: () => apiCalls,
  };
}

async function readContextOnlyEntries(conv: Conversation) {
  const page = await conv.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
  return page.items.filter(
    (entry) =>
      CoordinatorEventEntry.is(entry) &&
      (entry.data as Record<string, unknown>)?.contextOnly === true,
  );
}

describe("B6: Async Wake Gate for ACP Main Brain", () => {
  it("gates orchestrator/topic conversations only when ACP mainBrain is active and leaves worker/subagent conversations unaffected", () => {
    const state = {
      topics: { root: { conversationId: 1 }, t1: { conversationId: 2 } },
      conversationToTopic: { "1": "root", "2": "t1" },
      conversationToTicket: { "10": "T-0001" },
      conversationToSubagent: { "11": "sub-1" },
    };
    expect(shouldSubmitAsContextOnlyWrite(false, 1, state)).toBe(false);
    expect(shouldSubmitAsContextOnlyWrite(true, 1, state)).toBe(true);
    expect(shouldSubmitAsContextOnlyWrite(true, 2, state)).toBe(true);
    expect(shouldSubmitAsContextOnlyWrite(true, 10, state)).toBe(false);
    expect(shouldSubmitAsContextOnlyWrite(true, 11, state)).toBe(false);

    const draft = buildContextOnlyWriteEntry("[KULO_TEST_WAKE]", CoordinatorEventEntry.kind, {
      eventKind: "assistant_proactive_wake",
    });
    expect(draft.kind).toBe(CoordinatorEventEntry.kind);
    expect((draft.data as Record<string, unknown>).contextOnly).toBe(true);
    expect(draft.model).toHaveLength(1);
  });

  it("writes passive context-only entries with 0 paid API calls in ACP mode for MainCheckinScheduler and AssistantProactiveWakeService, hidden from UI and replayed into ACP delta", async () => {
    const fx = await createWakeHarness(true);
    const convId = Number(fx.root.id);

    // 1. Scheduled check-in in ACP mode -> context-only write, zero GenerationTask / API calls
    const checkin = await fx.scheduler.create({
      domain: "general",
      topicId: "root",
      boundConversationId: convId,
      enabled: true,
      title: "Morning review",
      instruction: "Check open items",
      schedule: { kind: "interval", everySeconds: 1800 },
    });
    fx.clock.at += 1800 * 1000;
    fx.harness.resume();
    await vi.waitFor(async () => {
      const entries = await readContextOnlyEntries(fx.root);
      expect(entries.some((e) => e.data.eventKind === "main_scheduled_checkin" && e.data.checkinId === checkin.id)).toBe(true);
    }, { timeout: 3_000 });

    // 2. Assistant proactive wake in ACP mode -> context-only write, zero GenerationTask / API calls
    const emitNotification = vi.fn();
    const wakeService = new AssistantProactiveWakeService({
      harness: fx.harness,
      now: () => fx.clock.at,
      agentName: () => "Kulo",
      redact: (s) => s,
      canMutateState: () => true,
      isVoiceCallActive: () => false,
      shouldSkipCloudWake: async () => false,
      queueChat: async (_topic, fn) => fn(),
      resolveWatchedTopic: async (topicId) => ({ topicId, conversation: fx.root }),
      resumeIfNotRecovering: () => fx.harness.resume(),
      onItemsChanged: vi.fn(),
      onTopicsChanged: vi.fn(),
      emitNotification,
    });
    cleanups.push(() => wakeService.close());

    const wakeOutcome = await wakeService.executeWake({
      situationId: "sit-acp-1",
      situationKey: "spark:ci-main",
      title: "Build finished",
      summary: "CI pipeline failed on main",
      isCritical: false,
      matchedRules: [],
      priorUpdatedAt: 0,
      digest: {
        id: "dig-acp-1",
        appId: "spark",
        appLabel: "Spark",
        category: "message",
        urgency: "high",
        digest: "CI failed on main branch",
        eventCount: 1,
        startAt: fx.clock.at,
        endAt: fx.clock.at,
        createdAt: fx.clock.at,
      } as never,
      events: [{ title: "CI", body: "Unit test failed", occurredAt: fx.clock.at }] as never,
    });
    expect(wakeOutcome.status).toBe("woken");

    // Let scheduler tick briefly and assert ZERO paid API calls and ZERO live GenerationTasks!
    fx.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect(fx.getApiCalls()).toBe(0);
    const inspected = await fx.harness.inspect(BACKGROUND_CONTEXT);
    expect(inspected.tasks.filter((t) => t.name === "pi.generation")).toHaveLength(0);

    // Verify both entries exist, are hidden from user-facing chat bubbles, and replay into MainBrainAcpRunner!
    const written = await readContextOnlyEntries(fx.root);
    expect(written.map((e) => e.data.eventKind)).toEqual(
      expect.arrayContaining(["main_scheduled_checkin", "assistant_proactive_wake"]),
    );

    const allEntries = (await fx.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)).items;
    const displayMessages = extractDisplayMessages(allEntries, fx.root.id);
    expect(displayMessages).toHaveLength(0);

    // Verify MainBrainAcpRunner delta replay includes BOTH passive wake entries on the next user turn!
    const capturedPrompts: string[] = [];
    const localEnv: EnvNodeDescriptor = {
      id: "local",
      name: "MacMini",
      kind: "local",
      executionKind: "pi-env",
      online: true,
      platform: "darwin",
      rootDir: "/tmp",
      capabilities: ["shell", "files"],
    } as unknown as EnvNodeDescriptor;
    const agyClient: ExternalClientConnection = {
      id: "antigravity:local",
      kind: "antigravity",
      envId: "local",
      label: "Antigravity",
      verifiedAt: Date.now(),
    } as unknown as ExternalClientConnection;

    const runner = new MainBrainAcpRunner({
      harness: fx.harness,
      envManager: {
        localEnvId: "local",
        listEnvs: () => [localEnv],
        getEnvDescriptor: (id) => (id === "local" ? localEnv : undefined),
        requestExternalAgent: async (_envId: string, req: ExternalAgentRequest): Promise<ExternalAgentResponse> => {
          if (req.operation === "run") {
            capturedPrompts.push(req.prompt);
            return {
              type: "run",
              run: {
                id: req.requestId,
                taskId: req.taskId,
                runEpoch: req.runEpoch,
                state: "completed",
                text: "收到，我都看到了。",
                sessionId: "acp-sess-1",
                events: [],
              } as never,
            };
          }
          return {
            type: "run",
            run: {
              id: "run",
              taskId: "t",
              runEpoch: 1,
              state: "completed",
              text: "收到，我都看到了。",
              sessionId: "acp-sess-1",
              events: [],
            } as never,
          };
        },
      },
      getSettings: () => ({
        model: {
          defaultProvider: "b6-api",
          defaultModel: "b6-model",
          thinkingLevel: "medium",
          mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" },
        },
        roles: {},
        externalClients: { [agyClient.id]: agyClient },
        presentation: { agentName: "Kulo" },
      }),
      listProjects: async () => [],
      readIdentity: async () => ({}),
      onLiveChange: () => {},
      pollIntervalMs: 10,
    });
    cleanups.push(() => runner.close());

    // Write the next user entry via B2 write path and enqueue turn
    await fx.root.submit(
      {
        type: "write",
        requestId: "req-next-user",
        entry: {
          kind: KuloUserEntry.kind,
          data: { kuloContentVersion: 1, text: "最近有什么新提醒吗？", attachments: [], requestId: "req-next-user", createdAt: Date.now() },
          model: [{ role: "user", content: "最近有什么新提醒吗？", timestamp: Date.now() }],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const latestUser = (await fx.root.entries({ order: "descending" }, 5, undefined, BACKGROUND_CONTEXT)).items.find(KuloUserEntry.is);
    const turn = runner.enqueueTurn({
      topicId: "root",
      conversationId: convId,
      inputEntryId: Number(latestUser!.id),
      promptText: "最近有什么新提醒吗？",
      requestId: "req-next-user",
    });
    await turn.done;

    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain("[系统事件]");
    expect(capturedPrompts[0]).toContain("[KULO_MAIN_CHECKIN]");
    expect(capturedPrompts[0]).toContain("[KULO_ASSISTANT_WAKE]");
    expect(capturedPrompts[0]).toContain("最近有什么新提醒吗？");
    expect(fx.getApiCalls()).toBe(0);
  });

  it("writes passive context-only entries with 0 paid API calls in ACP mode for HubHostActions, TicketReconciler, and TicketControlService", async () => {
    const stateDir = makeTempDir("state");
    const identityDir = makeTempDir("identity");
    const localRoot = makeTempDir("root");
    fs.writeFileSync(path.join(identityDir, "identity-agreement.md"), "# Identity\n");

    let apiCalls = 0;
    const faux = fauxProvider({ provider: "b6-hub-api", models: [{ id: "b6-hub-model" }] });
    faux.setResponses(
      Array.from({ length: 12 }, () => () => {
        apiCalls += 1;
        return fauxAssistantMessage([fauxText("API reply")]);
      }),
    );
    const models = createModels();
    models.setProvider(faux.provider);

    const hub: KuloHub = await openTestHub({
      models,
      config: {
        stateDir,
        identityDir,
        localEnvRootDir: localRoot,
        defaultProvider: "b6-hub-api",
        defaultModel: "b6-hub-model",
        inlineDispatchWaitMs: 0,
      },
    });
    cleanups.push(() => hub.close());
    await setMainBrainMode(hub.harness, true);

    const conv = hub.rootConversation;
    const convId = Number(conv.id);

    // Seed a waiting ticket in state for reconciler + host-action + control tests
    const ticketId = "T-0001";
    const workerConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
    await hub.harness.commit(async (tx) => {
      const state = await tx.doc(KuloStateDoc) as KuloDurableState;
      ensureDefaultRootTopic(state);
      state.tickets[ticketId] = {
        id: ticketId,
        commandId: "cmd-b6-1",
        title: "Deploy check",
        goal: "Run deploy check",
        scope: "deploy",
        role: "coder",
        status: "running",
        envId: hub.envManager.localEnvId,
        executionDomain: "computer",
        workspaceDir: localRoot,
        readOnly: false,
        workerConversationId: Number(workerConv.id),
        runEpoch: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        accumulatedRunningMs: 0,
        originTopicId: "root",
        originConversationId: convId,
      } as never;
      state.conversationToTicket[String(workerConv.id)] = ticketId;
    }, BACKGROUND_CONTEXT);

    const runtimeGates: HubRuntimeGates = {
      isClosed: () => false,
      isRecovering: () => false,
      isHandoverBarrierActive: () => false,
      resumeIfNotRecovering: () => hub.harness.resume(),
      broadcastTickets: async () => {},
      recordTicketOutwardAction: async () => {},
    };
    const inlineWaiters = new InlineDispatchWaiters();
    const turnContext = new TurnContextReader(hub.harness);

    // 1. HubHostActions.relayRequest & executeResolvedHostAction
    const hostActions = new HubHostActions({
      harness: hub.harness,
      envManager: hub.envManager,
      projects: hub.projects,
      actionConfirmations: hub.actionConfirmations,
      connectionManager: hub.connectionManager,
      inlineWaiters,
      runtimeGates,
      turnContext,
      steerTicket: async () => {},
    });

    const pendingReq = await hub.actionConfirmations.createPendingOrchestratorRequest(
      {
        conversationId: convId,
        kind: "host_action",
        fingerprint: "fp-b6-1",
        payload: {
          kind: "host_action",
          envId: hub.envManager.localEnvId,
          envName: "MacMini",
          summary: "Restart nginx",
          commands: ["echo ok"],
          ticketId,
          runEpoch: 1,
          requestId: "call-b6-1",
          executionMode: "trusted",
        },
      },
      BACKGROUND_CONTEXT,
    );
    await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.status = "waiting";
      t.waiting = {
        reason: "coordinator",
        since: Date.now(),
        detail: "Restart nginx",
        waitToken: `host-action-req:${pendingReq.id}`,
        requestId: pendingReq.id,
      };
    }, BACKGROUND_CONTEXT);
    await hostActions.relayRequest(ticketId);

    // Also test executeResolvedHostAction (non-ticket host action result -> host_action_result)
    vi.spyOn(hub.envManager, "requestHostAction").mockResolvedValue({
      ok: true,
      exitCode: 0,
      stdout: "done",
      stderr: "",
    } as never);
    const directReq = await hub.actionConfirmations.createPendingOrchestratorRequest(
      {
        conversationId: convId,
        kind: "host_action",
        fingerprint: "fp-b6-direct",
        payload: {
          kind: "host_action",
          envId: hub.envManager.localEnvId,
          envName: "MacMini",
          summary: "Check uptime",
          commands: ["uptime"],
          executionMode: "trusted",
        },
      },
      BACKGROUND_CONTEXT,
    );
    const approvedDirect = await hub.actionConfirmations.resolveProgrammatically(
      directReq.id,
      { status: "approved", selectedChoiceId: "confirm", resultSummary: "ok", markExecuted: false },
      BACKGROUND_CONTEXT,
    );
    await hostActions.executeResolvedHostAction(approvedDirect!, convId);

    // 2. TicketControlService Task Detail manual text handoff (user_task_instruction)
    const hydratedSettings = JSON.parse(
      JSON.stringify(await hub.harness.snapshot(KuloSettingsDoc, BACKGROUND_CONTEXT)),
    );
    const liveSettings = new LiveSettingsStore(hub.config, identityDir);
    liveSettings.hydrate(hydratedSettings);
    const workerTicketTask = createWorkerTicketTask({ onRun: async () => {} } as never);
    const control = new TicketControlService({
      harness: hub.harness,
      envManager: hub.envManager,
      projects: hub.projects,
      uploads: hub.uploads,
      connectionManager: hub.connectionManager,
      actionConfirmations: hub.actionConfirmations,
      uiCards: hub.uiCards,
      liveSettings,
      delivery: new HubDeliveryCoordinator(hub.harness),
      runtimeGates,
      ports: {
        turnContext,
        reconciler: {
          isParking: () => false,
          releaseTicketExecution: async () => ({ cleanupPending: false }),
          queueEnvReconcile: async () => {},
        } as unknown as TicketControlPorts["reconciler"],
        watchdog: { untrack: () => {} },
        computer: { clearHandoff: () => {} },
        hostActions: { execDeps: () => hostActions.execDeps() },
        stagedApply: { discardTicketStagedWorkspace: async () => {} },
        ticketDispatch: { agentDispatchSource: async () => ({}) },
        mediaJobs: () => ({ list: async () => [], stop: async () => {} }) as never,
        workerTicketTask,
        transcribeVoiceAsset: async () => {},
      },
    });
    await control.steerTicket(
      {
        ticketId,
        commandId: "cmd-b6-manual-detail",
        text: "请先检查配置文件再重启",
      },
      BACKGROUND_CONTEXT,
    );

    // 3. TicketReconciler.relayConnectionRequest & parkTicket (blocked coordinator relay)
    const connReqSpy = vi.spyOn(hub.connectionManager, "getRequest").mockResolvedValue({
      id: "conn-req-b6",
      ticketId,
      connectionId: "conn-ssh-1",
      reason: "Need SSH access",
      status: "pending",
    } as never);
    const reconciler = new TicketReconciler({
      harness: hub.harness,
      envManager: hub.envManager,
      projects: hub.projects,
      connectionManager: hub.connectionManager,
      usageCaps: hub.usageCaps,
      liveSettings,
      runtimeGates,
      ports: {
        watchdog: { untrack: () => {} },
        computer: { buildTicketSessionCleanupTasks: () => [] },
        hostActions: { relayRequest: async () => {} },
        connectionsBridge: { resumeConnectionDecision: async () => {} },
        stagedApply: { discardTicketStagedWorkspace: async () => false },
        mediaJobs: () => ({ list: async () => [], stop: async () => {} }) as never,
        workerTicketTask,
        notifyInlineWaiters: () => {},
        ensureTopicWatchedByConversation: async () => {},
        broadcastProjects: async () => {},
        steerTicket: async () => ({} as never),
      },
    });

    await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.status = "waiting";
      t.waiting = { reason: "connection", since: Date.now(), waitToken: "conn-req-b6" };
    }, BACKGROUND_CONTEXT);
    await reconciler.relayConnectionRequest(ticketId);
    expect(connReqSpy).toHaveBeenCalled();

    // Park a running ticket into blocked coordinator wait -> blocked relay written context-only
    await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.status = "running";
      t.waiting = undefined;
      t.latestReport = { state: "blocked", summary: "Need staging credentials", question: "Use staging?", at: Date.now() };
    }, BACKGROUND_CONTEXT);
    await reconciler.parkTicket(ticketId, { reason: "coordinator", since: Date.now(), detail: "Use staging?" });

    // Confirm ZERO paid API calls and ZERO chat bubbles exposed!
    hub.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect(apiCalls).toBe(0);

    const written = await readContextOnlyEntries(conv);
    const eventKinds = written.map((e) => e.data.eventKind);
    expect(eventKinds).toEqual(
      expect.arrayContaining([
        "host_action_request",
        "host_action_result",
        "user_task_instruction",
        "connection_request",
      ]),
    );
    // Blocked worker relay also written as CoordinatorEventEntry with contextOnly:true and ticketId
    expect(written.some((e) => e.data.ticketId === ticketId && (e.data as Record<string, unknown>).state === "blocked")).toBe(true);

    const allEntries = (await conv.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)).items;
    expect(extractDisplayMessages(allEntries, conv.id)).toHaveLength(0);
  });

  it("preserves normal type:'input' wakes that trigger GenerationTask when mainBrain is unset (API mode)", async () => {
    const fx = await createWakeHarness(false);
    const convId = Number(fx.root.id);

    const wakeService = new AssistantProactiveWakeService({
      harness: fx.harness,
      now: () => fx.clock.at,
      agentName: () => "Kulo",
      redact: (s) => s,
      canMutateState: () => true,
      isVoiceCallActive: () => false,
      shouldSkipCloudWake: async () => false,
      queueChat: async (_topic, fn) => fn(),
      resolveWatchedTopic: async (topicId) => ({ topicId, conversation: fx.root }),
      resumeIfNotRecovering: () => fx.harness.resume(),
      onItemsChanged: vi.fn(),
      onTopicsChanged: vi.fn(),
      emitNotification: vi.fn(),
    });
    cleanups.push(() => wakeService.close());

    const outcome = await wakeService.executeWake({
      situationId: "sit-api-1",
      situationKey: "spark:api-alert",
      title: "API mode alert",
      summary: "Normal API wake should still run model",
      isCritical: false,
      matchedRules: [],
      priorUpdatedAt: 0,
      digest: {
        id: "dig-api-1",
        appId: "spark",
        appLabel: "Spark",
        category: "message",
        urgency: "high",
        digest: "Alert in API mode",
        eventCount: 1,
        startAt: fx.clock.at,
        endAt: fx.clock.at,
        createdAt: fx.clock.at,
      } as never,
      events: [{ title: "Mail", body: "Important email", occurredAt: fx.clock.at }] as never,
    });
    expect(outcome.status).toBe("woken");

    await vi.waitFor(() => expect(fx.getApiCalls()).toBeGreaterThanOrEqual(1), { timeout: 4_000 });
    const entries = (await fx.root.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items;
    const wakeEntry = entries.find((e) => CoordinatorEventEntry.is(e) && e.data.eventKind === "assistant_proactive_wake");
    expect(wakeEntry).toBeDefined();
    expect((wakeEntry!.data as Record<string, unknown>).contextOnly).toBeUndefined();
    expect(convId).toBe(Number(fx.root.id));
  });

  it("gates submitAutomaticChatInput centrally (scheduler worker relay, ContentPart[] content, and requestId dedupe) with 0 paid API calls in ACP mode", async () => {
    const fx = await createWakeHarness(true);

    const firstId = await fx.harness.commit(
      (tx) =>
        submitAutomaticChatInput(tx, fx.root, {
          type: "input",
          whenBusy: "followUp",
          requestId: "kulo:worker-relay:T-0099:1",
          content: [
            { type: "text", text: "[KULO_WORKER_RELAY] Task T-0099 completed." },
            { type: "text", text: "Summary: all unit tests passed." },
          ],
          entry: {
            kind: WorkerRelayEntry.kind,
            data: {
              ticketId: "T-0099",
              title: "Run tests",
              role: "coder",
              state: "ready",
              summary: "all unit tests passed",
              deliverable: null,
              question: null,
            },
          },
        }),
      BACKGROUND_CONTEXT,
    );
    expect(firstId).toBeDefined();

    // Duplicate requestId is deduplicated cleanly
    const dupId = await fx.harness.commit(
      (tx) =>
        submitAutomaticChatInput(tx, fx.root, {
          type: "input",
          whenBusy: "followUp",
          requestId: "kulo:worker-relay:T-0099:1",
          content: "[KULO_WORKER_RELAY] duplicate",
          entry: {
            kind: WorkerRelayEntry.kind,
            data: {
              ticketId: "T-0099",
              title: "Run tests",
              role: "coder",
              state: "ready",
              summary: "dup",
              deliverable: null,
              question: null,
            },
          },
        }),
      BACKGROUND_CONTEXT,
    );
    expect(dupId).toBeUndefined();

    fx.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect(fx.getApiCalls()).toBe(0);
    expect((await fx.harness.inspect(BACKGROUND_CONTEXT)).tasks.filter((t) => t.name === "pi.generation")).toHaveLength(0);

    const written = await readContextOnlyEntries(fx.root);
    expect(written).toHaveLength(1);
    const data = written[0]!.data as Record<string, unknown>;
    expect(data.sourceEntryKind).toBe(WorkerRelayEntry.kind);
    expect(data.ticketId).toBe("T-0099");
    const modelContent = (written[0]!.model?.[0] as { content?: string } | undefined)?.content;
    expect(modelContent).toContain("[KULO_WORKER_RELAY] Task T-0099 completed.");
    expect(modelContent).toContain("Summary: all unit tests passed.");

    const allEntries = (await fx.root.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items;
    expect(extractDisplayMessages(allEntries, fx.root.id)).toHaveLength(0);
  });

  it("submits UI card actions via type:'write' + onAcpMainBrainCardTurn with 0 paid API runs in ACP mode (P1-1), while preserving API mode behavior", async () => {
    const fxAcp = await createWakeHarness(true);
    const convId = Number(fxAcp.root.id);
    const onAcpMainBrainCardTurn = vi.fn();
    const uiCardsAcp = new KuloUiCards({
      harness: fxAcp.harness,
      isAcpMainBrainActive: () => true,
      onAcpMainBrainCardTurn,
    });

    const card = await uiCardsAcp.show(
      {
        title: "Confirm deployment",
        fallbackText: "Confirm deployment?",
        spec: {
          root: "root",
          elements: {
            root: {
              type: "Card",
              props: { title: "Deploy" },
              children: ["btn"],
            },
            btn: {
              type: "Button",
              props: { label: "Approve", actionId: "approve" },
            },
          },
        },
        actions: [{ id: "approve", label: "Approve", kind: "submit" }],
      },
      { conversationId: convId, callId: "call-card-1", topicId: "root" },
    );

    const receipt = await uiCardsAcp.submit(
      {
        commandId: "cmd-card-acp-1",
        cardId: card.cardId,
        revision: card.revision,
        actionId: card.actions[0]!.id,
        values: {},
      },
      { conversationId: convId },
    );
    expect(receipt.status).toBe("submitted");

    // Idempotent replay does NOT invoke onAcpMainBrainCardTurn a second time
    const replayed = await uiCardsAcp.submit(
      {
        commandId: "cmd-card-acp-1",
        cardId: card.cardId,
        revision: card.revision,
        actionId: card.actions[0]!.id,
        values: {},
      },
      { conversationId: convId },
    );
    expect(replayed.deduplicated).toBe(true);

    fxAcp.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect(fxAcp.getApiCalls()).toBe(0);
    expect((await fxAcp.harness.inspect(BACKGROUND_CONTEXT)).tasks.filter((t) => t.name === "pi.generation")).toHaveLength(0);

    expect(onAcpMainBrainCardTurn).toHaveBeenCalledTimes(1);
    const turnPayload = onAcpMainBrainCardTurn.mock.calls[0]![0];
    expect(turnPayload).toMatchObject({
      topicId: "root",
      conversationId: convId,
      requestId: `kulo:ui-action:${convId}:cmd-card-acp-1`,
    });
    expect(typeof turnPayload.inputEntryId).toBe("number");
    expect(turnPayload.promptText).toContain('"type":"kulo.ui.action"');

    // Verify KuloUserEntry was durably written with model user message
    const acpEntries = (await fxAcp.root.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items;
    const writtenUser = acpEntries.find((e) => KuloUserEntry.is(e) && Number(e.id) === turnPayload.inputEntryId);
    expect(writtenUser).toBeDefined();
    expect(writtenUser?.model?.[0]?.role).toBe("user");

    // Normal API mode (mainBrain unset): UI card action submits type:'input' and triggers GenerationTask
    const fxApi = await createWakeHarness(false);
    const apiConvId = Number(fxApi.root.id);
    const onAcpApi = vi.fn();
    const uiCardsApi = new KuloUiCards({
      harness: fxApi.harness,
      isAcpMainBrainActive: () => false,
      onAcpMainBrainCardTurn: onAcpApi,
    });
    const apiCard = await uiCardsApi.show(
      {
        title: "API card",
        fallbackText: "API card?",
        spec: {
          root: "root",
          elements: {
            root: { type: "Card", props: { title: "API" }, children: ["btn"] },
            btn: { type: "Button", props: { label: "Go", actionId: "go" } },
          },
        },
        actions: [{ id: "go", label: "Go", kind: "submit" }],
      },
      { conversationId: apiConvId, callId: "call-card-api-1", topicId: "root" },
    );
    await uiCardsApi.submit(
      {
        commandId: "cmd-card-api-1",
        cardId: apiCard.cardId,
        revision: apiCard.revision,
        actionId: apiCard.actions[0]!.id,
        values: {},
      },
      { conversationId: apiConvId },
    );
    expect(onAcpApi).not.toHaveBeenCalled();
    fxApi.harness.resume();
    await vi.waitFor(() => expect(fxApi.getApiCalls()).toBeGreaterThanOrEqual(1), { timeout: 4_000 });
  });
});
