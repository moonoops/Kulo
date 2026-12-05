import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, type Conversation, type EntryId, type EntryRecord } from "@earendil-works/pi-durable";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
  directExternalClientRoleId,
  type EnvNodeDescriptor,
  type ExternalClientConnection,
  type RolePreset,
} from "@kulo/protocol";
import { HubDeliveryCoordinator } from "../packages/hub/src/hub-delivery-coordinator.js";
import {
  InlineDispatchWaiters,
  LiveSettingsStore,
  TurnContextReader,
  type HubRuntimeGates,
} from "../packages/hub/src/hub-kernel-ports.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import {
  CoordinatorEventEntry,
  KuloStateDoc,
  WorkerRecoveryEntry,
  type KuloDurableState,
} from "../packages/hub/src/state.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import {
  TicketControlService,
  type TicketControlPorts,
} from "../packages/hub/src/ticket-control-service.js";
import {
  MAX_ORIGIN_TURN_INPUT_ENTRY_IDS,
  TicketDispatchService,
  hasModelDispatchOrigin,
  isModelDispatch,
  isTrustedManualDispatch,
  normalizeModelOriginTurn,
  resolveOriginTurnControlInputs,
  selectOriginTurnControlInputs,
} from "../packages/hub/src/ticket-dispatch-service.js";
import {
  resolveDispatchAgentAndEnv,
  resolveDispatchDomain,
} from "../packages/hub/src/ticket-dispatch-plan.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import type { KuloHub } from "../packages/hub/src/hub.js";
import { openTestHub } from "./helpers/secure-hub.js";

