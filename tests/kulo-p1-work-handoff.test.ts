import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  AssistantEntry, createRegistry, Harness, MemoryStorage,
  type Conversation, type EntryId, type JsonObject,
} from "@earendil-works/pi-durable";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import * as P from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { AssistantDoc, ensureAssistantState } from "../packages/hub/src/assistant-state.js";
import { visibleAssistantTickets } from "../packages/hub/src/assistant-ticket-access.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { extractEntryTextAndRole } from "../packages/hub/src/memory-flush.js";
import { PersonalityDoc } from "../packages/hub/src/personality-doc.js";
import {
  admitProactiveDeliveryInTx, confirmProactiveNotificationInTx, enqueuePrivateAttachNext,
  findSafeTurnUserInsertionIndex, ProactiveDeliveryDoc, proactiveDeliveryKey, publicationRef,
  settleProactiveDeliveryInTx,
} from "../packages/hub/src/proactive-delivery.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import {
  evaluateCrossAgentWorkAuthority, resolveScheduleCallerFromState, validateExplicitWorkTransfer,
  type CrossAgentWorkCaller,
} from "../packages/hub/src/schedule-authority.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, ensureDefaultRootTopic, KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { assertTicketOperationInTx } from "../packages/hub/src/ticket-review.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "../packages/hub/src/ui-cards.js";
import { createGoalInTx, recordWorkCommitmentInTx, WorkContinuityDoc } from "../packages/hub/src/work-continuity.js";
import {
  consumeDeferredMailboxInTx, executeWorkHandoff, executeWorkHandoffInTx,
  getWorkAuthorityGrantInTx, isMaintenanceRecordDigested, reconcilePendingOwnerWakes,
  selectPendingDeferredMailbox, transferWorkAuthority, transferWorkAuthorityInTx, WorkHandoffDoc,
} from "../packages/hub/src/work-handoff.js";
import { memberWorkStatus } from "../packages/hub/src/workspace-work-status.js";
import { createFakeAcpPipe, callMcpJsonRpc, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { makeEnvDescriptor, makeUiFormCard } from "./helpers/domain-fixtures.js";
import { collectContextTools, contentText, createHubFixture, sendAndWait, textTurn as txt, toolTurn } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, waitFor } from "./helpers/temp-env.js";

const idFn = (t: string) => t;
const reg = <T extends { close: () => unknown }>(x: T): T => (registerCleanup(() => x.close()), x);
const ORIG_SET_MB_HANDLER = EnvManager.prototype.setMainBrainToolHandler;

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_ENV_TOKENS: "" });
});
afterEach(() => vi.restoreAllMocks());

async function appendRealUserEntry(conv: Conversation, text: string, reqId: string, at = Date.now()): Promise<number> {
  const sub = await conv.submit({
    type: "write", requestId: reqId,
    entry: {
      kind: KuloUserEntry.kind,
      data: { kuloContentVersion: 1, text, attachments: [], requestId: reqId, createdAt: at },
      model: [{ role: "user", content: text, timestamp: at }],
    } as never,
  }, BG);
  return Number(((await sub.wait(BG)) as { entry?: EntryId }).entry);
}

async function appendRealPublicationEntry(conv: Conversation, text: string, partId: string, at = Date.now()): Promise<number> {
  const sub = await conv.submit({
    type: "write", requestId: `pub:${partId}`,
    entry: {
      kind: ContentPublicationEntry.kind,
      data: { parts: [{ type: "markdown", partId, text }], fallbackText: text, createdAt: at } as unknown as ContentPublicationData & JsonObject,
    } as never,
  }, BG);
  return Number(((await sub.wait(BG)) as { entry?: EntryId }).entry);
}

async function openBareHarness() {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
  registerCleanup(() => harness.close(BG));
  const rootConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
  const coderConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
  const designerConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
  const rootCid = Number(rootConv.id);
  const coderCid = Number(coderConv.id);
  const designerCid = Number(designerConv.id);
  await harness.commit(async (tx) => {
    const st = await tx.doc(KuloStateDoc);
    ensureDefaultRootTopic(st);
    st.topics!.root!.conversationId = rootCid;
    st.conversationToTopic = {
      [String(rootCid)]: "root",
      [String(coderCid)]: "t-coder",
      [String(designerCid)]: "t-designer",
    };
    st.workspaceAgents = {
      coder: {
        id: "coder", name: "Coder", topicId: "t-coder", instructions: "", memory: "", revision: 1,
        assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
      },
      designer: {
        id: "designer", name: "Designer", topicId: "t-designer", instructions: "", memory: "", revision: 1,
        assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
      },
    };
    st.topics!["t-coder"] = {
      id: "t-coder", title: "与 Coder 对话", conversationId: coderCid, createdAt: 100, updatedAt: 100,
      collaboration: { kind: "direct", members: ["coder"], revision: 1 },
    };
    st.topics!["t-designer"] = {
      id: "t-designer", title: "与 Designer 对话", conversationId: designerCid, createdAt: 100, updatedAt: 100,
      collaboration: { kind: "direct", members: ["designer"], revision: 1 },
    };
    const asst = await tx.doc(AssistantDoc);
    ensureAssistantState(asst);
  }, BG);
  return { harness, rootConv, coderConv, designerConv, rootCid, coderCid, designerCid };
}

async function openTriEngineHub(opts: {
  onApiTurn?: (req: TranscriptContext, callIndex: number) => ReturnType<typeof txt>;
  onAcpTurn: (turn: FakeAcpTurnContext, turnIndex: number) => void | Promise<void>;
}) {
  let apiCalls = 0, acpTurns = 0, mbHandler: MainBrainToolHandler | undefined;
  vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler").mockImplementation(function (this: EnvManager, h) {
    mbHandler = h;
    ORIG_SET_MB_HANDLER.call(this, h);
  });
  const seenApiRequests: TranscriptContext[] = [];
  const agyModels = [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"], effortCapability: "supported" as const, isDefault: true }];
  const piModels = [{ id: "anthropic/claude-sonnet-4", name: "Pi Sonnet 4", efforts: ["low", "medium", "high"], effortCapability: "supported" as const, isDefault: true }];
  const externalClients: Record<string, P.ExternalClientConnection> = {
    "antigravity:local": {
      id: "antigravity:local", kind: "antigravity", envId: "local", label: "Antigravity @ Local",
      executable: process.execPath, verifiedAt: Date.now(), updatedAt: Date.now(), models: agyModels,
    },
    "pi:local": {
      id: "pi:local", kind: "pi", envId: "local", label: "Pi @ Local",
      executable: process.execPath, verifiedAt: Date.now(), updatedAt: Date.now(), models: piModels,
    },
  };
  const fx = await createHubFixture({
    prefix: "kulo-p1b-handoff-", provider: "openai", modelId: "hub-model", config: { model: { apiKey: "" } },
    respond: (req) => (seenApiRequests.push(req), opts.onApiTurn ? opts.onApiTurn(req, ++apiCalls) : txt(`api-reply-${++apiCalls}`)),
  });
  const { hub, localEnvRoot } = fx;
  await hub.harness.commit(async (tx) => {
    (await tx.doc(KuloSettingsDoc)).externalClients = structuredClone(externalClients);
  }, BG);

  const localEnv = makeEnvDescriptor({
    id: "local", name: "Local Mac", kind: "local", rootDir: localEnvRoot, online: true,
    platform: process.platform === "win32" ? "win32" : "darwin",
    capabilities: ["shell", "files", "worker-isolation", "trusted-host-v1", P.EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY],
  });
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => [structuredClone(localEnv)]);
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "local" ? structuredClone(localEnv) : undefined));

  const acp = createFakeAcpPipe({ onTurn: (turn) => opts.onAcpTurn(turn, ++acpTurns) });
  const extSvc = reg(new ExternalAgentService({
    envId: "local", rootDir: localEnvRoot,
    projectRegistry: new ProjectDirectoryRegistry({
      deviceId: "local", filePath: path.join(localEnvRoot, ".kulo-env/grants.json"), scratchRoot: path.join(localEnvRoot, "scratch"),
    }),
    mainBrainToolHandler: async (inv) => {
      if (!mbHandler) throw new Error("Missing mainBrainToolHandler");
      return mbHandler(inv);
    },
    pipeFactory: acp.pipeFactory,
  }));
  let piSessSeq = 0;
  const piRuns = new Map<string, P.ExternalAgentRunSnapshot>();
  const seenMainBrainPayloads: string[] = [];
  let lastMainBrainReq: Extract<P.ExternalAgentRequest, { operation: "run" }> | undefined;
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req, sig) => {
    if (req.operation === "run" && req.mainBrain) {
      lastMainBrainReq = req;
      seenMainBrainPayloads.push(JSON.stringify(req.mainBrain));
    }
    if (req.operation === "probe" && (req.binding.kind === "antigravity" || req.binding.kind === "pi")) {
      return {
        type: "detection",
        detection: {
          kind: req.binding.kind, installed: true, authenticated: true, executable: process.execPath,
          capabilities: { models: true, permissions: true, collaboration: true, resume: true, cancel: true, mainBrain: true, terminalEvidence: "native" },
          models: req.binding.kind === "pi" ? piModels : agyModels,
        },
      };
    }
    if (req.operation === "run" && req.binding.kind === "pi") {
      const sessionId = req.sessionId || `pi-sess-${++piSessSeq}`;
      const promptText = [req.mainBrain?.sessionSeed, req.mainBrain?.contextDelta, req.prompt].filter(Boolean).join("\n\n");
      acp.seenPrompts.push(promptText);
      const chunks: string[] = [];
      let stopReason = "end_turn";
      await opts.onAcpTurn({
        id: req.requestId, sessionId, promptText, promptBlocks: [{ type: "text", text: promptText }],
        isSteer: false, emitThought: () => {}, emitText: (t) => { chunks.push(t); },
        emitTool: () => {}, emitUpdate: () => {}, finish: (r) => { if (r) stopReason = r; }, onCancel: () => {},
      }, ++acpTurns);
      const text = chunks.join("");
      const snap: P.ExternalAgentRunSnapshot = {
        id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: "pi",
        state: stopReason === "cancelled" ? "cancelled" : "completed",
        text, events: text ? [{ sequence: 1, at: Date.now(), type: "message", text }] : [],
        permissions: [], nextSequence: text ? 2 : 1, sessionId,
      };
      piRuns.set(req.requestId, snap);
      return { type: "run", run: snap };
    }
    if (req.operation === "inspect" && piRuns.has(req.runId)) return { type: "run", run: piRuns.get(req.runId)! };
    return extSvc.request(req, sig);
  });

  const setBrainProvider = async (provider?: "acp:antigravity" | "acp:pi") => {
    const block = hub.getSettingsView().blocks.model;
    const mainBrain = provider
      ? {
          provider,
          clientId: provider === "acp:pi" ? "pi:local" : "antigravity:local",
          modelId: provider === "acp:pi" ? "anthropic/claude-sonnet-4" : "gemini-4-neon",
          thinkingLevel: "medium" as const,
        }
      : undefined;
    await hub.updateSettingsBlock("model", block.revision, {
      ...block.value,
      mainBrain,
    }, BG);
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const nextAsst: P.TopicAssistant = mainBrain
        ? { defaultModel: "", thinkingLevel: "medium", mainBrain }
        : { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "medium" };
      if (st.topics?.root) st.topics.root.assistant = structuredClone(nextAsst);
      if (st.workspaceAgents?.kulo) st.workspaceAgents.kulo.assistant = structuredClone(nextAsst);
    }, BG);
  };
  return {
    fx, hub, acp, seenApiRequests, seenMainBrainPayloads, setBrainProvider,
    getMainBrainHandler: () => mbHandler, getLastMainBrainReq: () => lastMainBrainReq,
  };
}