const tempDirs: string[] = [];
const openHubs: KuloHub[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `kulo-b4-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const hub of openHubs.splice(0)) {
    try {
      await hub.close();
    } catch {
      // ignore close race
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup race
    }
  }
});

function computerEnv(id: string, name: string, rootDir: string, kind: "local" | "reverse-ws" = "local"): EnvNodeDescriptor {
  return {
    id,
    name,
    kind,
    executionKind: "pi-env",
    online: true,
    platform: process.platform === "win32" ? "win32" : "darwin",
    rootDir,
    capabilities: ["shell", "files", "worker-isolation", "trusted-host-v1"],
  } as unknown as EnvNodeDescriptor;
}

async function appendWrittenUserEntry(
  conv: Conversation,
  input: {
    text: string;
    requestId: string;
    source?: { deviceId: string; name: string; kind: "computer" | "android" | "ios" | "watchos" };
    targetDeviceId?: string;
  },
): Promise<number> {
  const before = await conv.entries({}, 1, undefined, BACKGROUND_CONTEXT);
  const prevMax = before.items[0] ? Number(before.items[0].id) : 0;
  await conv.submit(
    {
      type: "write",
      requestId: input.requestId,
      entry: {
        kind: KuloUserEntry.kind,
        data: {
          kuloContentVersion: 1,
          text: input.text,
          attachments: [],
          requestId: input.requestId,
          ...(input.source ? { source: input.source } : {}),
          ...(input.targetDeviceId ? { targetDeviceId: input.targetDeviceId } : {}),
          createdAt: Date.now(),
        },
        model: [{ role: "user", content: input.text, timestamp: Date.now() }],
      },
    },
    BACKGROUND_CONTEXT,
  );
  const after = await conv.entries({ minEntryId: (prevMax + 1) as EntryId }, 20, undefined, BACKGROUND_CONTEXT);
  const created = after.items.find((entry) => Number(entry.id) > prevMax && entry.kind === KuloUserEntry.kind);
  if (!created) throw new Error("Expected written KuloUserEntry");
  return Number(created.id);
}

async function createProvenanceFixture(opts?: {
  roles?: Record<string, RolePreset>;
  externalClients?: Record<string, ExternalClientConnection>;
}) {
  const stateDir = makeTempDir("state");
  const identityDir = makeTempDir("identity");
  const localRoot = makeTempDir("local-root");
  const remoteRoot = makeTempDir("remote-root");
  fs.writeFileSync(path.join(identityDir, "identity-agreement.md"), "# Test Identity\n");

  const faux = fauxProvider({ provider: "b4-test", models: [{ id: "b4-model" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage([fauxText("ok")])));

  const hub = await openTestHub({
    models,
    config: {
      stateDir,
      identityDir,
      localEnvRootDir: localRoot,
      defaultProvider: "b4-test",
      defaultModel: "b4-model",
      inlineDispatchWaitMs: 0,
    },
  });
  openHubs.push(hub);

  const localEnv = computerEnv(hub.envManager.localEnvId, "MacMini", localRoot, "local");
  const macbookEnv = computerEnv("macbook", "MacBookPro", remoteRoot, "reverse-ws");
  const envs = [localEnv, macbookEnv];

  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => structuredClone(envs));
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => envs.find((e) => e.id === id));
  vi.spyOn(hub.envManager, "isLocalEnv").mockImplementation((id) => id === localEnv.id || id === "local");
  vi.spyOn(hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue(localEnv.id);
  vi.spyOn(hub.envManager, "pickDefaultEnvId").mockReturnValue(localEnv.id);
  vi.spyOn(hub.envManager, "createWorkerExecutionEnv").mockImplementation(() => ({}) as never);

  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(KuloSettingsDoc);
    if (opts?.roles) doc.roles = { ...doc.roles, ...opts.roles };
    if (opts?.externalClients) doc.externalClients = { ...(doc.externalClients ?? {}), ...opts.externalClients };
  }, BACKGROUND_CONTEXT);
  const hydratedSettings = JSON.parse(
    JSON.stringify(await hub.harness.snapshot(KuloSettingsDoc, BACKGROUND_CONTEXT)),
  );

  const liveSettings = new LiveSettingsStore(hub.config, identityDir);
  liveSettings.hydrate(hydratedSettings);

  const runtimeGates: HubRuntimeGates = {
    isClosed: () => false,
    isRecovering: () => false,
    isHandoverBarrierActive: () => false,
    resumeIfNotRecovering: () => {},
    broadcastTickets: async () => {},
    recordTicketOutwardAction: async () => {},
  };

  const turnContext = new TurnContextReader(hub.harness);
  const inlineWaiters = new InlineDispatchWaiters();
  const workerTicketTask = createWorkerTicketTask({
    onRun: async () => {},
  } as never);

  const ticketDispatch = new TicketDispatchService({
    harness: hub.harness,
    getRootConversation: () => hub.rootConversation,
    inlineDispatchWaitMs: 0,
    envManager: hub.envManager,
    projects: hub.projects,
    uploads: hub.uploads,
    connectionManager: hub.connectionManager,
    liveSettings,
    runtimeGates,
    inlineWaiters,
    turnContext,
    workerOps: {
      workerTicketTask,
      resolveWorkerAgent: () => ({
        model: { provider: "b4-test", modelId: "b4-model" },
        thinkingLevel: "off",
      }),
      workerTools: () => ({ extensions: [], tools: [] }),
      discardTicketStagedWorkspace: async () => {},
    },
  });

  const delivery = new HubDeliveryCoordinator(hub.harness);
  const ticketControl = new TicketControlService({
    harness: hub.harness,
    envManager: hub.envManager,
    projects: hub.projects,
    uploads: hub.uploads,
    connectionManager: hub.connectionManager,
    actionConfirmations: hub.actionConfirmations,
    uiCards: hub.uiCards,
    liveSettings,
    delivery,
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
      hostActions: { execDeps: () => ({}) as never },
      stagedApply: { discardTicketStagedWorkspace: async () => {} },
      ticketDispatch,
      mediaJobs: () => ({ list: async () => [], stop: async () => {} }) as never,
      workerTicketTask,
      transcribeVoiceAsset: async () => {},
    },
  });

  return { hub, ticketDispatch, ticketControl, localEnv, macbookEnv, envs };
}

describe("B4: Model Dispatch Provenance (originTurn)", () => {
  it("treats originTurn as model dispatch with trustedManual=false and validates originTurn bounds strictly", () => {
    expect(isTrustedManualDispatch({})).toBe(true);
    expect(isModelDispatch({})).toBe(false);
    expect(hasModelDispatchOrigin({})).toBe(false);

    const originTurn = { conversationId: 3, inputEntryIds: [12, 10, 12] };
    expect(isTrustedManualDispatch({ originTurn })).toBe(false);
    expect(isModelDispatch({ originTurn })).toBe(true);
    expect(hasModelDispatchOrigin({ originTurn })).toBe(true);
    expect(isTrustedManualDispatch({ originToolTaskId: 7 })).toBe(false);

    expect(normalizeModelOriginTurn(originTurn, 3)).toEqual({
      conversationId: 3,
      inputEntryIds: [10, 12],
    });
    expect(() => normalizeModelOriginTurn(originTurn, 4)).toThrow(/当前会话不一致/);
    expect(() => normalizeModelOriginTurn(originTurn, 3, 99)).toThrow(/不能同时指定/);
    expect(() => normalizeModelOriginTurn({ conversationId: 3, inputEntryIds: [] })).toThrow(/缺少有效输入消息/);
    expect(() => normalizeModelOriginTurn({ conversationId: 0, inputEntryIds: [1] })).toThrow(/来源会话无效/);
    expect(() => normalizeModelOriginTurn({ conversationId: 3, inputEntryIds: [-1] })).toThrow(/无效消息编号/);
    expect(() =>
      normalizeModelOriginTurn({
        conversationId: 3,
        inputEntryIds: Array.from({ length: MAX_ORIGIN_TURN_INPUT_ENTRY_IDS + 1 }, (_, i) => i + 1),
      }),
    ).toThrow(/缺少有效输入消息/);

    // Pure control-input selector keeps newest user entries and stops at older internal boundaries
    const internalEntry = { id: 5 as EntryId, conversationId: 3, kind: WorkerRecoveryEntry.kind, data: { ticketId: "T-0001" } } as unknown as EntryRecord;
    const userEntryA = { id: 6 as EntryId, conversationId: 3, kind: KuloUserEntry.kind, data: { text: "a" } } as unknown as EntryRecord;
    const userEntryB = { id: 7 as EntryId, conversationId: 3, kind: KuloUserEntry.kind, data: { text: "b" } } as unknown as EntryRecord;
    expect(selectOriginTurnControlInputs([internalEntry, userEntryA, userEntryB]).map((e) => Number(e.id))).toEqual([7, 6]);
    expect(selectOriginTurnControlInputs([internalEntry]).map((e) => Number(e.id))).toEqual([5]);
  });

  it("sets trustedManual=false in resolveDispatchAgentAndEnv for originTurn while preserving trustedManual=true for manual dispatch", () => {
    const localRoot = makeTempDir("plan-local");
    const macbookRoot = makeTempDir("plan-macbook");
    const localEnv = computerEnv("local", "MacMini", localRoot, "local");
    const macbookEnv = computerEnv("macbook", "MacBookPro", macbookRoot, "reverse-ws");
    const envs = [localEnv, macbookEnv];

    const codexClient: ExternalClientConnection = {
      id: "codex:local",
      kind: "codex",
      envId: "local",
      label: "Codex",
      verifiedAt: Date.now(),
      command: "codex",
    } as unknown as ExternalClientConnection;
    const directRoleId = directExternalClientRoleId(codexClient.id);
    const activeRoles: Record<string, RolePreset> = {
      coder: {
        id: "coder",
        label: "Coder",
        prompt: "code",
        enabled: true,
        dispatchPolicy: { defaultFor: ["coding"] },
      } as RolePreset,
      researcher: {
        id: "researcher",
        label: "Researcher",
        prompt: "research",
        enabled: true,
      } as RolePreset,
    };

    const baseParams = {
      commandId: "cmd-plan",
      title: "Inspect repo",
      goal: "Inspect repo",
      scope: "Read files",
      role: directRoleId,
      taskKind: "coding" as const,
      envId: "local",
    };

    const domain = resolveDispatchDomain({
      params: baseParams,
      sender: { source: undefined, targetDeviceId: undefined, requestId: undefined, text: "帮我看一下代码" },
      dispatchSource: {},
      inputAttachmentIds: [],
      priorUserTurns: [],
      envs,
      activeRoles,
      getEnvDescriptor: (id) => envs.find((e) => e.id === id),
    });

    // With originTurn (and no originToolTaskId): trustedManual=false blocks unmentioned direct external client!
    expect(() =>
      resolveDispatchAgentAndEnv({
        params: { ...baseParams, originTurn: { conversationId: 1, inputEntryIds: [10] } },
        domain,
        modelDispatch: true,
        inputs: [],
        sender: { source: undefined, targetDeviceId: undefined, requestId: undefined, text: "帮我看一下代码" },
        dispatchSource: {},
        envs,
        localEnvId: "local",
        localEnv,
        activeRoles,
        activeExternalClients: { [codexClient.id]: codexClient },
        getEnvDescriptor: (id) => envs.find((e) => e.id === id),
        isLocalEnv: (id) => id === "local",
        pickDefaultWorkerEnvId: () => "local",
      }),
    ).toThrow(/仅在用户显式指定时直接调用/);

    // With neither originToolTaskId nor originTurn (manual dispatch): trustedManual=true allows manual selection!
    const manualPlan = resolveDispatchAgentAndEnv({
      params: baseParams,
      domain,
      modelDispatch: false,
      inputs: [],
      sender: { source: undefined, targetDeviceId: undefined, requestId: undefined, text: undefined },
      dispatchSource: {},
      envs,
      localEnvId: "local",
      localEnv,
      activeRoles,
      activeExternalClients: { [codexClient.id]: codexClient },
      getEnvDescriptor: (id) => envs.find((e) => e.id === id),
      isLocalEnv: (id) => id === "local",
      pickDefaultWorkerEnvId: () => "local",
    });
    expect(manualPlan.routing).toMatchObject({ role: directRoleId, source: "manual" });
    expect(manualPlan.routingEnv).toBe("local");
  });

  it("enforces upload scope checks for originTurn while preserving manual dispatch behavior", async () => {
    const { hub, ticketDispatch } = await createProvenanceFixture();

    const topicConvA = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
    const topicConvB = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
    const convAId = Number(topicConvA.id);
    const convBId = Number(topicConvB.id);

    const entryB = await appendWrittenUserEntry(topicConvB, {
      text: "请分析附件里的日志",
      requestId: "req-b-1",
    });

    const foreignUpload = hub.uploads.saveUpload({
      name: "secret-from-topic-a.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("secret-topic-a"),
      ownerId: `agent:${convAId}`,
    });
    hub.uploads.bindAttachments([foreignUpload.id], `conversation:${convAId}`, `agent:${convAId}`);

    const ownedUpload = hub.uploads.saveUpload({
      name: "allowed-in-topic-b.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("allowed-topic-b"),
      ownerId: `agent:${convBId}`,
    });
    hub.uploads.bindAttachments([ownedUpload.id], `conversation:${convBId}`, `agent:${convBId}`);

    // Model dispatch via originTurn MUST reject foreign conversation upload with 403 attachment_forbidden!
    await expect(
      ticketDispatch.dispatchTicketForModel(
        {
          commandId: "cmd-upload-foreign",
          title: "Read foreign log",
          goal: "Read attached log",
          scope: "Analyze attachment",
          attachmentIds: [foreignUpload.id],
          originTurn: { conversationId: convBId, inputEntryIds: [entryB] },
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "attachment_forbidden", status: 403 });

    // Same originTurn with an upload scoped to convB succeeds
    const allowedOutcome = await ticketDispatch.dispatchTicketForModel(
      {
        commandId: "cmd-upload-owned",
        title: "Read owned log",
        goal: "Read attached log",
        scope: "Analyze attachment",
        attachmentIds: [ownedUpload.id],
        originTurn: { conversationId: convBId, inputEntryIds: [entryB] },
      },
      BACKGROUND_CONTEXT,
    );
    expect(allowedOutcome.ticket.id).toMatch(/^T-/);

    // Manual dispatch (neither originToolTaskId nor originTurn) preserves existing manual behavior
    const manualCard = await ticketDispatch.dispatchTicket(
      {
        commandId: "cmd-upload-manual",
        title: "Manual dispatch with attachment",
        goal: "Read attached log",
        scope: "Analyze attachment",
        attachmentIds: [foreignUpload.id],
        originConversationId: convBId,
      },
      BACKGROUND_CONTEXT,
    );
    expect(manualCard.id).toMatch(/^T-/);
  });

  it("enforces agent dispatch intent extraction, turn isolation, and trustedManual=false end-to-end with originTurn", async () => {
    const codexClient: ExternalClientConnection = {
      id: "codex:local",
      kind: "codex",
      envId: "local",
      label: "Codex",
      verifiedAt: Date.now(),
      command: "codex",
    } as unknown as ExternalClientConnection;
    const directRoleId = directExternalClientRoleId(codexClient.id);
    const codexRole: RolePreset = {
      id: "codex-worker",
      label: "Codex",
      prompt: "Use codex",
      enabled: true,
      externalClientId: codexClient.id,
      external: {
        kind: "codex",
        envId: "local",
        command: "codex",
        verifiedAt: Date.now(),
      },
    } as unknown as RolePreset;

    const { hub, ticketDispatch } = await createProvenanceFixture({
      roles: { "codex-worker": codexRole },
      externalClients: { [codexClient.id]: codexClient },
    });

    const conv = hub.rootConversation;
    const convId = Number(conv.id);

    // Turn 1: user does NOT name any external agent
    const e1 = await appendWrittenUserEntry(conv, {
      text: "帮我检查一下今天的构建日志",
      requestId: "req-intent-1",
    });

    // Model with originTurn cannot invoke direct external client uninvited (trustedManual=false)
    await expect(
      ticketDispatch.dispatchTicketForModel(
        {
          commandId: "cmd-uninvited-direct",
          title: "Check build log",
          goal: "Check build log",
          scope: "Read log",
          role: directRoleId,
          originTurn: { conversationId: convId, inputEntryIds: [e1] },
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "direct_client_explicit_only" });

    // Manual dispatch (no originToolTaskId, no originTurn) preserves trustedManual=true
    const manualCard = await ticketDispatch.dispatchTicket(
      {
        commandId: "cmd-manual-direct",
        title: "Manual Codex run",
        goal: "Check build log",
        scope: "Read log",
        role: directRoleId,
        originConversationId: convId,
      },
      BACKGROUND_CONTEXT,
    );
    expect(manualCard.role).toBe(directRoleId);
    const stateAfterManual = await hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    expect(stateAfterManual?.tickets[manualCard.id]?.agentAssignment?.source).toBe("manual");

    // Turn 2: user explicitly names Codex, then Turn 3 arrives later without naming Codex
    const e2 = await appendWrittenUserEntry(conv, {
      text: "请用 Codex 帮我重构登录模块",
      requestId: "req-intent-2",
    });
    await appendWrittenUserEntry(conv, {
      text: "顺便聊点别的，不需要外部代理",
      requestId: "req-intent-3",
    });

    // Model tries to pass role="coder" for Turn 2; originTurn pins provenance to e2 (ignoring later e3) and routes explicitly to codex-worker!
    const routed = await ticketDispatch.dispatchTicketForModel(
      {
        commandId: "cmd-explicit-codex",
        title: "Refactor auth",
        goal: "Refactor auth module",
        scope: "src/auth",
        role: "coder",
        originTurn: { conversationId: convId, inputEntryIds: [e2] },
      },
      BACKGROUND_CONTEXT,
    );
    expect(routed.ticket.role).toBe("codex-worker");
    const stateAfterExplicit = await hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    expect(stateAfterExplicit?.tickets[routed.ticket.id]?.agentAssignment).toMatchObject({
      agentId: "codex-worker",
      source: "explicit",
      sourceEntryId: e2,
    });
  });

  it("enforces sender-device routing, source_device_conflict, source_device_ambiguous, and conversation validation for originTurn", async () => {
    const { hub, ticketDispatch } = await createProvenanceFixture();

    const conv = hub.rootConversation;
    const convId = Number(conv.id);
    const otherConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
    const otherConvId = Number(otherConv.id);

    const eMac = await appendWrittenUserEntry(conv, {
      text: "帮我检查一下本机桌面的日志",
      requestId: "req-sender-mac",
      source: { deviceId: "macbook", name: "MacBookPro", kind: "computer" },
    });
    const eOther = await appendWrittenUserEntry(otherConv, {
      text: "另一会话的消息",
      requestId: "req-other-conv",
    });

    // Conversation mismatch between originConversationId and originTurn.conversationId fails closed
    await expect(
      ticketDispatch.dispatchTicketForModel(
        {
          commandId: "cmd-conv-mismatch",
          title: "Mismatch test",
          goal: "Test mismatch",
          scope: "Test",
          originConversationId: otherConvId,
          originTurn: { conversationId: convId, inputEntryIds: [eMac] },
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "origin_turn_conversation_mismatch", status: 409 });

    // Cross-conversation entry ID inside originTurn fails closed
    await expect(
      resolveOriginTurnControlInputs(
        hub.harness,
        { conversationId: convId, inputEntryIds: [eOther] },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "origin_turn_entries_missing", status: 409 });

    // Non-boundary entry (e.g. AssistantEntry) inside originTurn fails closed
    await conv.submit(
      {
        type: "write",
        requestId: "req-asst-only",
        entry: {
          kind: AssistantEntry.kind,
          model: [fauxAssistantMessage([fauxText("hi")])],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const recent = await conv.entries({}, 5, undefined, BACKGROUND_CONTEXT);
    const asstEntry = recent.items.find((entry) => AssistantEntry.is(entry));
    expect(asstEntry).toBeDefined();
    await expect(
      resolveOriginTurnControlInputs(
        hub.harness,
        { conversationId: convId, inputEntryIds: [Number(asstEntry!.id)] },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "agent_assignment_source_missing", status: 409 });

    // Model trying to override sender device ("macbook") to Hub "local" hits 409 source_device_conflict
    await expect(
      ticketDispatch.dispatchTicketForModel(
        {
          commandId: "cmd-sender-conflict",
          title: "Run tests",
          goal: "Run repo tests",
          scope: "Current workspace",
          envId: "local",
          originTurn: { conversationId: convId, inputEntryIds: [eMac] },
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "source_device_conflict", status: 409 });

    // Omitting envId routes cleanly to sender device "macbook" with envBinding="sender_local"
    const routedToSender = await ticketDispatch.dispatchTicketForModel(
      {
        commandId: "cmd-sender-ok",
        title: "Run tests",
        goal: "Run repo tests",
        scope: "Current workspace",
        originTurn: { conversationId: convId, inputEntryIds: [eMac] },
      },
      BACKGROUND_CONTEXT,
    );
    expect(routedToSender.ticket.envId).toBe("macbook");
    const stateSnap = await hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    expect(stateSnap?.tickets[routedToSender.ticket.id]?.envBinding).toBe("sender_local");

    // Multi-device coalesced inputs in one originTurn require sourceRequestId
    const eLocal = await appendWrittenUserEntry(conv, {
      text: "再顺便看下这里的文件",
      requestId: "req-sender-local",
      source: { deviceId: "local", name: "MacMini", kind: "computer" },
    });
    await expect(
      ticketDispatch.dispatchTicketForModel(
        {
          commandId: "cmd-sender-ambiguous",
          title: "Inspect files",
          goal: "Inspect files",
          scope: "Workspace",
          originTurn: { conversationId: convId, inputEntryIds: [eMac, eLocal] },
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "source_device_ambiguous", status: 409 });

    // Supplying sourceRequestId disambiguates cleanly to the selected input's device
    const disambiguated = await ticketDispatch.dispatchTicketForModel(
      {
        commandId: "cmd-sender-disambiguated",
        title: "Inspect macbook files",
        goal: "Inspect files",
        scope: "Workspace",
        sourceRequestId: "req-sender-mac",
        originTurn: { conversationId: convId, inputEntryIds: [eMac, eLocal] },
      },
      BACKGROUND_CONTEXT,
    );
    expect(disambiguated.ticket.envId).toBe("macbook");

    // Prior-turn contextual routing stays bounded at originTurn (later messages cannot retroactively authorize an earlier turn)
    const convCtx = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
    const convCtxId = Number(convCtx.id);
    const localSource = { deviceId: "local", name: "MacMini", kind: "computer" as const };
    const turnA = await appendWrittenUserEntry(convCtx, {
      text: "帮我跑一下单元测试",
      requestId: "req-ctx-1",
      source: localSource,
    });
    const turnBLater = await appendWrittenUserEntry(convCtx, {
      text: "在 MacBookPro 上帮我查一下配置",
      requestId: "req-ctx-2",
      source: localSource,
    });
    const turnC = await appendWrittenUserEntry(convCtx, {
      text: "顺便也检查下构建产物",
      requestId: "req-ctx-3",
      source: localSource,
    });
    // Turn A (before turnBLater) must NOT see future turnBLater's "MacBookPro" mention -> proposing envId="macbook" hits conflict!
    await expect(
      ticketDispatch.dispatchTicketForModel(
        {
          commandId: "cmd-ctx-turn-a",
          title: "Run unit tests",
          goal: "Run unit tests",
          scope: "Tests",
          envId: "macbook",
          originTurn: { conversationId: convCtxId, inputEntryIds: [turnA] },
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "source_device_conflict", status: 409 });
    // Turn C (after turnBLater) DOES see prior turnBLater's "MacBookPro" mention -> proposing envId="macbook" is contextually authorized!
    const fromTurnC = await ticketDispatch.dispatchTicketForModel(
      {
        commandId: "cmd-ctx-turn-c",
        title: "Check build artifacts",
        goal: "Check build artifacts",
        scope: "Artifacts",
        envId: "macbook",
        originTurn: { conversationId: convCtxId, inputEntryIds: [turnC] },
      },
      BACKGROUND_CONTEXT,
    );
    expect(turnBLater).toBeGreaterThan(turnA);
    expect(fromTurnC.ticket.envId).toBe("macbook");
  });

  it("enforces recovery guards and automatic-stop guards across dispatch, steer, stop, and close with originTurn", async () => {
    const { hub, ticketDispatch, ticketControl } = await createProvenanceFixture();

    const conv = hub.rootConversation;
    const convId = Number(conv.id);

    // Seed two tickets: one failed ticket in active recovery, one running ticket
    const first = await ticketDispatch.dispatchTicket(
      {
        commandId: "cmd-seed-failed",
        title: "Seed failed task",
        goal: "Do task 1",
        scope: "Scope 1",
        originConversationId: convId,
      },
      BACKGROUND_CONTEXT,
    );
    const second = await ticketDispatch.dispatchTicket(
      {
        commandId: "cmd-seed-other",
        title: "Seed other task",
        goal: "Do task 2",
        scope: "Scope 2",
        originConversationId: convId,
      },
      BACKGROUND_CONTEXT,
    );

    const startedAt = Date.now();
    await hub.harness.commit(async (tx) => {
      const state = await tx.doc(KuloStateDoc) as KuloDurableState;
      const failed = state.tickets[first.id]!;
      failed.status = "failed";
      failed.recovery = {
        state: "recovering",
        attempts: 0,
        startedAt,
        deadlineAt: startedAt + 600_000,
        nextAttemptAt: startedAt,
        rootTicketId: failed.id,
      };
    }, BACKGROUND_CONTEXT);

    // Append a WorkerRecoveryEntry as the turn's control input
    const beforeRec = await conv.entries({}, 1, undefined, BACKGROUND_CONTEXT);
    const prevMax = beforeRec.items[0] ? Number(beforeRec.items[0].id) : 0;
    await conv.submit(
      {
        type: "write",
        requestId: "req-recovery-turn",
        entry: {
          kind: WorkerRecoveryEntry.kind,
          data: {
            ticketId: first.id,
            rootTicketId: first.id,
            startedAt,
            attempt: 0,
            runEpoch: 1,
          },
          model: [{ role: "user", content: "[KULO_WORKER_RECOVERY]", timestamp: Date.now() }],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const recPage = await conv.entries({ minEntryId: (prevMax + 1) as EntryId }, 10, undefined, BACKGROUND_CONTEXT);
    const recEntry = recPage.items.find((entry) => WorkerRecoveryEntry.is(entry));
    expect(recEntry).toBeDefined();
    const recoveryOriginTurn = { conversationId: convId, inputEntryIds: [Number(recEntry!.id)] };

    // 1. Dispatch during recovery cannot create scheduled tasks
    await expect(
      ticketDispatch.dispatchTicketForModel(
        {
          commandId: "cmd-rec-schedule",
          title: "Scheduled replacement",
          goal: "Retry later",
          scope: "Scope 1",
          executeAt: new Date(Date.now() + 3600_000).toISOString(),
          supersedes: [{ ticketId: first.id, reason: "retry" }],
          originTurn: recoveryOriginTurn,
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "recovery_schedule_denied", status: 403 });

    // 2. Dispatch during recovery must supersede the failed ticket
    await expect(
      ticketDispatch.dispatchTicketForModel(
        {
          commandId: "cmd-rec-nosupersede",
          title: "Unlinked task",
          goal: "Do something else",
          scope: "Scope 1",
          originTurn: recoveryOriginTurn,
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow(/替代方案必须关联原任务/);

    // 3. Stop during recovery is denied
    await expect(
      ticketControl.stopTicket(
        first.id,
        "Stop failed ticket",
        BACKGROUND_CONTEXT,
        "cmd-rec-stop",
        { originTurn: recoveryOriginTurn },
      ),
    ).rejects.toMatchObject({ code: "recovery_stop_denied", status: 409 });

    // 4. Close during recovery cannot abandon the failed ticket
    await expect(
      ticketControl.closeTicket(
        {
          commandId: "cmd-rec-close",
          ticketId: first.id,
          kind: "abandoned",
          reason: "give up",
          originTurn: recoveryOriginTurn,
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow(/未解决的失败不能在自动恢复中忽略/);

    // 5. Steer during recovery cannot target a different ticket
    await expect(
      ticketControl.steerTicket(
        {
          commandId: "cmd-rec-steer-other",
          ticketId: second.id,
          text: "Continue other ticket",
          originTurn: recoveryOriginTurn,
        },
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow(/自动恢复只能推进当前失败任务/);

    // 6. Automatic CoordinatorEventEntry turn cannot stop a ticket, whereas a newer explicit user entry in the same turn can
    const beforeAuto = await conv.entries({}, 1, undefined, BACKGROUND_CONTEXT);
    const prevAutoMax = beforeAuto.items[0] ? Number(beforeAuto.items[0].id) : 0;
    await conv.submit(
      {
        type: "write",
        requestId: "req-auto-wake",
        entry: {
          kind: CoordinatorEventEntry.kind,
          data: {
            eventKind: "assistant_proactive_wake",
            wakeId: "wake-1",
            createdAt: Date.now(),
          },
          model: [{ role: "user", content: "[KULO_PROACTIVE_WAKE]", timestamp: Date.now() }],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const autoPage = await conv.entries({ minEntryId: (prevAutoMax + 1) as EntryId }, 10, undefined, BACKGROUND_CONTEXT);
    const autoEntry = autoPage.items.find((entry) => CoordinatorEventEntry.is(entry));
    expect(autoEntry).toBeDefined();
    const autoEntryId = Number(autoEntry!.id);

    await expect(
      ticketControl.stopTicket(
        second.id,
        "Autonomous stop attempt",
        BACKGROUND_CONTEXT,
        "cmd-auto-stop",
        { originTurn: { conversationId: convId, inputEntryIds: [autoEntryId] } },
      ),
    ).rejects.toMatchObject({ code: "automatic_stop_denied", status: 409 });

    const userStopEntryId = await appendWrittenUserEntry(conv, {
      text: "停掉这个任务吧",
      requestId: "req-user-stop",
    });
    const stopped = await ticketControl.stopTicket(
      second.id,
      "User asked to stop",
      BACKGROUND_CONTEXT,
      "cmd-user-stop-ok",
      { originTurn: { conversationId: convId, inputEntryIds: [autoEntryId, userStopEntryId] } },
    );
    expect(stopped.status).toBe("stopped");
  });
});