describe("P1-B Work Handoff, Cross-Agent Five-Power Authority & Tri-Engine Mailbox Continuity", () => {
  it("1. Four-tier handoff: record preserves owed & prevents re-flow, attach_next stays private, wake_owner handles Kulo vs Member dual scenarios, deliver arbitrates tracks", async () => {
    const { harness, rootConv, rootCid, coderCid } = await openBareHarness();
    const now = 1_760_000_000_000;

    // Pre-admit an `owed` requested ProactiveDeliveryRecord.
    const owedKey = proactiveDeliveryKey("wake-owed-1", "root", 1);
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-owed-1", target: "root", conversationId: rootCid, generation: 1,
        track: "requested", situationId: "sit-1", situationKey: "sit:migration-report",
        sourceApp: "lark:default", sourceLabel: "飞书", title: "迁移报告待交付", summary: "用户要求完成后交付",
        ruleIds: ["rule-1"], requestId: "req-owed-1", deliveryStatus: "owed",
        createdAt: now, updatedAt: now,
      });
    }, BG);

    // (a) `record`: writes bounded <= 128 maintenanceLog, NEVER clears existing `owed`, and suppresses unrequested re-flow.
    const recRes = await executeWorkHandoff(harness, {
      disposition: "record", key: "sit:migration-report", deliveryKey: owedKey,
      summary: "静默消化阶段性心跳检查", now: now + 100,
    }, BG);
    expect(recRes.disposition).toBe("record");
    expect(recRes.preservedOwedKeys).toContain(owedKey);

    await harness.commit(async (tx) => {
      for (let i = 0; i < 135; i++) {
        await executeWorkHandoffInTx(tx, {
          disposition: "record", id: `m-${i}`, key: `digested-key-${i}`, summary: `item-${i}`, now: now + 200 + i,
        });
      }
    }, BG);
    const afterRecordDelivery = await harness.snapshot(ProactiveDeliveryDoc, BG);
    expect(afterRecordDelivery?.records[owedKey]?.deliveryStatus).toBe("owed");
    expect(afterRecordDelivery?.records[owedKey]?.matterObligationPreserved).toBe(true);

    const handoffAfterRecord = await harness.snapshot(WorkHandoffDoc, BG);
    expect(handoffAfterRecord?.maintenanceLog.length).toBe(128);
    expect(isMaintenanceRecordDigested(handoffAfterRecord, "digested-key-130")).toBe(true);

    // Digested `record` key must NOT re-flow into an unrequested proactive interruption candidate!
    const reflowUnrequested = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "digested-key-130", track: "unrequested",
      summary: "不应二次回流的主动打扰", now: now + 500,
    }, BG);
    expect(reflowUnrequested.suppressedAsDigested).toBe(true);
    expect(reflowUnrequested.deliveryRecord).toBeUndefined();

    // (b) `attach_next`: strictly bound to projectScope, ZERO ContentPublicationEntry, ZERO memory pollution, ZERO cursor bump.
    await harness.commit(async (tx) => {
      const mb = await tx.doc(MainBrainStateDoc);
      mb.watermarks = { [String(rootCid)]: { syncedThroughEntryId: 12 } };
    }, BG);
    const attachRes = await executeWorkHandoff(harness, {
      disposition: "attach_next", key: "note-proj-a", conversationId: rootCid, topicId: "root",
      projectScope: "proj:alpha", deliveryKey: owedKey, summary: "顺带提示：附件草稿已核对", now: now + 600,
    }, BG);
    expect(attachRes.attachedItem?.projectScope).toBe("proj:alpha");
    const rootEntriesAfterAttach = (await rootConv.entries({ order: "ascending" }, 50, undefined, BG)).items;
    expect(rootEntriesAfterAttach.some((e) => ContentPublicationEntry.is(e))).toBe(false);
    expect(rootEntriesAfterAttach.map((e) => extractEntryTextAndRole(e, idFn)).filter(Boolean)).toEqual([]);
    expect((await harness.snapshot(MainBrainStateDoc, BG))?.watermarks?.[String(rootCid)]?.syncedThroughEntryId).toBe(12);
    expect((await harness.snapshot(BuiltinMemoryDoc, BG))?.preferences).toBeUndefined();
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[owedKey]?.deliveryStatus).toBe("owed");

    // (c) `wake_owner` Scenario 1 (`ownerId === "kulo"`): calls backstage hook ONLY, writes ZERO root chat messages, preserves `owed`!
    const kuloBackstageEvents: unknown[] = [];
    const rootCountBeforeKuloWake = (await rootConv.entries({ order: "ascending" }, 50, undefined, BG)).items.length;
    const kuloWakeRes = await executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "goal-step-1", ownerId: "kulo", deliveryKey: owedKey,
      summary: "推进 Goal 第二阶段补证", priority: true, now: now + 700,
      onKuloBackstageWake: (ev) => { kuloBackstageEvents.push(ev); },
    }, BG);
    expect(kuloWakeRes).toMatchObject({ disposition: "wake_owner", wakeMode: "kulo_backstage", woke: true });
    expect(kuloBackstageEvents).toHaveLength(1);
    const rootCountAfterKuloWake = (await rootConv.entries({ order: "ascending" }, 50, undefined, BG)).items.length;
    expect(rootCountAfterKuloWake).toBe(rootCountBeforeKuloWake);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[owedKey]?.deliveryStatus).toBe("owed");

    // (d) `wake_owner` Scenario 2 (`ownerId !== "kulo"`): enforces schedule-authority.ts, splits priority true vs false, blocks ping-pong.
    const liveRootCaller: CrossAgentWorkCaller = {
      conversationId: rootCid, topicId: "root", callerId: "kulo",
      isWorker: false, isManagement: false, isAutomaticTurn: false,
    };
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "unauth-wake", ownerId: "coder", targetKey: "ticket:T-priv",
      caller: liveRootCaller, priority: true, summary: "越权唤醒无授权私聊成员",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Explicitly grant Kulo `supervisor` ("帮我盯") on real `ticket:T-coder-1` in a live user turn with real user entry.
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-coder-1"] = {
        id: "T-coder-1", commandId: "cmd-c1", title: "数据库迁移", goal: "迁移", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 91, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: coderCid, createdAt: now, updatedAt: now,
      };
    }, BG);
    const supEntryId1 = await appendRealUserEntry(rootConv, "@Kulo 这个迁移任务帮我盯一下", "sup-t1-entry", now + 790);
    const supGrant = await transferWorkAuthority(harness, {
      caller: liveRootCaller, targetKey: "ticket:T-coder-1", kind: "ticket", topicId: "t-coder",
      initialOwnerId: "coder", mode: "supervisor", targetAgentId: "kulo",
      userText: "@Kulo 这个迁移任务帮我盯一下", grantedByEntryId: supEntryId1, now: now + 800,
    }, BG);
    expect(supGrant.ownerId).toBe("coder");
    expect(supGrant.supervisors).toContain("kulo");

    // `priority: true` -> returns immediate async wake instruction without queueing deferredMailbox.
    const immediateWakes: unknown[] = [];
    const prioRes = await executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "coder-blocker-1", ownerId: "coder", targetKey: "ticket:T-coder-1",
      caller: { ...liveRootCaller, isAutomaticTurn: true }, priority: true,
      summary: "上游 schema 变更导致阻塞，需调整参数", now: now + 900,
      onMemberImmediateWake: (inst) => { immediateWakes.push(inst); },
    }, BG);
    expect(prioRes.wakeMode).toBe("member_immediate");
    expect(prioRes.woke).toBe(true);
    expect(prioRes.wakeInstruction?.targetAgentId).toBe("coder");
    expect(immediateWakes).toHaveLength(1);
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.deferredMailbox[String(coderCid)]).toBeUndefined();

    // `priority: false` -> zero immediate wake, bounded <= 8 per-conversation deferredMailbox.
    for (let i = 0; i < 10; i++) {
      const fyiRes = await executeWorkHandoff(harness, {
        disposition: "wake_owner", id: `fyi-${i}`, key: `coder-fyi-${i}`, ownerId: "coder", targetKey: "ticket:T-coder-1",
        caller: { ...liveRootCaller, isAutomaticTurn: true }, priority: false,
        summary: `低优状态同步 #${i}`, now: now + 1_000 + i,
      }, BG);
      expect(fyiRes.wakeMode).toBe("member_deferred");
      expect(fyiRes.woke).toBe(false);
      expect(fyiRes.wakeInstruction).toBeUndefined();
    }
    const snapMailboxDoc = await harness.snapshot(WorkHandoffDoc, BG);
    const coderMailbox = snapMailboxDoc?.deferredMailbox[String(coderCid)] ?? [];
    expect(coderMailbox).toHaveLength(8);
    expect(coderMailbox.map((m) => m.id)).toEqual(["fyi-2", "fyi-3", "fyi-4", "fyi-5", "fyi-6", "fyi-7", "fyi-8", "fyi-9"]);
    expect(selectPendingDeferredMailbox(snapMailboxDoc, coderCid, null, idFn, "coder").ids).toHaveLength(8);

    // Anti-ping-pong: mailbox consumption receipt NEVER triggers reverse wake or re-enqueue.
    const pingPongRes = await executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "ack-1", ownerId: "kulo",
      sourceKind: "deferred_mailbox_consumption", isMailboxAck: true,
      summary: "已收到 mailbox", onKuloBackstageWake: () => { throw new Error("Must never ping-pong!"); },
    }, BG);
    expect(pingPongRes).toEqual({ disposition: "wake_owner", wakeMode: "suppressed_ping_pong", woke: false });

    // (e) `deliver`: delegates to `admitProactiveDeliveryInTx`, keeping `owed` for requested deliveries.
    const delivRes = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "req-deliver-2", wakeId: "wake-2", target: "root",
      requested: true, title: "核验通过报告", summary: "数据库压测通过，草稿已就绪", now: now + 2_000,
    }, BG);
    expect(delivRes.deliveryRecord?.track).toBe("requested");
    expect(delivRes.deliveryRecord?.deliveryStatus).toBe("owed");
  });

  it("2. Tri-engine safe deferredMailbox foreground injection: built-in pi-durable preserves toolCall->toolResult adjacency & CAS, external agy/pi preserves syncedThroughEntryId & 64 consumedPublicationRefs", async () => {
    let toolSteps = 0;
    const { hub, acp, seenApiRequests, seenMainBrainPayloads, setBrainProvider } = await openTriEngineHub({
      onApiTurn: (req) => {
        if (collectContextTools(req).size === 0) return txt('{"title":"状态检查"}');
        // Trigger a real 2-step toolCall -> toolResult loop inside built-in `pi-durable`!
        if (toolSteps === 0) {
          toolSteps = 1;
          return toolTurn("kulo_status", { action: "status" });
        }
        if (toolSteps === 1) {
          toolSteps = 2;
          return toolTurn("kulo_history_search", { query: "接口" });
        }
        return txt("内置成员已完成多步工具调用并整合低优状态更新");
      },
      onAcpTurn: (turn, idx) => {
        turn.emitText(`external-brain-reply-${idx}`);
        turn.finish("end_turn");
      },
    });

    // --- Part A: Built-in `pi-durable` member chat with multi-step `assistant(toolCall) -> toolResult` ---
    const coder = await hub.collaboration.saveAgent({
      name: "Coder",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
      instructions: "", memory: "",
    });
    const coderTopic = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![coder.topicId]!;
    const coderCid = coderTopic.conversationId;
    const liveKuloCaller: CrossAgentWorkCaller = {
      conversationId: Number(hub.rootConversation.id), topicId: "root", callerId: "kulo",
      isWorker: false, isManagement: false, isAutomaticTurn: false,
    };
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["coder-task"] = {
        id: "coder-task", commandId: "cmd-ct", title: "接口实现", goal: "接口", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 92, runEpoch: 1,
        originTopicId: coder.topicId, originConversationId: coderCid, createdAt: Date.now(), updatedAt: Date.now(),
      };
    }, BG);
    const supEntryBuiltin = await appendRealUserEntry(hub.rootConversation, "帮我盯着 Coder 的任务", "sup-builtin-entry");
    await transferWorkAuthority(hub.harness, {
      caller: liveKuloCaller, targetKey: "ticket:coder-task", kind: "ticket", topicId: coder.topicId,
      initialOwnerId: coder.id, mode: "supervisor", targetAgentId: "kulo",
      userText: "帮我盯着 Coder 的任务", grantedByEntryId: supEntryBuiltin,
    }, BG);

    // Enqueue one matching unscoped mailbox item + one cross-project item that MUST NOT inject or be consumed.
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", id: "mbx-builtin-ok", key: "sync-ok", ownerId: coder.id, targetKey: "ticket:coder-task",
      caller: liveKuloCaller, priority: false, projectScope: null,
      summary: "设计侧已冻结接口字段 v2",
    }, BG);
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", id: "mbx-other-proj", key: "sync-other", ownerId: coder.id, targetKey: "ticket:coder-task",
      caller: liveKuloCaller, priority: false, projectScope: "proj:isolated-other",
      summary: "跨项目隔离机密同步",
    }, BG);

    seenApiRequests.length = 0;
    await sendAndWait(hub, "请读取检查文件并告诉我进展", { topicId: coder.topicId });
    await waitFor(async () => !(await hub.getTopicView(coder.topicId, BG)).live.busy, 5_000);
    const chatApiRequests = seenApiRequests.filter((r) => collectContextTools(r).size > 0);
    expect(chatApiRequests.length).toBeGreaterThanOrEqual(3);

    // Verify across EVERY step of the multi-step tool loop:
    // 1. `<kulo_deferred_updates>` was injected with matching scope only (never `proj:isolated-other`).
    // 2. Every `assistant(toolCall)` message is IMMEDIATELY followed by `role === "toolResult"`!
    let sawDeferredBlock = false;
    for (const req of chatApiRequests) {
      const fullDump = JSON.stringify(req.messages);
      expect(fullDump).not.toContain("跨项目隔离机密同步");
      if (fullDump.includes("<kulo_deferred_updates>")) sawDeferredBlock = true;
      for (let i = 0; i < req.messages.length; i++) {
        const msg = req.messages[i]!;
        const hasToolCall = msg.role === "assistant" && Array.isArray(msg.content)
          && msg.content.some((b) => b && typeof b === "object" && "type" in b && b.type === "toolCall");
        if (hasToolCall) {
          expect(req.messages[i + 1]?.role).toBe("toolResult");
          expect(contentText((req.messages[i + 1] as { content?: unknown })?.content)).not.toContain("<kulo_deferred_updates>");
        }
      }
    }
    expect(sawDeferredBlock).toBe(true);
    // Also verify pure boundary guard rejects synthetic mid-tool user message after assistant(toolCall).
    expect(findSafeTurnUserInsertionIndex([
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: {} }] },
      { role: "user", content: "mid-tool-illegal" },
    ])).toBeNull();

    // Verify CAS consumption after committedAnswer: `mbx-builtin-ok` consumed, `mbx-other-proj` preserved, and revision mismatch protected!
    const afterBuiltinDoc = await hub.harness.snapshot(WorkHandoffDoc, BG);
    expect(afterBuiltinDoc?.deferredMailbox[String(coderCid)]?.map((m) => m.id)).toEqual(["mbx-other-proj"]);
    const staleCasRemoved = await hub.harness.commit((tx) =>
      consumeDeferredMailboxInTx(tx, coderCid, [{ id: "mbx-other-proj", revision: 999_999, projectScope: "proj:isolated-other" }]), BG);
    expect(staleCasRemoved).toBe(0);
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.deferredMailbox[String(coderCid)]).toHaveLength(1);

    // --- Part B: External `acp:antigravity` & `acp:pi` injection without advancing `syncedThroughEntryId` or evicting 64 `consumedPublicationRefs` ---
    const rootCid = Number(hub.rootConversation.id);
    const full64PubRefs = Array.from({ length: 64 }, (_, i) => `pub:${rootCid}:${i + 1}`);

    for (const [idx, provider] of (["acp:antigravity", "acp:pi"] as const).entries()) {
      await setBrainProvider(provider);
      const mbxId = `mbx-ext-${idx}`;
      const markerText = `外部底座低优同步-${provider}`;
      const preBaselineWatermark = await hub.harness.commit(async (tx) => {
        const mb = await tx.doc(MainBrainStateDoc);
        const prevSynced = mb.watermarks?.[String(rootCid)]?.syncedThroughEntryId ?? 40;
        mb.watermarks = {
          ...(mb.watermarks ?? {}),
          [String(rootCid)]: {
            syncedThroughEntryId: prevSynced,
            consumedPublicationThroughEntryId: 64,
            consumedPublicationRefs: [...full64PubRefs],
          },
        };
        if (mb.sessions[String(rootCid)]) {
          mb.sessions[String(rootCid)]!.consumedPublicationRefs = [...full64PubRefs];
          mb.sessions[String(rootCid)]!.consumedPublicationThroughEntryId = 64;
        }
        const doc = await tx.doc(WorkHandoffDoc);
        doc.mailboxSeq = (doc.mailboxSeq ?? 0) + 1;
        doc.deferredMailbox[String(rootCid)] = [{
          id: mbxId, revision: doc.mailboxSeq, targetAgentId: "kulo", conversationId: rootCid,
          topicId: "root", projectScope: null, fromAgentId: coder.id, summary: markerText, createdAt: Date.now(),
        }];
        return prevSynced;
      }, BG);

      // Enqueueing into deferredMailbox must NOT advance syncedThroughEntryId while idle!
      expect((await hub.harness.snapshot(MainBrainStateDoc, BG))?.watermarks?.[String(rootCid)]?.syncedThroughEntryId).toBe(preBaselineWatermark);

      const promptsBefore = acp.seenPrompts.length;
      const payloadsBefore = seenMainBrainPayloads.length;
      await sendAndWait(hub, `继续推进工作 (${provider})`, { topicId: "root" });
      await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);

      const latestPrompt = acp.seenPrompts.slice(promptsBefore).join("\n");
      expect(latestPrompt).toContain("<kulo_deferred_updates>");
      expect(latestPrompt).toContain(markerText);

      // Mailbox item must be CAS-consumed after commit.
      expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.deferredMailbox[String(rootCid)]).toBeUndefined();

      // CRITICAL: None of the 64 real `pub:...` deduplication entries may be evicted by mailbox IDs!
      const mbAfter = await hub.harness.snapshot(MainBrainStateDoc, BG);
      const refsAfter = mbAfter?.sessions?.[String(rootCid)]?.consumedPublicationRefs
        ?? mbAfter?.watermarks?.[String(rootCid)]?.consumedPublicationRefs ?? [];
      expect(refsAfter).toHaveLength(64);
      expect(refsAfter).toEqual(full64PubRefs);
      expect(refsAfter.some((r) => r.includes("mbx-"))).toBe(false);

      // Enqueueing a subsequent background mailbox item after the turn must NEVER bump syncedThroughEntryId!
      const syncedAfterUserTurn = mbAfter?.sessions?.[String(rootCid)]?.syncedThroughEntryId;
      expect(typeof syncedAfterUserTurn).toBe("number");
      await hub.harness.commit(async (tx) => {
        const doc = await tx.doc(WorkHandoffDoc);
        doc.deferredMailbox[String(rootCid)] = [{
          id: `${mbxId}-idle`, revision: 99, targetAgentId: "kulo", conversationId: rootCid,
          topicId: "root", projectScope: null, fromAgentId: coder.id, summary: "idle-fyi", createdAt: Date.now(),
        }];
      }, BG);
      expect((await hub.harness.snapshot(MainBrainStateDoc, BG))?.sessions?.[String(rootCid)]?.syncedThroughEntryId).toBe(syncedAfterUserTurn);
      await hub.harness.commit(async (tx) => {
        delete (await tx.doc(WorkHandoffDoc)).deferredMailbox[String(rootCid)];
      }, BG);
    }

    // --- Part C (Gate 2 MF-2): External ACP (`acp:antigravity` & `acp:pi`) strips `forgottenTerms` tombstones from `proactive-preferences.md`! ---
    const curPrefs = await hub.identityFiles.read("proactive-preferences.md");
    await hub.identityFiles.saveProactivePreferences({
      expected: curPrefs.version,
      content: "# 主动提醒偏好\n- 22:30 到 08:00 静默免打扰\n- 关于「秘密代号朱雀」以后别提醒\n",
      summary: "写入主动偏好",
    });
    await hub.personality.forgetFromRelationship("秘密代号朱雀", "用户要求遗忘");
    for (const provider of ["acp:antigravity", "acp:pi"] as const) {
      await setBrainProvider(provider);
      const beforeIdx = seenMainBrainPayloads.length;
      await sendAndWait(hub, `核对主动偏好墓碑过滤 (${provider})`, { topicId: "root" });
      await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
      const payload = seenMainBrainPayloads.slice(beforeIdx).join("\n");
      expect(payload).toContain("22:30 到 08:00");
      expect(payload).not.toContain("秘密代号朱雀");
    }
  });

  it("3. Counterexample #14, generic root work queries without member regex, and supervisor vs owner explicit transfer with 403 guards", async () => {
    const { harness, rootConv, coderConv, rootCid, coderCid, designerCid } = await openBareHarness();
    const sharedConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const sharedCid = Number(sharedConv.id);
    const now = 1_760_100_000_000;

    // User discusses top-secret HR & unpublished project conclusion in Coder's 1:1 direct chat.
    await (await coderConv.submit({
      type: "write", requestId: "coder-priv-msg-1",
      entry: {
        kind: KuloUserEntry.kind,
        data: { kuloContentVersion: 1, text: "私聊定稿：Q4 人事调整涉王五，未公开代号 Project-Obsidian 暂缓立项。", attachments: [], requestId: "coder-priv-msg-1", createdAt: now },
        model: [{ role: "user", content: "私聊定稿：Q4 人事调整涉王五，未公开代号 Project-Obsidian 暂缓立项。", timestamp: now }],
      } as never,
    }, BG)).wait(BG);

    // Populate projects, forgottenTerms, and 5 distinct tickets across trust boundaries:
    // T-priv-hr: Coder's un-transferred private self-ticket -> MUST NEVER LEAK!
    // T-kulo-del: Kulo's own delegated ticket -> MUST APPEAR!
    // T-sup-des: Designer's private ticket explicitly transferred to Kulo as `supervisor` ("帮我盯") -> MUST APPEAR!
    // T-proj-shared: Ticket bound to shared project `proj-shared` (where Kulo is in a shared project topic) -> MUST APPEAR in live turn, BLOCKED in automatic turn!
    // T-forgotten: Ticket containing tombstoned `forgottenTerms` -> MUST BE FILTERED OUT!
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const projDoc = await tx.doc(KuloProjectsDoc);
      projDoc.projects["proj-shared"] = {
        id: "proj-shared", name: "共享网关项目", deviceId: "local", workspaceDir: "/shared", directoryId: "dir-shared",
        revision: 1, grantRevision: 1, notes: "", createdAt: now, updatedAt: now,
      };
      projDoc.projects["proj-coder-secret"] = {
        id: "proj-coder-secret", name: "私密项目", deviceId: "local", workspaceDir: "/secret", directoryId: "dir-secret",
        revision: 1, grantRevision: 1, notes: "", createdAt: now, updatedAt: now,
      };
      // Shared group topic gives Kulo legitimate access to `proj-shared`, while `proj-coder-secret` is ONLY on `t-coder`!
      st.topics!["t-shared-team"] = {
        id: "t-shared-team", title: "网关项目组", conversationId: sharedCid, projectId: "proj-shared",
        createdAt: now, updatedAt: now, collaboration: { kind: "topic", members: ["kulo", "coder"], revision: 1 },
      };
      st.conversationToTopic![String(sharedCid)] = "t-shared-team";
      st.topics!["t-coder"]!.projectId = "proj-coder-secret";

      const personal = await tx.doc(PersonalityDoc);
      personal.forgottenTerms = [{ term: "废弃代号麒麟", normalized: "废弃代号麒麟", addedAt: now }];

      const baseTicket = {
        commandId: "cmd", role: "coder", scope: "read", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 90, runEpoch: 1, createdAt: now,
      };
      st.tickets["T-priv-hr"] = {
        ...baseTicket, id: "T-priv-hr", title: "人事名单与 Project-Obsidian 评估", goal: "保密评估",
        status: "running", updatedAt: now + 50, originTopicId: "t-coder", originConversationId: coderCid,
        projectId: "proj-coder-secret", originProjectId: "proj-coder-secret", directoryId: "dir-secret", grantRevision: 1,
        memberExecution: {
          version: 1, memberId: "coder", name: "Coder", authorId: "coder", mode: "self", scope: "private",
          instructions: "", grantKey: "g-priv", assistant: st.workspaceAgents!.coder!.assistant!,
        },
        latestReport: { state: "progress", summary: "王五调岗与 Project-Obsidian 机密结论", at: now + 50 },
      };
      st.tickets["T-kulo-del"] = {
        ...baseTicket, id: "T-kulo-del", title: "核心路由压测", goal: "压测",
        status: "running", updatedAt: now + 40, originTopicId: "root", originConversationId: rootCid,
        memberExecution: {
          version: 1, memberId: "coder", name: "Coder", authorId: "kulo", mode: "delegated", scope: "topic",
          instructions: "", grantKey: "g-del", assistant: st.workspaceAgents!.coder!.assistant!,
        },
        latestReport: { state: "progress", summary: "QPS 稳定在 12k，token sk-1234567890abcdefghijklmnop 已脱敏", at: now + 40 },
      };
      st.tickets["T-sup-des"] = {
        ...baseTicket, id: "T-sup-des", title: "新版图标视觉规范", goal: "图标设计",
        status: "ready", updatedAt: now + 30, originTopicId: "t-designer", originConversationId: designerCid,
        memberExecution: {
          version: 1, memberId: "designer", name: "Designer", authorId: "designer", mode: "self", scope: "private",
          instructions: "", grantKey: "g-des", assistant: st.workspaceAgents!.designer!.assistant!,
        },
        latestReport: { state: "ready", summary: "24 枚矢量图标已定稿", at: now + 30 },
      };
      st.tickets["T-proj-shared"] = {
        ...baseTicket, id: "T-proj-shared", title: "共享协议 Schema 校验", goal: "校验",
        status: "running", updatedAt: now + 20, originTopicId: "t-shared-team", originConversationId: sharedCid,
        projectId: "proj-shared", originProjectId: "proj-shared", directoryId: "dir-shared", grantRevision: 1,
        workspaceDir: "/shared",
        memberExecution: {
          version: 1, memberId: "coder", name: "Coder", authorId: "coder", mode: "self", scope: "topic",
          instructions: "", grantKey: "g-shared", assistant: st.workspaceAgents!.coder!.assistant!,
        },
        latestReport: { state: "progress", summary: "已完成 80% 字段比对", at: now + 20 },
      };
      st.tickets["T-forgotten"] = {
        ...baseTicket, id: "T-forgotten", title: "废弃代号麒麟迁移计划", goal: "旧计划",
        status: "running", updatedAt: now + 60, originTopicId: "root", originConversationId: rootCid,
      };
    }, BG);
    const supDesEntryId = await appendRealUserEntry(rootConv, "@Kulo 帮我盯着新版图标设计", "sup-des-entry", now + 34);
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const caller = resolveScheduleCallerFromState(st, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller, targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
        initialOwnerId: "designer", mode: "supervisor", targetAgentId: "kulo",
        userText: "@Kulo 帮我盯着新版图标设计", grantedByEntryId: supDesEntryId, now: now + 35,
      });
    }, BG);

    // Pure five-power matrix checks on Counterexample #14 & automatic wake turn isolation:
    const stSnap = (await harness.snapshot(KuloStateDoc, BG))!;
    const asstSnap = await harness.snapshot(AssistantDoc, BG);
    const liveKulo: CrossAgentWorkCaller = {
      ...resolveScheduleCallerFromState(stSnap, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false }),
      sharedProjectIds: ["proj-shared"],
    };
    const autoKulo: CrossAgentWorkCaller = { ...liveKulo, isAutomaticTurn: true };

    // Coder's private dialogue & un-transferred private ticket: ALL 5 powers FALSE even in live user turn!
    expect(evaluateCrossAgentWorkAuthority(stSnap, asstSnap, liveKulo, {
      kind: "topic", topicId: "t-coder", projectId: "proj-shared", isPrivateDialogue: true,
    })).toMatchObject({ exists: false, summary: false, raw_history: false, follow: false, control: false });
    expect(evaluateCrossAgentWorkAuthority(stSnap, asstSnap, liveKulo, {
      kind: "ticket", topicId: "t-coder", projectId: "proj-coder-secret", ownerId: "coder",
    })).toMatchObject({ exists: false, summary: false, raw_history: false, follow: false, control: false });

    // Shared-project ticket: exists+summary in live turn (follow=false, control=false, raw_history=false), ALL FALSE in automatic wake turn!
    expect(evaluateCrossAgentWorkAuthority(stSnap, asstSnap, liveKulo, {
      kind: "ticket", topicId: "t-coder", projectId: "proj-shared", ownerId: "coder",
    })).toMatchObject({ exists: true, summary: true, raw_history: false, follow: false, control: false, role: "project_peer" });
    expect(evaluateCrossAgentWorkAuthority(stSnap, asstSnap, autoKulo, {
      kind: "ticket", topicId: "t-coder", projectId: "proj-shared", ownerId: "coder",
    })).toMatchObject({ exists: false, summary: false, raw_history: false, follow: false, control: false });

    // Generic work status queries in root WITHOUT naming any member!
    const grantsBeforeQuery = structuredClone((await harness.snapshot(WorkHandoffDoc, BG))?.grants);
    for (const [idx, question] of [
      "现在有哪些任务在跑？",
      "大家进展怎么样？",
      "手头还有什么未完成的工作？",
    ].entries()) {
      const sub = await rootConv.submit({
        type: "write", requestId: `generic-q-${idx}`,
        entry: {
          kind: KuloUserEntry.kind,
          data: { kuloContentVersion: 1, text: question, attachments: [], requestId: `generic-q-${idx}`, createdAt: now + 100 + idx },
          model: [{ role: "user", content: question, timestamp: now + 100 + idx }],
        } as never,
      }, BG);
      const done = await sub.wait(BG);
      const entryId = Number((done as { entry?: EntryId }).entry);
      const res = await harness.commit((tx) => memberWorkStatus(tx, rootCid, [entryId], idFn), BG);
      expect(res?.map((r) => r.title), question).toEqual([
        "核心路由压测",
        "新版图标视觉规范",
        "共享协议 Schema 校验",
      ]);
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain("Project-Obsidian");
      expect(serialized).not.toContain("王五");
      expect(serialized).not.toContain("人事名单");
      expect(serialized).not.toContain("废弃代号麒麟");
      expect(serialized).not.toContain("sk-1234567890");
    }
    // Querying NEVER mutates `follow / control` supervision grants!
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.grants).toEqual(grantsBeforeQuery);

    // Two-tier explicit transfer: `supervisor` ("帮我盯") vs `owner` ("你接手") + 403 interceptions!
    const handoffSnap1 = (await harness.snapshot(WorkHandoffDoc, BG))!;
    const supGrant = handoffSnap1.grants["ticket:T-sup-des"]!;
    const coderAsCallerOnDes = resolveScheduleCallerFromState(stSnap, { conversationId: designerCid, topicId: "t-designer", isAutomaticTurn: false });

    // Under `supervisor`: Kulo has follow=true, control=false; original owner Designer still has control=true!
    expect(evaluateCrossAgentWorkAuthority(stSnap, asstSnap, liveKulo, {
      targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
    }, supGrant)).toMatchObject({ exists: true, summary: true, raw_history: false, follow: true, control: false, role: "supervisor" });
    expect(evaluateCrossAgentWorkAuthority(stSnap, asstSnap, coderAsCallerOnDes, {
      targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
    }, supGrant)).toMatchObject({ exists: true, summary: true, follow: true, control: true, role: "owner" });

    // 403 Interceptions:
    // 1) Casual single `@Kulo` mention -> 403 for both `supervisor` and `owner`!
    expect(() => validateExplicitWorkTransfer(stSnap, liveKulo, supGrant, "supervisor", "kulo", {
      userText: "@Kulo 你怎么看这个图标方案？",
    })).toThrowError(expect.objectContaining({ status: 403, code: "workspace_scope_denied" }));
    expect(() => validateExplicitWorkTransfer(stSnap, liveKulo, supGrant, "owner", "kulo", {
      userText: "@Kulo",
    })).toThrowError(expect.objectContaining({ status: 403, code: "workspace_scope_denied" }));
    // 2) "帮我盯" attempting to escalate to `owner` (`control`) -> 403!
    expect(() => validateExplicitWorkTransfer(stSnap, liveKulo, supGrant, "owner", "kulo", {
      userText: "@Kulo 帮我盯一下这个任务",
    })).toThrowError(expect.objectContaining({ status: 403, code: "workspace_scope_denied" }));
    // 3) Automatic wake turn & Worker turn -> 403!
    expect(() => validateExplicitWorkTransfer(stSnap, autoKulo, supGrant, "owner", "kulo", {
      userText: "@Kulo 这个任务你来接手",
    })).toThrowError(expect.objectContaining({ status: 403, code: "workspace_scope_denied" }));
    expect(() => validateExplicitWorkTransfer(stSnap, { ...liveKulo, isWorker: true }, supGrant, "supervisor", "kulo", {
      userText: "@Kulo 帮我盯一下",
    })).toThrowError(expect.objectContaining({ status: 403, code: "workspace_scope_denied" }));
    // 4) Entry-backed automatic CoordinatorEventEntry -> 403!
    const autoSub = await rootConv.submit({
      type: "write", requestId: "kulo:auto-wake-transfer",
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", requestId: "kulo:auto-wake-transfer" } } as never,
    }, BG);
    const autoEntryId = Number(((await autoSub.wait(BG)) as { entry?: EntryId }).entry);
    await expect(transferWorkAuthority(harness, {
      caller: liveKulo, targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
      mode: "owner", targetAgentId: "kulo", userText: "你来接手", grantedByEntryId: autoEntryId,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Valid `"owner"` ("你接手") transfer: atomically moves `ownerId = "kulo"`, bumps `generation`, refreshes `authEpoch`, invalidates old `authEpoch`!
    const oldEpoch = supGrant.authEpoch;
    const oldGen = supGrant.generation;
    const ownerDesEntryId = await appendRealUserEntry(rootConv, "@Kulo 这个图标任务接下来你来接手负责", "owner-des-entry", now + 495);
    const ownerGrant = await transferWorkAuthority(harness, {
      caller: liveKulo, targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
      mode: "owner", targetAgentId: "kulo", userText: "@Kulo 这个图标任务接下来你来接手负责",
      grantedByEntryId: ownerDesEntryId, now: now + 500,
    }, BG);
    expect(ownerGrant.ownerId).toBe("kulo");
    expect(ownerGrant.supervisors).not.toContain("kulo");
    expect(ownerGrant.generation).toBe(oldGen + 1);
    expect(ownerGrant.authEpoch).not.toBe(oldEpoch);
    expect((await harness.commit((tx) => getWorkAuthorityGrantInTx(tx, "ticket:T-sup-des"), BG))?.authEpoch).toBe(ownerGrant.authEpoch);

    // Kulo now holds full `control = true`; Designer loses `control` & `follow`, and stale `oldEpoch` operations are immediately rejected with 403!
    expect(evaluateCrossAgentWorkAuthority(stSnap, asstSnap, liveKulo, {
      targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
    }, ownerGrant)).toMatchObject({ exists: true, summary: true, follow: true, control: true, role: "owner" });
    expect(evaluateCrossAgentWorkAuthority(stSnap, asstSnap, coderAsCallerOnDes, {
      targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
    }, ownerGrant)).toMatchObject({ control: false, follow: false });
    expect(evaluateCrossAgentWorkAuthority(stSnap, asstSnap, coderAsCallerOnDes, {
      targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer", expectedAuthEpoch: oldEpoch,
    }, ownerGrant)).toMatchObject({ grantValid: false, exists: false, control: false });
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "stale-epoch-op", ownerId: "kulo", targetKey: "ticket:T-sup-des",
      expectedAuthEpoch: oldEpoch, caller: coderAsCallerOnDes, priority: true, summary: "旧代次在途操作",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
  });

  it("4. Gate 2 MF-3: enforces authEpoch & runEpoch on named status queries, blocks horizontal cross-DM authority hijacking & invalid grantedByEntryId, and eliminates empty-speakerId group mailbox wildcarding", async () => {
    const { harness, rootConv, coderConv, rootCid, coderCid, designerCid } = await openBareHarness();
    const now = 1_760_500_000_000;
    const groupConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const writerConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const groupCid = Number(groupConv.id), writerCid = Number(writerConv.id);

    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.workspaceAgents!.writer = {
        id: "writer", name: "Writer", enabled: true, topicId: "t-writer", instructions: "", memory: "", revision: 1,
        assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "medium" },
      };
      st.topics!["t-writer"] = {
        id: "t-writer", title: "Writer 私聊", conversationId: writerCid, createdAt: now, updatedAt: now,
        collaboration: { kind: "direct", members: ["writer"], revision: 1 },
      };
      st.topics!["t-group"] = {
        id: "t-group", title: "多人项目群", conversationId: groupCid, createdAt: now, updatedAt: now,
        collaboration: { kind: "topic", members: ["kulo", "coder", "designer"], revision: 1 },
      };
      st.conversationToTopic![String(writerCid)] = "t-writer";
      st.conversationToTopic![String(groupCid)] = "t-group";

      const baseTicket = {
        commandId: "cmd", role: "designer", scope: "read", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 190, runEpoch: 1, createdAt: now,
      };
      st.tickets["T-des-named"] = {
        ...baseTicket, id: "T-des-named", title: "品牌海报排版", goal: "排版",
        status: "ready", updatedAt: now + 10, originTopicId: "t-designer", originConversationId: designerCid,
        memberExecution: {
          version: 1, memberId: "designer", name: "Designer", authorId: "designer", mode: "self", scope: "private",
          instructions: "", grantKey: "gk-des", assistant: st.workspaceAgents!.designer!.assistant!,
        },
        latestReport: { state: "ready", summary: "海报初稿已完成", at: now + 10 },
      };
      // Reworked ticket on `runEpoch: 2` whose `finalRelay` is still stale from `runEpoch: 1`!
      st.tickets["T-coder-rework"] = {
        ...baseTicket, id: "T-coder-rework", role: "coder", title: "协议编解码优化", goal: "优化",
        status: "running", runEpoch: 2, updatedAt: now + 20, originTopicId: "t-coder", originConversationId: coderCid,
        delegation: { kind: "member", targetId: "coder", originConversationId: coderCid } as never,
        memberExecution: {
          version: 1, memberId: "coder", name: "Coder", authorId: "kulo", mode: "delegated", scope: "topic",
          instructions: "", grantKey: "gk-cod", assistant: st.workspaceAgents!.coder!.assistant!,
        },
        finalRelay: { runEpoch: 1, taskId: 1, key: "stale-relay-ep1", state: "submitted" },
        latestReport: { state: "progress", summary: "未经验收的返工草稿绝不可按旧代次暴露", at: now + 20 },
      };
      st.tickets["T-entry-check"] = {
        ...baseTicket, id: "T-entry-check", role: "coder", title: "凭据核验工单", goal: "核验",
        status: "running", updatedAt: now + 25, originTopicId: "t-coder", originConversationId: coderCid,
      };
      st.tickets["T-coder-hijack"] = {
        ...baseTicket, id: "T-coder-hijack", role: "coder", title: "防跨私聊夺权工单", goal: "核验",
        status: "running", updatedAt: now + 26, originTopicId: "t-coder", originConversationId: coderCid,
      };
    }, BG);
    const desNamedSupEntry = await appendRealUserEntry(rootConv, "@Kulo 帮我盯一下品牌海报排版", "mf3-sup-entry", now + 14);
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const rootCaller = resolveScheduleCallerFromState(st, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller: rootCaller, targetKey: "ticket:T-des-named", kind: "ticket", topicId: "t-designer",
        initialOwnerId: "designer", mode: "supervisor", targetAgentId: "kulo",
        userText: "@Kulo 帮我盯一下品牌海报排版", grantedByEntryId: desNamedSupEntry, now: now + 15,
      });
    }, BG);

    const askInRoot = async (text: string, idx: number) => {
      const sub = await rootConv.submit({
        type: "write", requestId: `mf3-q-${idx}`,
        entry: {
          kind: KuloUserEntry.kind,
          data: { kuloContentVersion: 1, text, attachments: [], requestId: `mf3-q-${idx}`, createdAt: now + 100 + idx },
          model: [{ role: "user", content: text, timestamp: now + 100 + idx }],
        } as never,
      }, BG);
      const eid = Number(((await sub.wait(BG)) as { entry?: EntryId }).entry);
      return harness.commit((tx) => memberWorkStatus(tx, rootCid, [eid], idFn), BG);
    };

    // 1a. Named query succeeds while grant `authEpoch` is valid, then immediately blocks once `t-designer` collaboration drifts (`authEpoch` invalid)!
    expect((await askInRoot("Designer 品牌海报排版做完了吗？", 1))?.map((r) => r.title)).toEqual(["品牌海报排版"]);
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics!["t-designer"]!.collaboration!.revision = 9;
    }, BG);
    expect(await askInRoot("Designer 品牌海报排版做完了吗？", 2)).toEqual([]);

    // 1b. Reworked ticket (`ticket.runEpoch === 2` vs `finalRelay.runEpoch === 1`) never exposes unverified summary in generic or named queries!
    const genericRework = await askInRoot("现在有哪些任务在跑？", 3);
    expect(JSON.stringify(genericRework)).not.toContain("未经验收的返工草稿");
    const namedRework = await askInRoot("Coder 协议编解码优化进展怎么样？", 4);
    expect(JSON.stringify(namedRework)).not.toContain("未经验收的返工草稿");

    // 2a. Horizontal cross-DM hijacking: `writer` in `t-writer` attempting to claim `supervisor` or `owner` over `t-coder`'s work -> 403!
    const stSnap = (await harness.snapshot(KuloStateDoc, BG))!;
    const writerCaller = resolveScheduleCallerFromState(stSnap, { conversationId: writerCid, topicId: "t-writer", isAutomaticTurn: false });
    await expect(transferWorkAuthority(harness, {
      caller: writerCaller, targetKey: "ticket:T-coder-hijack", kind: "ticket", topicId: "t-coder",
      initialOwnerId: "coder", mode: "supervisor", targetAgentId: "writer",
      userText: "@Writer 帮我盯一下这个任务", now: now + 300,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(transferWorkAuthority(harness, {
      caller: writerCaller, targetKey: "ticket:T-coder-hijack", kind: "ticket", topicId: "t-coder",
      initialOwnerId: "coder", mode: "owner", targetAgentId: "kulo",
      userText: "@Kulo 这个任务你来接手", now: now + 301,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // 2b. `grantedByEntryId` strict provenance: nonexistent entry, cross-conversation entry, and AssistantEntry ALL reject with 403!
    const liveRoot = resolveScheduleCallerFromState(stSnap, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-entry-check", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "kulo", userText: "@Kulo 帮我盯一下", grantedByEntryId: 999_999,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    const coderUserSub = await coderConv.submit({
      type: "write", requestId: "cross-conv-user",
      entry: {
        kind: KuloUserEntry.kind,
        data: { kuloContentVersion: 1, text: "@Kulo 帮我盯一下", attachments: [], requestId: "cross-conv-user", createdAt: now + 310 },
        model: [{ role: "user", content: "@Kulo 帮我盯一下", timestamp: now + 310 }],
      } as never,
    }, BG);
    const crossConvEntryId = Number(((await coderUserSub.wait(BG)) as { entry?: EntryId }).entry);
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-entry-check", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "kulo", userText: "@Kulo 帮我盯一下", grantedByEntryId: crossConvEntryId,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    const asstSub = await rootConv.submit({
      type: "write", requestId: "asst-forged-transfer",
      entry: {
        kind: AssistantEntry.kind,
        data: { turnId: "t-forged" } as never,
        model: [{ role: "assistant", content: [{ type: "text", text: "你来接手" }], timestamp: now + 320 } as never],
      } as never,
    }, BG);
    const asstEntryId = Number(((await asstSub.wait(BG)) as { entry?: EntryId }).entry);
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-entry-check", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "kulo", userText: "@Kulo 帮我盯一下", grantedByEntryId: asstEntryId,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Real foreground `KuloUserEntry` in `rootConv` succeeds!
    const validUserSub = await rootConv.submit({
      type: "write", requestId: "real-root-user-transfer",
      entry: {
        kind: KuloUserEntry.kind,
        data: { kuloContentVersion: 1, text: "@Kulo 帮我盯一下这个任务", attachments: [], requestId: "real-root-user-transfer", createdAt: now + 330 },
        model: [{ role: "user", content: "@Kulo 帮我盯一下这个任务", timestamp: now + 330 }],
      } as never,
    }, BG);
    const validEntryId = Number(((await validUserSub.wait(BG)) as { entry?: EntryId }).entry);
    const okGrant = await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-entry-check", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "kulo", userText: "@Kulo 帮我盯一下这个任务", grantedByEntryId: validEntryId,
    }, BG);
    expect(okGrant.supervisors).toContain("kulo");

    // 3. Group conversation `deferredMailbox`: omitted / `undefined` `targetAgentId` defaults to `"kulo"` (NEVER wildcards across group members)!
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WorkHandoffDoc);
      doc.deferredMailbox[String(groupCid)] = [
        {
          id: "mbx-group-coder", revision: 1, targetAgentId: "coder", conversationId: groupCid,
          topicId: "t-group", projectScope: null, fromAgentId: "designer", summary: "仅给 Coder 的接口字段备注", createdAt: now + 400,
        },
        {
          id: "mbx-group-kulo", revision: 2, targetAgentId: "kulo", conversationId: groupCid,
          topicId: "t-group", projectScope: null, fromAgentId: "designer", summary: "给 Kulo 主脑的群同步", createdAt: now + 401,
        },
      ];
    }, BG);
    const handoffGroupSnap = await harness.snapshot(WorkHandoffDoc, BG);
    const defaultSelection = selectPendingDeferredMailbox(handoffGroupSnap, groupCid, null, idFn, undefined);
    expect(defaultSelection.ids).toEqual(["mbx-group-kulo"]);
    expect(defaultSelection.block).toContain("给 Kulo 主脑的群同步");
    expect(defaultSelection.block).not.toContain("仅给 Coder 的接口字段备注");

    // Consuming Kulo's tokens leaves Coder's group mailbox item intact for Coder's own turn!
    await harness.commit((tx) => consumeDeferredMailboxInTx(tx, groupCid, defaultSelection.tokens), BG);
    const afterKuloConsume = await harness.snapshot(WorkHandoffDoc, BG);
    expect(selectPendingDeferredMailbox(afterKuloConsume, groupCid, null, idFn, "coder").ids).toEqual(["mbx-group-coder"]);
  });

  it("5. Gate 2 MF-04 & MF-05: requires verified foreground user entry + real target + idempotent consumption, verifies Kulo wake_owner & Goal guards, and switches real Ticket control (steer/stop/list) while keeping private raw_history isolated", async () => {
    const { harness, rootConv, coderConv, rootCid, coderCid } = await openBareHarness();
    const now = 1_761_000_000_000;
    const st0 = (await harness.snapshot(KuloStateDoc, BG))!;
    const liveRoot = resolveScheduleCallerFromState(st0, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
    const liveCoder = resolveScheduleCallerFromState(st0, { conversationId: coderCid, topicId: "t-coder", isAutomaticTurn: false });

    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-mf04-real"] = {
        id: "T-mf04-real", commandId: "cmd-mf04", title: "网关鉴权闭环", goal: "闭环", scope: "write", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 210, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: coderCid, createdAt: now, updatedAt: now,
      };
      await createGoalInTx(tx, {
        id: "G-mf05", topicId: "t-coder", conversationId: coderCid, owner: "coder",
        userWords: "推进内核升级", assistantDistillation: "内核升级", stopCondition: "验收通过",
        deliveryTarget: "t-coder", now,
      });
    }, BG);

    const ownerUserEid = await appendRealUserEntry(rootConv, "@Kulo 任务 T-mf04-real 接下来你来接手负责", "mf04-owner-e1", now + 10);
    const supOnlyEid = await appendRealUserEntry(rootConv, "@Kulo 帮我盯一下 T-mf04-real", "mf04-sup-only", now + 11);
    const casualEid = await appendRealUserEntry(rootConv, "@Kulo 今天进展如何？", "mf04-casual", now + 12);

    // MF-04 (a): Missing `grantedByEntryId` MUST reject on BOTH `transferWorkAuthority` and `executeWorkHandoff(explicitTransferMode)`!
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-mf04-real", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", userText: "@Kulo 你来接手负责",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "forged-handoff-transfer", ownerId: "kulo", targetKey: "ticket:T-mf04-real",
      caller: liveRoot, explicitTransferMode: "owner", summary: "无凭据显式移交",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // MF-04 (b): Real entry text is authoritative — casual mention or "帮我盯" CANNOT escalate to `owner` even if `userText` param is forged!
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-mf04-real", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: supOnlyEid,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-mf04-real", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", userText: "@Kulo 你来接手负责", grantedByEntryId: casualEid,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // MF-04 (c): Nonexistent ticket, nonexistent goal, and nonexistent/archived topic ALL reject with 403!
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-nonexistent", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: ownerUserEid,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "goal:G-nonexistent", kind: "goal", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: ownerUserEid,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "topic:t-ghost", kind: "topic", topicId: "t-ghost",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: ownerUserEid,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // MF-04 (d): Unknown `expectedAuthEpoch` format (not starting with `wa1:`) is rejected!
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "bad-epoch-fmt", ownerId: "kulo", targetKey: "ticket:T-mf04-real",
      expectedAuthEpoch: "legacy-epoch-123", summary: "未知代次格式",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // MF-05 (a): Kulo `wake_owner` on cross-member `ticket` / `goal` without grant MUST reject, and stale Goal `authEpoch` MUST reject even when optional guards are omitted!
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "kulo-unauth-cross", ownerId: "kulo", targetKey: "ticket:T-mf04-real",
      caller: liveCoder, priority: true, summary: "未授权跨成员唤醒 Kulo",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "kulo-unauth-goal", ownerId: "kulo", targetKey: "goal:G-mf05",
      caller: liveCoder, priority: true, summary: "未移交 Goal 唤醒 Kulo",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await harness.commit(async (tx) => {
      (await tx.doc(WorkContinuityDoc)).goals["G-mf05"]!.authEpoch = "wa1:tampered-stale-epoch";
    }, BG);
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "goal-stale-guard", ownerId: "coder", targetKey: "goal:G-mf05",
      caller: liveCoder, priority: true, summary: "Goal authEpoch 漂移后无参数逃逸测试",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // MF-04 (e): Idempotent consumption on `(grantedByEntryId, normalizedTargetKey)` — replaying `"ticket:T-mf04-real"` or `"T-mf04-real"` returns identical `generation === 1`!
    const gFirst = await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-mf04-real", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: ownerUserEid, now: now + 50,
    }, BG);
    expect(gFirst.generation).toBe(1);
    expect(gFirst.ownerId).toBe("kulo");
    const gReplayAlias = await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "T-mf04-real", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: ownerUserEid, now: now + 99,
    }, BG);
    expect(gReplayAlias).toEqual(gFirst);
    const handoffWakeReplay = await executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "kulo-now-authorized", ownerId: "kulo", targetKey: "ticket:T-mf04-real",
      caller: liveRoot, explicitTransferMode: "owner", grantedByEntryId: ownerUserEid,
      summary: "同凭据幂等移交并唤醒", onKuloBackstageWake: () => {},
    }, BG);
    expect(handoffWakeReplay.woke).toBe(true);
    expect((await harness.commit((tx) => getWorkAuthorityGrantInTx(tx, "ticket:T-mf04-real"), BG))?.generation).toBe(1);

    // Conflicting mode/target on the same `grantedByEntryId` rejects!
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-mf04-real", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "kulo", grantedByEntryId: ownerUserEid,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // --- MF-05 (b): End-to-End Real Production Hub Entry (Foreground Chat Turn + MCP `kulo_tasks` steer/stop/status + `raw_history` isolation) ---
    let mcpTurnRunner: ((helpers: { invoke: (name: P.MainBrainMcpToolName, args: Record<string, unknown>) => Promise<unknown> }) => Promise<void>) | undefined;
    let mcpTurnError: unknown;
    const { fx, hub, setBrainProvider, getMainBrainHandler, getLastMainBrainReq } = await openTriEngineHub({
      onAcpTurn: async (turn, idx) => {
        try {
          if (mcpTurnRunner) {
            const runFn = mcpTurnRunner;
            mcpTurnRunner = undefined;
            const req = getLastMainBrainReq()!;
            const handler = getMainBrainHandler()!;
            await runFn({
              invoke: (name, args) => handler({
                envId: "local", runId: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch,
                cwd: ".", conversationId: req.mainBrain!.conversationId, turnToken: req.mainBrain!.turnToken,
                scopeKind: "main", allowSubagents: false, name, args,
              }),
            });
          }
        } catch (err) {
          mcpTurnError = err;
        } finally {
          turn.emitText(`acp-done-${idx}`);
          turn.finish("end_turn");
        }
      },
    });
    await setBrainProvider("acp:pi");
    const hubRootCid = Number(hub.rootConversation.id);
    const coder = await hub.collaboration.saveAgent({
      name: "Coder",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
      instructions: "", memory: "",
    });
    const hubCoderCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![coder.topicId]!.conversationId;

    // Seed private secret dialogue in Coder's 1:1 direct chat + dispatch a real Hub ticket in Coder's conversation!
    const coderConvLive = (await hub.harness.conversation(hubCoderCid as never, BG))!;
    await appendRealUserEntry(coderConvLive, "Coder 私聊绝密备忘：代号 Silver-Lotus 薪酬方案不对外公开", "coder-secret-chat-1");
    const dispatchedCard = await hub.dispatchTicket({
      commandId: "cmd-live-xfer-1", title: "支付对账任务", goal: "核对账单流水", scope: "只读核对",
      envId: "local", originConversationId: hubCoderCid, inlineWaitMs: 0,
    }, BG);
    const liveTicketId = dispatchedCard.id;
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[liveTicketId];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[liveTicketId]!;
      tk.status = "blocked";
      delete tk.waiting;
      delete tk.finalRelay;
      delete tk.finalRelayPending;
      delete tk.deliveryClaim;
    }, BG);

    // Before transfer: Coder (`hubCoderCid`) controls the ticket; Kulo (`hubRootCid`) CANNOT steer or stop!
    await hub.harness.commit(async (tx) => {
      await assertTicketOperationInTx(tx, liveTicketId, hubCoderCid);
      await expect(assertTicketOperationInTx(tx, liveTicketId, hubRootCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
      expect((await visibleAssistantTickets(tx, hubRootCid, liveTicketId)).length).toBe(0);
    }, BG);

    // Step 1: Real foreground user chat in `root` grants `"supervisor"` ("帮我盯一下") -> Kulo gets summary/follow ONLY (NO `steer`/`stop`), Coder keeps `control`!
    mcpTurnRunner = async ({ invoke }) => {
      await expect(invoke("kulo_tasks", { action: "steer", task_id: liveTicketId, text: "监督方越权推进" })).rejects.toMatchObject({ code: "ticket_scope_denied" });
      await expect(invoke("kulo_tasks", { action: "stop", task_id: liveTicketId, reason: "监督方越权停止" })).rejects.toMatchObject({ code: "ticket_scope_denied" });
    };
    mcpTurnError = undefined;
    const preSupAsst = (await hub.getTopicView("root", BG)).messages.filter((m) => m.role === "assistant").length;
    await sendAndWait(hub, `@Kulo 帮我盯一下任务 ${liveTicketId}`, { topicId: "root" });
    await waitFor(async () => {
      const v = await hub.getTopicView("root", BG);
      return !v.live.busy && v.messages.filter((m) => m.role === "assistant").length > preSupAsst;
    }, 6_000);
    if (mcpTurnError) throw mcpTurnError;
    await hub.harness.commit(async (tx) => {
      const g = await getWorkAuthorityGrantInTx(tx, `ticket:${liveTicketId}`);
      expect(g?.ownerId).toBe(coder.id);
      expect(g?.supervisors).toContain("kulo");
      // Original owner Coder STILL retains control under `supervisor` transfer!
      await assertTicketOperationInTx(tx, liveTicketId, hubCoderCid);
      await expect(assertTicketOperationInTx(tx, liveTicketId, hubRootCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);

    // Step 2: Real foreground user chat in `root` grants `"owner"` ("你来接手负责"):
    // - Foreground turn commits `"owner"` grant (and `kulo_tasks(action='transfer')` replays idempotently on the same user entry!)
    // - New owner Kulo (`hubRootCid`) CAN list, steer, and stop the real ticket!
    // - Old private chat Coder (`hubCoderCid`) AUTOMATICALLY loses `control`!
    // - Private chat `raw_history` ("Silver-Lotus") remains 100% isolated from Kulo!
    let steeredStatus = "", stoppedStatus = "", historyDump = "";
    mcpTurnRunner = async ({ invoke }) => {
      const xferRes = await invoke("kulo_tasks", { action: "transfer", task_id: liveTicketId, member_id: "kulo", mode: "owner" }) as { grant: { generation: number; ownerId: string } };
      expect(xferRes.grant.ownerId).toBe("kulo");
      expect(xferRes.grant.generation).toBe(2); // 1 (`supervisor`) -> 2 (`owner`), idempotent with foreground hook!

      const statusList = await invoke("kulo_tasks", { action: "status", task_id: liveTicketId }) as { tickets: Array<{ id: string }> };
      expect(statusList.tickets.map((t) => t.id)).toEqual([liveTicketId]);

      // Old owner `hubCoderCid` immediately fails `steerTicket` & `assertTicketOperationInTx`!
      await expect(hub.steerTicket({
        commandId: "old-coder-revoked-steer", ticketId: liveTicketId, text: "旧负责人尝试推进",
        originConversationId: hubCoderCid,
      }, BG)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });

      // New owner `hubRootCid` succeeds on real `steer` AND `stop`!
      const steered = await invoke("kulo_tasks", { action: "steer", task_id: liveTicketId, text: "按 T+1 口径继续核对" }) as { ticket: { id: string; status: string } };
      steeredStatus = steered.ticket.status;
      const stopped = await invoke("kulo_tasks", { action: "stop", task_id: liveTicketId, reason: "新负责人已完成核销并停止" }) as { ticket: { status: string } };
      stoppedStatus = stopped.ticket.status;

      // Verify `raw_history` of Coder's private chat (`Silver-Lotus`) is NEVER exposed to new ticket owner!
      const hist = await invoke("kulo_memory", { action: "history_search", query: "Silver-Lotus" });
      historyDump = JSON.stringify(hist);
    };
    mcpTurnError = undefined;
    const preOwnAsst = (await hub.getTopicView("root", BG)).messages.filter((m) => m.role === "assistant").length;
    await sendAndWait(hub, `@Kulo 任务 ${liveTicketId} 接下来你来接手负责`, { topicId: "root" });
    await waitFor(async () => {
      const v = await hub.getTopicView("root", BG);
      return !v.live.busy && v.messages.filter((m) => m.role === "assistant").length > preOwnAsst;
    }, 6_000);
    if (mcpTurnError) throw mcpTurnError;

    expect(steeredStatus).not.toBe("");
    expect(stoppedStatus).toBe("stopped");
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[liveTicketId]?.status).toBe("stopped");
    expect(historyDump).not.toContain("Silver-Lotus");
  });

  it("6. Gate 2 MF-06: unifies memberWorkStatus (generic + named) with visibleAssistantTickets on MainBrain switch, client drift, and shared-project/grant revocation", async () => {
    const { hub, setBrainProvider } = await openTriEngineHub({
      onAcpTurn: (turn, idx) => { turn.emitText(`acp-mf06-${idx}`); turn.finish("end_turn"); },
    });
    const rootCid = Number(hub.rootConversation.id);
    const coder = await hub.collaboration.saveAgent({
      name: "Coder",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
      instructions: "", memory: "",
    });
    const designer = await hub.collaboration.saveAgent({
      name: "Designer",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
      instructions: "", memory: "",
    });
    const coderCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![coder.topicId]!.conversationId;

    // 1) Pre-switch ticket in `root` under `acp:antigravity` rejected by `visibleAssistantTickets` after switching to `acp:pi` -> `memberWorkStatus` MUST ALSO reject!
    await setBrainProvider("acp:antigravity");
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-pre-switch"] = {
        id: "T-pre-switch", commandId: "main-brain:pre", title: "切换前旧主脑任务", goal: "旧任务", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 301, runEpoch: 1,
        originTopicId: "root", originConversationId: rootCid, createdAt: 1_000, updatedAt: 2_000,
        relayAssistant: {
          defaultModel: "", thinkingLevel: "medium",
          mainBrain: { provider: "acp:antigravity", clientId: "antigravity:local", modelId: "gemini-4-neon", thinkingLevel: "medium" },
        },
        latestReport: { state: "progress", summary: "旧主脑绑定摘要绝不可在切换后回流", at: 2_000 },
      };
    }, BG);

    await setBrainProvider("acp:pi");
    const piActor: P.TopicAssistant = {
      defaultModel: "", thinkingLevel: "medium",
      mainBrain: { provider: "acp:pi", clientId: "pi:local", modelId: "anthropic/claude-sonnet-4", thinkingLevel: "medium" },
    };
    expect(await hub.harness.commit((tx) => visibleAssistantTickets(tx, rootCid, undefined, piActor), BG)).toEqual([]);

    const askRootStatus = async (q: string, tag: string) => {
      const eid = await appendRealUserEntry(hub.rootConversation, q, tag);
      return hub.harness.commit((tx) => memberWorkStatus(tx, rootCid, [eid], idFn, undefined, piActor), BG);
    };
    expect(await askRootStatus("现在有哪些任务在跑？", "mf06-gen-switch")).toEqual([]);

    // 2) Delegated private member ticket (`ticket.delegation` present!) on shared project & grant transfer:
    //    Once project authorization drifts (`needsAuthorization`) OR grant moves ownership to `Designer`, BOTH generic AND named queries MUST return `[]`!
    const group = await hub.collaboration.saveTopic({ title: "共享组", members: ["kulo", coder.id] });
    const now = Date.now();
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const projDoc = await tx.doc(KuloProjectsDoc);
      projDoc.projects["proj-drift"] = {
        id: "proj-drift", name: "漂移测试项目", deviceId: "local", workspaceDir: "/drift", directoryId: "dir-drift",
        revision: 1, grantRevision: 1, notes: "", createdAt: now, updatedAt: now,
      };
      st.topics![group.id]!.projectId = "proj-drift";
      st.topics![coder.topicId]!.projectId = "proj-drift";
      st.tickets["T-coder-delegated-priv"] = {
        id: "T-coder-delegated-priv", commandId: "cmd-del-priv", title: "私聊委托构建", goal: "构建", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/drift", workerConversationId: 302, runEpoch: 1,
        originTopicId: coder.topicId, originConversationId: coderCid,
        projectId: "proj-drift", originProjectId: "proj-drift", directoryId: "dir-drift", grantRevision: 1,
        delegation: {
          id: "del-1", rootTicketId: "T-coder-delegated-priv", fingerprint: "fp", reworkCount: 0, mode: "standard",
          owner: { provider: "openai", modelId: "hub-model" }, executor: { envId: "local", role: "coder", bindingKey: "bk" },
        },
        memberExecution: {
          version: 1, memberId: coder.id, name: "Coder", authorId: coder.id, mode: "self", scope: "private",
          instructions: "", grantKey: "gk-drift", assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
        },
        latestReport: { state: "progress", summary: "授权漂移后点名也不得泄露的私聊摘要", at: now },
      };
    }, BG);

    // Before drift: shared project permits generic summary; grant to Kulo as supervisor permits named & generic summary.
    const supEid = await appendRealUserEntry(hub.rootConversation, "@Kulo 帮我盯一下私聊委托构建", "mf06-sup-e");
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const caller = resolveScheduleCallerFromState(st, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller, targetKey: "ticket:T-coder-delegated-priv", kind: "ticket", topicId: coder.topicId,
        mode: "supervisor", targetAgentId: "kulo", grantedByEntryId: supEid,
      });
    }, BG);
    expect((await askRootStatus("Coder 私聊委托构建进展怎么样？", "mf06-named-ok"))?.map((r) => r.title)).toEqual(["私聊委托构建"]);

    // Now transfer ownership to `designer` (revoking Kulo from grant) AND mark `proj-drift` as `needsAuthorization`:
    const xferDesEid = await appendRealUserEntry(hub.rootConversation, `把任务 T-coder-delegated-priv 转交给 ${designer.name} 负责`, "mf06-to-des");
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const projDoc = await tx.doc(KuloProjectsDoc);
      projDoc.needsAuthorization["proj-drift"] = true;
      const caller = resolveScheduleCallerFromState(st, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller, targetKey: "ticket:T-coder-delegated-priv", kind: "ticket", topicId: coder.topicId,
        mode: "owner", targetAgentId: designer.id, grantedByEntryId: xferDesEid,
      });
    }, BG);

    // BOTH generic AND named queries MUST return empty (`[]`) — zero named-query bypass!
    expect(await askRootStatus("现在有哪些任务在跑？", "mf06-gen-after-drift")).toEqual([]);
    expect(await askRootStatus("Coder 私聊委托构建进展怎么样？", "mf06-named-after-drift")).toEqual([]);
  });

  it("7. Gate 2 MF-08: blocks fake fulfillment without real ContentPublicationEntry or confirmed notification receipt, and re-binds commitment deliveryRecordKey on new generation", async () => {
    const { harness, rootConv, coderConv, rootCid, coderCid } = await openBareHarness();
    const now = 1_762_000_000_000;

    const gen1Key = proactiveDeliveryKey("wake-mf08", "root", 1);
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-mf08", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-mf08", situationKey: "sit:mf08", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "周报承诺交付", summary: "待正式发布", preExistingOwed: true, ruleIds: ["r-mf08"],
        requestId: "kulo:handoff:wake-mf08:1", deliveryStatus: "owed", createdAt: now, updatedAt: now,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-mf08-pub", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "向用户交付周报核验结果", epistemic: "confirmed", evidenceRefs: ["ev:1"],
        status: "owed", deliveryRecordKey: gen1Key, now,
      });
    }, BG);

    // (a) `publish_requested` without real `publicationRef` or `notifiedAt` -> MUST stay `owed`!
    await harness.commit(async (tx) => {
      await settleProactiveDeliveryInTx(tx, gen1Key, {
        reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published", now: now + 50,
      });
    }, BG);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[gen1Key]?.deliveryStatus).toBe("owed");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-mf08-pub"]?.status).toBe("owed");

    // (b) Nonexistent `pub:<rootCid>:999999`, cross-conversation `ContentPublicationEntry`, and non-publication `KuloUserEntry` -> ALL MUST keep `owed`!
    const coderPubEid = await appendRealPublicationEntry(coderConv, "其他会话发布物", "coder-pub-1", now + 60);
    const rootUserEid = await appendRealUserEntry(rootConv, "普通用户消息并非发布物", "root-usr-not-pub", now + 65);

    for (const badRef of [
      `pub:${rootCid}:999999`,
      `pub:${coderCid}:${coderPubEid}`,
      `pub:${rootCid}:${coderPubEid}`,
      `pub:${rootCid}:${rootUserEid}`,
    ]) {
      const badRes = await executeWorkHandoff(harness, {
        disposition: "deliver", key: "handoff-mf08", deliveryKey: gen1Key, commitmentId: "commit-mf08-pub",
        deliveryStatus: "published", publicationRef: badRef, summary: "尝试伪造发布凭据", now: now + 100,
      }, BG);
      expect(badRes.deliveryRecord?.deliveryStatus, badRef).toBe("owed");
      expect(badRes.syncedCommitmentIds, badRef).toBeUndefined();
      expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-mf08-pub"]?.status, badRef).toBe("owed");
    }

    // (c) Retry of logical `(wake-mf08, root)` at `generation: 2` automatically updates `commitment.deliveryRecordKey` to `gen 2`!
    await harness.commit(async (tx) => {
      await settleProactiveDeliveryInTx(tx, gen1Key, { reviewOutcome: "failed", outcomeReason: "net_err", now: now + 200 });
    }, BG);
    const retryGen2 = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "handoff-mf08-retry", wakeId: "wake-mf08", target: "root",
      commitmentId: "commit-mf08-pub", requested: true, summary: "第 2 代重试待发布", now: now + 250,
    }, BG);
    const gen2Key = proactiveDeliveryKey("wake-mf08", "root", 2);
    expect(retryGen2.deliveryRecord?.key).toBe(gen2Key);
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-mf08-pub"]?.deliveryRecordKey).toBe(gen2Key);

    // (d) Real `ContentPublicationEntry` in `rootConv` settles `gen2Key` to `published` and fulfills `commit-mf08-pub`!
    const realRootPubEid = await appendRealPublicationEntry(rootConv, "正式交付的周报核验结论", "root-real-pub", now + 300);
    const realPubRef = publicationRef(rootCid, realRootPubEid);
    const okDeliver = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "handoff-mf08-final", wakeId: "wake-mf08", target: "root",
      commitmentId: "commit-mf08-pub", deliveryStatus: "published", publicationRef: realPubRef,
      summary: "正式交付完成", now: now + 350,
    }, BG);
    expect(okDeliver.deliveryRecord?.deliveryStatus).toBe("published");
    expect(okDeliver.deliveryRecord?.publicationRef).toBe(realPubRef);
    expect(okDeliver.syncedCommitmentIds).toEqual(["commit-mf08-pub"]);
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-mf08-pub"]?.status).toBe("fulfilled");

    // (e) Confirmed notification receipt (`compensatedAt` + `confirmProactiveNotificationInTx`) ALSO legitimately fulfills linked commitment!
    const notifKey = proactiveDeliveryKey("wake-mf08-notif", "root", 1);
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-mf08-notif", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-notif", situationKey: "sit:notif", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "系统通知补偿", summary: "补偿通知", preExistingOwed: true, ruleIds: ["r-n"],
        requestId: "kulo:wake-notif", deliveryStatus: "owed", createdAt: now + 400, updatedAt: now + 400,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-mf08-notif", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "通知补偿承诺", epistemic: "confirmed", evidenceRefs: ["ev:n"],
        status: "owed", deliveryRecordKey: notifKey, now: now + 400,
      });
      await settleProactiveDeliveryInTx(tx, notifKey, {
        reviewOutcome: "failed", outcomeReason: "timeout", compensatedAt: now + 410,
        notificationPending: true, notificationId: "notif-1", deliveryStatus: "owed", now: now + 410,
      });
    }, BG);
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-mf08-notif"]?.status).toBe("owed");
    await harness.commit((tx) => confirmProactiveNotificationInTx(tx, notifKey, now + 420), BG);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[notifKey]?.deliveryStatus).toBe("published");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-mf08-notif"]?.status).toBe("fulfilled");
  });

  it("8. Gate 2 MF-10 & MF-11: durable pendingWakes never lie woke:true without executor, recover crash-interrupted wakes idempotently, block member mailbox routing into root, and isolate old Coder mailbox on owner transfer", async () => {
    const { harness, rootConv, rootCid, coderCid } = await openBareHarness();
    const now = 1_763_000_000_000;
    const st0 = (await harness.snapshot(KuloStateDoc, BG))!;
    const liveRoot = resolveScheduleCallerFromState(st0, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });

    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-mf10-11"] = {
        id: "T-mf10-11", commandId: "cmd-1011", title: "异步状态流转工单", goal: "流转", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 401, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: coderCid, createdAt: now, updatedAt: now,
      };
    }, BG);
    const supEid = await appendRealUserEntry(rootConv, "@Kulo 帮我盯一下任务 T-mf10-11", "mf10-sup-e", now + 10);
    await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-mf10-11", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "kulo", grantedByEntryId: supEid, now: now + 15,
    }, BG);

    // --- MF-10: No executor callback -> MUST return `woke: false, pendingDispatch: true` and persist `pendingWakes`! ---
    const noCbKulo = await executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "kulo-no-cb", ownerId: "kulo", targetKey: "ticket:T-mf10-11",
      priority: true, summary: "无回调幕后唤醒", now: now + 20,
    }, BG);
    expect(noCbKulo).toMatchObject({ wakeMode: "kulo_backstage", woke: false, pendingDispatch: true, idempotencyKey: "kulo-no-cb:1" });

    const noCbMem = await executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "coder-no-cb", ownerId: "coder", targetKey: "ticket:T-mf10-11",
      caller: liveRoot, priority: true, summary: "无回调成员高优唤醒", now: now + 25,
    }, BG);
    expect(noCbMem).toMatchObject({ wakeMode: "member_immediate", woke: false, pendingDispatch: true, idempotencyKey: "coder-no-cb:1" });

    // Crash simulation: callback throws after Phase 1 commit -> wake remains `"pending"` in `WorkHandoffDoc.pendingWakes`!
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "kulo-crash-mid", ownerId: "kulo", priority: true, summary: "崩溃前唤醒", now: now + 30,
      onKuloBackstageWake: () => { throw new Error("Simulated process crash before confirm"); },
    }, BG)).rejects.toThrow("Simulated process crash");
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["kulo-crash-mid:1"]?.status).toBe("pending");

    // Startup recovery via `reconcilePendingOwnerWakes`: dispatches each pending wake ONCE and marks `"dispatched"`!
    const kuloRecovered: string[] = [], memberRecovered: string[] = [];
    const rec1 = await reconcilePendingOwnerWakes(harness, {
      onKuloBackstageWake: (ev) => { kuloRecovered.push(ev.key); },
      onMemberImmediateWake: (inst) => { memberRecovered.push(`${inst.targetAgentId}:${inst.summary}`); },
      now: () => now + 100,
    }, BG);
    expect(rec1.dispatched.sort()).toEqual(["coder-no-cb:1", "kulo-crash-mid:1", "kulo-no-cb:1"]);
    expect(kuloRecovered.sort()).toEqual(["kulo-crash-mid", "kulo-no-cb"]);
    expect(memberRecovered).toHaveLength(1);

    // Same `(key, generation)` retry AND second `reconcilePendingOwnerWakes` run MUST NOT re-execute callbacks!
    const replaySameKey = await executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "kulo-no-cb", ownerId: "kulo", targetKey: "ticket:T-mf10-11",
      priority: true, summary: "重复幂等键重试",
      onKuloBackstageWake: () => { kuloRecovered.push("DUPLICATE_BUG"); },
    }, BG);
    expect(replaySameKey).toMatchObject({ woke: true, alreadyDispatched: true });
    const rec2 = await reconcilePendingOwnerWakes(harness, {
      onKuloBackstageWake: () => { kuloRecovered.push("DUPLICATE_RECONCILE"); },
      onMemberImmediateWake: () => { memberRecovered.push("DUPLICATE_RECONCILE"); },
    }, BG);
    expect(rec2.dispatched).toEqual([]);
    expect(kuloRecovered.sort()).toEqual(["kulo-crash-mid", "kulo-no-cb"]);
    expect(memberRecovered).toHaveLength(1);

    // --- MF-11: Strict recipient conversation resolution & revocation isolation on `deferredMailbox` ---
    // (a) Passing wrong `conversationId: rootCid` or `topicId: "root"` or `topicId: "t-designer"` for `ownerId: "coder"` MUST reject with 403!
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "wrong-cid-root", ownerId: "coder", targetKey: "ticket:T-mf10-11",
      conversationId: rootCid, caller: liveRoot, priority: false, summary: "企图把成员消息投进 root",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "wrong-tid-root", ownerId: "coder", targetKey: "ticket:T-mf10-11",
      topicId: "root", caller: liveRoot, priority: false, summary: "企图指定 topicId=root",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "wrong-tid-des", ownerId: "coder", targetKey: "ticket:T-mf10-11",
      topicId: "t-designer", caller: liveRoot, priority: false, summary: "企图错投到 Designer 私聊",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.deferredMailbox[String(rootCid)]).toBeUndefined();

    // (b) Enqueue valid `deferredMailbox` item for `coder`, verify selectable, then transfer `"owner"` to `"kulo"` -> old `coder` CANNOT read or consume!
    const validMbx = await executeWorkHandoff(harness, {
      disposition: "wake_owner", id: "mbx-before-xfer", key: "coder-fyi-pre", ownerId: "coder", targetKey: "ticket:T-mf10-11",
      caller: liveRoot, priority: false, summary: "移交前给 Coder 的待办同步", now: now + 200,
    }, BG);
    expect(validMbx.mailboxItem?.conversationId).toBe(coderCid);
    expect(validMbx.mailboxItem?.generation).toBe(1);
    expect(selectPendingDeferredMailbox(await harness.snapshot(WorkHandoffDoc, BG), coderCid, null, idFn, "coder").ids).toEqual(["mbx-before-xfer"]);

    const takeOverEid = await appendRealUserEntry(rootConv, "@Kulo 任务 T-mf10-11 现在由你全权负责接手", "mf11-takeover", now + 250);
    const kuloOwnerGrant = await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-mf10-11", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: takeOverEid, now: now + 260,
    }, BG);
    expect(kuloOwnerGrant.ownerId).toBe("kulo");
    expect(kuloOwnerGrant.generation).toBe(2);

    // Purged at transfer time AND double-checked at selection time even if stale record lingers in storage!
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.deferredMailbox[String(coderCid)]).toBeUndefined();
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WorkHandoffDoc);
      doc.deferredMailbox[String(coderCid)] = [validMbx.mailboxItem!];
    }, BG);
    const [stLive, asstLive, contLive, docLive] = await Promise.all([
      harness.snapshot(KuloStateDoc, BG), harness.snapshot(AssistantDoc, BG),
      harness.snapshot(WorkContinuityDoc, BG), harness.snapshot(WorkHandoffDoc, BG),
    ]);
    expect(selectPendingDeferredMailbox(docLive, coderCid, null, idFn, "coder", {
      state: stLive, assistantDoc: asstLive, continuityDoc: contLive,
    }).ids).toEqual([]);
  });

  it("9. Gate 2 MF-12: unifies natural foreground user turn detection across Built-in pi-durable, acp:antigravity, and acp:pi so UI card actions & automatic turns NEVER inject or consume attachNext or deferredMailbox", async () => {
    const { hub, acp, seenApiRequests, setBrainProvider } = await openTriEngineHub({
      onApiTurn: (_req, idx) => txt(`builtin-mf12-reply-${idx}`),
      onAcpTurn: (turn, idx) => { turn.emitText(`external-mf12-reply-${idx}`); turn.finish("end_turn"); },
    });
    const rootCid = Number(hub.rootConversation.id);

    for (const [idx, provider] of ([undefined, "acp:antigravity", "acp:pi"] as const).entries()) {
      await setBrainProvider(provider);
      const label = provider ?? "builtin-pi-durable";
      const attachMarker = `私有顺带提示-${label}`;
      const mailboxMarker = `私有信箱同步-${label}`;

      await enqueuePrivateAttachNext(hub.harness, {
        id: `att-mf12-${idx}`, conversationId: rootCid, topicId: "root",
        projectScope: null, summary: attachMarker,
      }, BG);
      await hub.harness.commit(async (tx) => {
        const doc = await tx.doc(WorkHandoffDoc);
        doc.mailboxSeq = (doc.mailboxSeq ?? 0) + 1;
        doc.deferredMailbox[String(rootCid)] = [{
          id: `mbx-mf12-${idx}`, revision: doc.mailboxSeq, targetAgentId: "kulo", conversationId: rootCid,
          topicId: "root", projectScope: null, fromAgentId: "coder", summary: mailboxMarker, createdAt: Date.now(),
        }];
      }, BG);

      // 1) Real UI Card click turn (`{"type":"kulo.ui.action"...}` + `kulo:ui-action:...`):
      const apiBeforeUi = seenApiRequests.length;
      const acpBeforeUi = acp.seenPrompts.length;
      const card = await hub.uiCards.show(makeUiFormCard(`审批卡-${label}`), {
        conversationId: rootCid, topicId: "root", callId: `ui-call-${idx}`,
      });
      const asstBeforeUi = (await hub.getTopicView("root", BG)).messages.filter((m) => m.role === "assistant").length;
      await hub.submitUiAction({
        cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision,
        commandId: `ui-cmd-${idx}`, values: { name: "ok" },
      });
      await waitFor(async () => {
        const v = await hub.getTopicView("root", BG);
        return !v.live.busy && v.messages.filter((m) => m.role === "assistant").length > asstBeforeUi;
      }, 6_000);

      const uiCapturedDump = provider
        ? acp.seenPrompts.slice(acpBeforeUi).join("\n")
        : JSON.stringify(seenApiRequests.slice(apiBeforeUi).map((r) => r.messages));
      expect(uiCapturedDump, `UI action leaked attachNext on ${label}`).not.toContain(attachMarker);
      expect(uiCapturedDump, `UI action leaked deferredMailbox on ${label}`).not.toContain(mailboxMarker);

      // Both `attachNext` and `deferredMailbox` MUST remain 100% unconsumed in durable storage after UI card action!
      expect((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext[String(rootCid)]?.map((a) => a.id)).toEqual([`att-mf12-${idx}`]);
      expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.deferredMailbox[String(rootCid)]?.map((m) => m.id)).toEqual([`mbx-mf12-${idx}`]);

      // 2) Subsequent genuine natural user message turn MUST inject BOTH and CAS-consume BOTH after answer commit!
      const apiBeforeNatural = seenApiRequests.length;
      const acpBeforeNatural = acp.seenPrompts.length;
      const asstBeforeNatural = (await hub.getTopicView("root", BG)).messages.filter((m) => m.role === "assistant").length;
      await sendAndWait(hub, `正常自然对话提问 (${label})`, { topicId: "root" });
      await waitFor(async () => {
        const v = await hub.getTopicView("root", BG);
        return !v.live.busy && v.messages.filter((m) => m.role === "assistant").length > asstBeforeNatural;
      }, 6_000);

      const naturalCapturedDump = provider
        ? acp.seenPrompts.slice(acpBeforeNatural).join("\n")
        : JSON.stringify(seenApiRequests.slice(apiBeforeNatural).map((r) => r.messages));
      expect(naturalCapturedDump, `Natural turn missed attachNext on ${label}`).toContain(attachMarker);
      expect(naturalCapturedDump, `Natural turn missed deferredMailbox on ${label}`).toContain(mailboxMarker);

      expect((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext[String(rootCid)]).toBeUndefined();
      expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.deferredMailbox[String(rootCid)]).toBeUndefined();
    }
  });

  it("10. Gate 2 R1-2: exercises kulo_tasks(action='transfer') and kulo_schedule(prefs_read/prefs_write) end-to-end over real LoopbackMcpServer HTTP JSON-RPC with schema validation, automatic-turn blocking, and forgottenTerms tombstone filtering", async () => {
    // 1. Strict `validateMainBrainToolArguments` checks on `kulo_tasks(transfer)` & `kulo_schedule(prefs_read/prefs_write)`
    expect(validateMainBrainToolArguments("kulo_tasks", { action: "transfer", task_id: "T-1", mode: "supervisor", member_id: "kulo" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_tasks", { action: "transfer", task_id: "T-1", mode: "owner" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_tasks", { action: "transfer", task_id: "", mode: "owner" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_tasks", { action: "transfer", task_id: "T-1", mode: "decide" })).toBe(false);
    // `approve_permission` MUST still reject `mode: "supervisor"` / `"owner"`!
    expect(validateMainBrainToolArguments("kulo_tasks", {
      action: "approve_permission", task_id: "T-1", permission_id: "p1", run_epoch: 1, mode: "owner", choice_id: "c1",
    })).toBe(false);

    expect(validateMainBrainToolArguments("kulo_schedule", { action: "prefs_read" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_schedule", { action: "prefs_read", content: "x" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_schedule", {
      action: "prefs_write", content: "# 主动偏好\n- 暂停早报\n", summary: "暂停早报", directory_revision: 1, expected_sha256: "abc",
    })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_schedule", {
      action: "prefs_write", backup_id: "proactive-preferences.md.2026.bak", summary: "回滚", directory_revision: 1, expected_sha256: "abc",
    })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_schedule", {
      action: "prefs_write", content: "a", backup_id: "b", summary: "冲突", directory_revision: 1, expected_sha256: "abc",
    })).toBe(false);

    // 2. Real HTTP JSON-RPC over `LoopbackMcpServer` inside an external `acp:antigravity` session
    let scenario: "transfer" | "prefs_flow" | "ui_block" = "transfer";
    const mcpResults: Record<string, unknown> = {};

    const callLoopbackTool = async (turn: FakeAcpTurnContext, name: string, args: Record<string, unknown>) => {
      if (!turn.mcpUrl || !turn.mcpAuth) throw new Error("Missing loopback MCP server");
      const res = await callMcpJsonRpc(turn.mcpUrl, turn.mcpAuth, {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
      });
      const body = res.body as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      const text = body.result?.content?.[0]?.text ?? "";
      return { isError: Boolean(body.result?.isError), text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
    };

    const { hub, setBrainProvider } = await openTriEngineHub({
      onAcpTurn: async (turn) => {
        if (scenario === "transfer") {
          mcpResults.transfer = await callLoopbackTool(turn, "kulo_tasks", {
            action: "transfer", task_id: "T-mcp-xfer", mode: "owner", member_id: "kulo",
          });
        } else if (scenario === "prefs_flow") {
          const r0 = await callLoopbackTool(turn, "kulo_schedule", { action: "prefs_read" });
          mcpResults.read0 = r0;
          const v0 = r0.json.version as { directoryRevision: number; sha256: string | null };
          const w1 = await callLoopbackTool(turn, "kulo_schedule", {
            action: "prefs_write",
            content: "# 主动提醒偏好\n- 关于「直播带货」以后别再主动提醒\n- 关于「绝密代号玄武」以后别提醒\n",
            summary: "通过外置 MCP 更新主动偏好",
            directory_revision: v0.directoryRevision,
            expected_sha256: v0.sha256 ?? "missing",
          });
          mcpResults.write1 = w1;
          const r1 = await callLoopbackTool(turn, "kulo_schedule", { action: "prefs_read" });
          mcpResults.read1 = r1;
        } else if (scenario === "ui_block") {
          const rCur = await callLoopbackTool(turn, "kulo_schedule", { action: "prefs_read" });
          const vCur = rCur.json.version as { directoryRevision: number; sha256: string | null };
          mcpResults.uiBlockedWrite = await callLoopbackTool(turn, "kulo_schedule", {
            action: "prefs_write",
            content: "# 主动提醒偏好\n- 卡片动作越权篡改\n",
            summary: "越权篡改",
            directory_revision: vCur.directoryRevision,
            expected_sha256: vCur.sha256 ?? "missing",
          });
        }
        turn.emitText("done");
        turn.finish("end_turn");
      },
    });
    await setBrainProvider("acp:antigravity");

    const coder = await hub.collaboration.saveAgent({
      name: "Coder", instructions: "代码开发", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const coderCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![coder.topicId]!.conversationId;
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-mcp-xfer"] = {
        id: "T-mcp-xfer", commandId: "cmd-mcp-xfer", title: "MCP 边界移交测试工单", goal: "移交测试",
        scope: "read", role: coder.id, status: "running", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 888, runEpoch: 1, originTopicId: coder.topicId, originConversationId: coderCid,
        createdAt: Date.now(), updatedAt: Date.now(),
      };
    }, BG);

    // (a) Real external MCP `kulo_tasks(action='transfer')` succeeds when backed by genuine user message!
    scenario = "transfer";
    await sendAndWait(hub, "@Kulo 任务 T-mcp-xfer 接下来由你接手负责", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    const xferRes = mcpResults.transfer as { isError: boolean; json?: { grant?: { ownerId: string; generation: number } } };
    expect(xferRes.isError).toBe(false);
    expect(xferRes.json?.grant).toMatchObject({ ownerId: "kulo", generation: 1 });

    // (b) Real external MCP `kulo_schedule(prefs_read / prefs_write)` writes CAS preferences, bumps `proactivePreferencesRevision`,
    //     and filters tombstoned `forgottenTerms` on read!
    await hub.personality.forgetFromRelationship("绝密代号玄武", "用户要求遗忘");
    scenario = "prefs_flow";
    await sendAndWait(hub, "帮我把直播带货加入免打扰偏好", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    const w1Res = mcpResults.write1 as { isError: boolean; json?: { proactivePreferencesRevision: number } };
    expect(w1Res.isError).toBe(false);
    expect(w1Res.json?.proactivePreferencesRevision).toBe(1);
    const r1Res = mcpResults.read1 as { isError: boolean; json?: { content: string; lastBackup: unknown; proactivePreferencesRevision: number } };
    expect(r1Res.isError).toBe(false);
    expect(r1Res.json?.proactivePreferencesRevision).toBe(1);
    expect(r1Res.json?.lastBackup).toBeNull();
    expect(r1Res.json?.content).toContain("直播带货");
    expect(r1Res.json?.content).not.toContain("绝密代号玄武");

    // (c) UI card action turn (`kulo.ui.action`) attempting `kulo_schedule(prefs_write)` over real MCP is rejected with 403!
    scenario = "ui_block";
    const rootCid = Number(hub.rootConversation.id);
    const card = await hub.uiCards.show(makeUiFormCard("测试卡片拦截"), {
      conversationId: rootCid, topicId: "root", callId: "ui-r1-2",
    });
    const beforeAsst = (await hub.getTopicView("root", BG)).messages.filter((m) => m.role === "assistant").length;
    await hub.submitUiAction({
      cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision,
      commandId: "cmd-ui-r1-2", values: { name: "ok" },
    });
    await waitFor(async () => {
      const v = await hub.getTopicView("root", BG);
      return !v.live.busy && v.messages.filter((m) => m.role === "assistant").length > beforeAsst;
    }, 6_000);
    const uiBlockRes = mcpResults.uiBlockedWrite as { isError: boolean; text: string };
    expect(uiBlockRes.isError).toBe(true);
    expect(uiBlockRes.text).toContain("严禁写入主动提醒偏好");
    expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision).toBe(1);
  });
});
