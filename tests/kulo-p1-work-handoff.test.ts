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
import {
   ActionConfirmationsDoc, buildHostActionConfirmCard, buildTicketDecisionCard,
  hostActionFingerprint, ticketDecisionFingerprint,
} from "../packages/hub/src/action-confirmations.js";
import { commitProactiveWakeFailureOrCompensation, reconcilePendingProactiveDeliveries } from "../packages/hub/src/assistant-delivery.js";
import { AssistantDoc, ensureAssistantState } from "../packages/hub/src/assistant-state.js";
import { visibleAssistantTickets } from "../packages/hub/src/assistant-ticket-access.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import {
  createGoalWavePlanInTx, freezeOnBackupRestoreInTx, reconfirmRestoredGoalInTx, reserveGoalWaveStepInTx,
} from "../packages/hub/src/goal-convergence.js";
import { extractEntryTextAndRole } from "../packages/hub/src/memory-flush.js";
import { PersonalityDoc } from "../packages/hub/src/personality-doc.js";
import {
  admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, cancelProactiveDeliveriesForDeletedEventsInTx, computeProactiveAuthEpoch,
  confirmProactiveNotificationInTx, consumePrivateAttachNext, enqueuePrivateAttachNext,
  findSafeTurnUserInsertionIndex, inspectWakeTurnOutcome, listRecoverableProactiveDeliveries,
  ProactiveDeliveryDoc, proactiveDeliveryKey, publicationRef, selectPendingAttachNext,
  settleProactiveDeliveryInTx,
} from "../packages/hub/src/proactive-delivery.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import {
  computeWorkTargetAuthEpoch, evaluateCrossAgentWorkAuthority, resolveScheduleCallerFromState,
  validateExplicitWorkTransfer, type CrossAgentWorkCaller,
} from "../packages/hub/src/schedule-authority.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, ensureDefaultRootTopic, KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { assertTicketOperationInTx, captureTicketControlSnapshotInTx } from "../packages/hub/src/ticket-review.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "../packages/hub/src/ui-cards.js";
import {
  createGoalInTx, recordWorkCommitmentInTx, scheduleCheckBackInTx,
  settleQuietHoursMatchedWatchRulesInTx, syncGoalAuthorityFromGrantInTx, WorkContinuityDoc,
} from "../packages/hub/src/work-continuity.js";
import {
  consumeDeferredMailboxInTx, executeWorkHandoff, executeWorkHandoffInTx,
  getWorkAuthorityGrantInTx, hasDirectOwnerTransferReceipt, isGoalWorkAuthorityLiveInDocs,
  isMaintenanceRecordDigested, isOwnerWakeBackupFrozenInDocs, isWorkGrantLiveInDocs,
  prepareMainBrainNaturalTurnInTx, reconcilePendingOwnerWakes,
  resolveTicketControlConversationInTx, selectPendingDeferredMailbox, transferWorkAuthority,
  transferWorkAuthorityInTx, tryApplyExplicitWorkTransferFromTurnInTx, validateAndVoidPendingWakeInDocs,
  WorkHandoffDoc,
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

async function appendRealPublicationEntry(
  conv: Conversation, text: string, partId: string, at = Date.now(), extraData?: Record<string, unknown>,
): Promise<number> {
  const sub = await conv.submit({
    type: "write", requestId: `pub:${partId}`,
    entry: {
      kind: ContentPublicationEntry.kind,
      data: {
        parts: [{ type: "markdown", partId, text }],
        fallbackText: text,
        createdAt: at,
        ...(extraData ?? {}),
      } as unknown as ContentPublicationData & JsonObject,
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
  const callLoopbackTool = async (turn: FakeAcpTurnContext, name: string, args: Record<string, unknown>) => {
    if (!turn.mcpUrl || !turn.mcpAuth) throw new Error("Missing loopback MCP server");
    const res = await callMcpJsonRpc(turn.mcpUrl, turn.mcpAuth, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    });
    const body = res.body as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    const text = body.result?.content?.[0]?.text ?? "";
    return { isError: Boolean(body.result?.isError), text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
  };

  it("grounds personal feedback in a real ACP turn, fences its scope, then allows a change of mind", async () => {
    const subject = "面试";
    const pref = "- 以后少问我「面试」的结果。", prior = "# 主动提醒偏好\n- 暂停早报";
    const prompts: string[] = [], results: { isError: boolean; text: string }[] = [];
    const { hub, setBrainProvider } = await openTriEngineHub({
      onAcpTurn: async (turn, n) => {
        prompts.push(turn.promptText);
        const update = async (content: string) => {
          const read = await callLoopbackTool(turn, "kulo_schedule", { action: "prefs_read" });
          const version = read.json.version;
          results.push(await callLoopbackTool(turn, "kulo_schedule", {
            action: "prefs_write", content, summary: "互动调整",
            directory_revision: version.directoryRevision, expected_sha256: version.sha256 ?? "missing",
            expected_preferences_revision: read.json.proactivePreferencesRevision,
          }));
        };
        if (n === 2) {
          await update(prior + "\n- 暂停所有主动提醒");
          await update(prior + "\n- 以后少问我「旅游」的结果。");
          await update(prior + "\n- 别再问我「面试」了。");
          await update(pref);
          await update(prior + "\n" + pref);
        } else if (n === 3) await update(prior);
        turn.emitText(n === 1 ? "下午那场面试怎么样了？" : "OK");
        turn.finish("end_turn");
      },
    });
    await setBrainProvider("acp:antigravity");
    const file = "proactive-preferences.md";
    const before = await hub.identityFiles.read(file);
    await hub.identityFiles.saveProactivePreferences({ expected: before.version, content: prior, summary: "已有偏好" });
    for (const request of ["今天出门了", "以后少问我这个，记下来", subject + "这件事以后可以再问我了"]) {
      await sendAndWait(hub, request, { topicId: "root" });
      await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    }
    expect(prompts[1]?.includes('kulo_schedule(action="prefs_read")')).toBe(true);
    expect(prompts[1]?.includes('kulo_schedule(action="prefs_write")')).toBe(true);
    expect(results.map((r) => r.isError)).toEqual([true, true, true, true, false, false]);
    expect(prompts[2]?.includes("- 少问我这个，记下来")).toBe(false);
    expect(prompts[2]?.includes(pref)).toBe(true);
    expect((await hub.identityFiles.read(file)).content).toBe(prior);
  });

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
    const supEntryId1 = await appendRealUserEntry(rootConv, "这个迁移任务帮我盯一下", "sup-t1-entry", now + 790);
    const supGrant = await transferWorkAuthority(harness, {
      caller: liveRootCaller, targetKey: "ticket:T-coder-1", kind: "ticket", topicId: "t-coder",
      initialOwnerId: "coder", mode: "supervisor", targetAgentId: "kulo",
      userText: "这个迁移任务帮我盯一下", grantedByEntryId: supEntryId1, now: now + 800,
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
    await hub.personality.forgetFromPersonalDocs("秘密代号朱雀", "用户要求遗忘");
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
    const supDesEntryId = await appendRealUserEntry(rootConv, "帮我盯着新版图标设计", "sup-des-entry", now + 34);
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const caller = resolveScheduleCallerFromState(st, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller, targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
        initialOwnerId: "designer", mode: "supervisor", targetAgentId: "kulo",
        userText: "帮我盯着新版图标设计", grantedByEntryId: supDesEntryId, now: now + 35,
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
    const ownerDesEntryId = await appendRealUserEntry(rootConv, "这个图标任务接下来你来接手负责", "owner-des-entry", now + 495);
    const ownerGrant = await transferWorkAuthority(harness, {
      caller: liveKulo, targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
      mode: "owner", targetAgentId: "kulo", userText: "这个图标任务接下来你来接手负责",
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
    const desNamedSupEntry = await appendRealUserEntry(rootConv, "帮我盯一下品牌海报排版", "mf3-sup-entry", now + 14);
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const rootCaller = resolveScheduleCallerFromState(st, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller: rootCaller, targetKey: "ticket:T-des-named", kind: "ticket", topicId: "t-designer",
        initialOwnerId: "designer", mode: "supervisor", targetAgentId: "kulo",
        userText: "帮我盯一下品牌海报排版", grantedByEntryId: desNamedSupEntry, now: now + 15,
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

    // Real foreground `KuloUserEntry` positively identifying the target in `rootConv` succeeds!
    const validUserSub = await rootConv.submit({
      type: "write", requestId: "real-root-user-transfer",
      entry: {
        kind: KuloUserEntry.kind,
        data: { kuloContentVersion: 1, text: "帮我盯一下凭据核验工单", attachments: [], requestId: "real-root-user-transfer", createdAt: now + 330 },
        model: [{ role: "user", content: "帮我盯一下凭据核验工单", timestamp: now + 330 }],
      } as never,
    }, BG);
    const validEntryId = Number(((await validUserSub.wait(BG)) as { entry?: EntryId }).entry);
    const okGrant = await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-entry-check", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "kulo", userText: "帮我盯一下凭据核验工单", grantedByEntryId: validEntryId,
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

    const ownerUserEid = await appendRealUserEntry(rootConv, "任务 T-mf04-real 接下来你来接手负责", "mf04-owner-e1", now + 10);
    const supOnlyEid = await appendRealUserEntry(rootConv, "帮我盯一下 T-mf04-real", "mf04-sup-only", now + 11);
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
    await sendAndWait(hub, `帮我盯一下任务 ${liveTicketId}`, { topicId: "root" });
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
    await sendAndWait(hub, `任务 ${liveTicketId} 接下来你来接手负责`, { topicId: "root" });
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
    const supEid = await appendRealUserEntry(hub.rootConversation, "帮我盯一下私聊委托构建", "mf06-sup-e");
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

    // (d) Real attributed `ContentPublicationEntry` in `rootConv` settles `gen2Key` to `published` and fulfills `commit-mf08-pub`!
    const realRootPubEid = await appendRealPublicationEntry(rootConv, "正式交付的周报核验结论", "root-real-pub", now + 300, {
      commitmentId: "commit-mf08-pub",
      deliveryKey: gen2Key,
    });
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
    const supEid = await appendRealUserEntry(rootConv, "帮我盯一下任务 T-mf10-11", "mf10-sup-e", now + 10);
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

    const takeOverEid = await appendRealUserEntry(rootConv, "任务 T-mf10-11 现在由你全权负责接手", "mf11-takeover", now + 250);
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
    await sendAndWait(hub, "任务 T-mcp-xfer 接下来由你接手负责", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    const xferRes = mcpResults.transfer as { isError: boolean; json?: { grant?: { ownerId: string; generation: number } } };
    expect(xferRes.isError).toBe(false);
    expect(xferRes.json?.grant).toMatchObject({ ownerId: "kulo", generation: 1 });

    // (b) Real external MCP `kulo_schedule(prefs_read / prefs_write)` writes CAS preferences, bumps `proactivePreferencesRevision`,
    //     and filters tombstoned `forgottenTerms` on read!
    await hub.personality.forgetFromPersonalDocs("绝密代号玄武", "用户要求遗忘");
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

  it("11. Gate 2 R2 MF-01/09 & MF-08: deduplicates same-event multi-rule deliveries, isolates continuous-rule builds across settlement & deletion, terminates superseded generation g compensation, and binds fulfillment credentials to specific obligations", async () => {
    const { harness, rootConv, coderConv, rootCid, coderCid } = await openBareHarness();
    const now = 1_765_000_000_000;

    // --- (a) Same `sourceEventIds` hitting TWO watch rules on the same target topic -> deduplicates into ONE delivery! ---
    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      ensureAssistantState(asst);
      asst.enabled = true;
      asst.lark = { enabled: true, selectedProfiles: ["default"] };
      asst.watchRules = [
        { id: "wr-same-1", label: "规则A", mode: "continuous", status: "active", apps: ["lark"], keywords: ["构建"], createdAt: now, updatedAt: now },
        { id: "wr-same-2", label: "规则B", mode: "continuous", status: "active", apps: ["lark"], keywords: ["异常"], createdAt: now, updatedAt: now },
        { id: "wr-ci-cont", label: "CI持续盯盘", mode: "continuous", status: "active", apps: ["lark"], keywords: ["CI"], createdAt: now, updatedAt: now },
      ];
      await settleQuietHoursMatchedWatchRulesInTx(tx, {
        rules: [{ id: "wr-same-1" }, { id: "wr-same-2" }],
        now, topicId: "root", conversationId: rootCid,
        situationId: "sit-same-ev", situationKey: "lark:default:same-ev",
        sourceApp: "lark:default", sourceLabel: "飞书",
        title: "生产构建告警", summary: "同一源事件命中两条规则",
        eventIds: ["ev-same-100"],
        quietHours: { enabled: true, start: "22:00", end: "08:00", timezone: "UTC" },
      });
    }, BG);
    const pdAfterSame = (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
    const sameEvRecords = Object.values(pdAfterSame.records).filter((r) => r.sourceEventIds?.includes("ev-same-100"));
    expect(sameEvRecords).toHaveLength(1);
    expect(sameEvRecords[0]!.ruleIds.sort()).toEqual(["wr-same-1", "wr-same-2"]);

    // --- (b) Continuous watch rule hitting TWO DIFFERENT build events (`ev-ci-1` then `ev-ci-2`) sharing wakeId & situationId ---
    const b1Key = proactiveDeliveryKey("watch-hit:wr-ci-cont", "root", 1);
    const b2Key = proactiveDeliveryKey("watch-hit:wr-ci-cont", "root", 2);
    await harness.commit(async (tx) => {
      const d1 = await admitProactiveDeliveryInTx(tx, {
        wakeId: "watch-hit:wr-ci-cont", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-ci-shared", situationKey: "lark:default:ci", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "CI 构建 #1 失败", summary: "Build #1 failed", preExistingOwed: true,
        ruleIds: ["wr-ci-cont"], sourceEventIds: ["ev-ci-1"], requestId: "kulo:ci:1",
        deliveryStatus: "owed", createdAt: now + 10, updatedAt: now + 10,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-ci-1", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "跟进交付 CI 构建 #1 失败详情", epistemic: "confirmed", evidenceRefs: ["ev-ci-1"],
        recordedAt: now + 10, status: "owed", deliveryRecordKey: d1.key, now: now + 10,
      });
      const d2 = await admitProactiveDeliveryInTx(tx, {
        wakeId: "watch-hit:wr-ci-cont", target: "root", conversationId: rootCid, generation: 2, track: "requested",
        situationId: "sit-ci-shared", situationKey: "lark:default:ci", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "CI 构建 #2 失败", summary: "Build #2 failed", preExistingOwed: true,
        ruleIds: ["wr-ci-cont"], sourceEventIds: ["ev-ci-2"], requestId: "kulo:ci:2",
        deliveryStatus: "owed", createdAt: now + 20, updatedAt: now + 20,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-ci-2", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "跟进交付 CI 构建 #2 失败详情", epistemic: "confirmed", evidenceRefs: ["ev-ci-2"],
        recordedAt: now + 20, status: "owed", deliveryRecordKey: d2.key, now: now + 20,
      });
    }, BG);

    // Build #2 MUST NOT rebind Build #1's unfulfilled commitment, nor supersede Build #1!
    const contAfter2Builds = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(contAfter2Builds.commitments["commit-ci-1"]!.deliveryRecordKey).toBe(b1Key);
    expect(contAfter2Builds.commitments["commit-ci-2"]!.deliveryRecordKey).toBe(b2Key);
    const pdAfter2Builds = (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(pdAfter2Builds.records[b1Key]?.supersededAt).toBeUndefined();
    expect(pdAfter2Builds.records[b1Key]?.obligationId).not.toBe(pdAfter2Builds.records[b2Key]?.obligationId);

    // Deleting Build #1's source event (`ev-ci-1`) even when `situationIds` includes shared `"sit-ci-shared"` MUST NOT cancel Build #2!
    await harness.commit((tx) => cancelProactiveDeliveriesForDeletedEventsInTx(tx, {
      eventIds: ["ev-ci-1"], situationIds: new Set(["sit-ci-shared"]), now: now + 30,
    }), BG);
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-ci-1"]?.status).toBe("cancelled");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-ci-2"]?.status).toBe("owed");
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[b2Key]?.reviewOutcome).not.toBe("cancelled");

    // --- (c) Same `obligationId` upgrading from generation 1 -> generation 2 atomically terminates generation 1 compensation ---
    const upgradeG1Key = proactiveDeliveryKey("wake-upgrade-obl", "root", 1);
    const upgradeG2Key = proactiveDeliveryKey("wake-upgrade-obl", "root", 2);
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-upgrade-obl", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-upg", situationKey: "lark:default:upg", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "重试义务", summary: "第一代尝试", preExistingOwed: true,
        ruleIds: ["wr-ci-cont"], sourceEventIds: ["ev-upg-1"], requestId: "kulo:upg:1",
        reviewOutcome: "failed", deliveryStatus: "owed", createdAt: now + 40, updatedAt: now + 40,
      });
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-upgrade-obl", target: "root", conversationId: rootCid, generation: 2, track: "requested",
        situationId: "sit-upg", situationKey: "lark:default:upg", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "重试义务", summary: "第二代尝试", preExistingOwed: true,
        ruleIds: ["wr-ci-cont"], sourceEventIds: ["ev-upg-1"], requestId: "kulo:upg:2",
        deliveryStatus: "owed", createdAt: now + 50, updatedAt: now + 50,
      });
    }, BG);
    const pdAfterUpg = (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(pdAfterUpg.records[upgradeG1Key]?.supersededAt).toBe(now + 50);
    expect(pdAfterUpg.records[upgradeG1Key]?.supersededByKey).toBe(upgradeG2Key);
    expect(listRecoverableProactiveDeliveries(pdAfterUpg).some((r) => r.key === upgradeG1Key)).toBe(false);

    // Late/concurrent compensation check on generation 1 after generation 2 exists MUST NOT notify!
    const lateG1Comp = await commitProactiveWakeFailureOrCompensation(harness, {
      recKey: upgradeG1Key, wakeId: "wake-upgrade-obl", topicId: "root", track: "requested",
      situationId: "sit-upg", title: "重试义务", summary: "第一代尝试",
      ruleIds: ["wr-ci-cont"], reviewOutcome: "failed", reason: "late_g1_timeout", now: () => now + 60,
    }, BG);
    expect(lateG1Comp.shouldNotify).toBe(false);

    // --- (d) MF-08: Yesterday's weather cannot settle Refund/Flight; 1 pub cannot settle 2 obligations; root cannot settle Coder; confirm requires pending! ---
    const yesterdayWeatherEid = await appendRealPublicationEntry(rootConv, "昨日天气晴，气温 22 度", "weather-yesterday", now - 86_400_000);
    const yesterdayWeatherRef = publicationRef(rootCid, yesterdayWeatherEid);

    await harness.commit(async (tx) => {
      await recordWorkCommitmentInTx(tx, {
        id: "commit-refund", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "核实退款到账并回复用户", epistemic: "confirmed", evidenceRefs: ["ev-refund"],
        recordedAt: now + 100, status: "owed", now: now + 100,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-flight", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "核实航班改签结果并通知用户", epistemic: "confirmed", evidenceRefs: ["ev-flight"],
        recordedAt: now + 101, status: "owed", now: now + 101,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-coder-priv", topicId: "t-coder", conversationId: coderCid, actor: "kulo",
        summary: "Coder 私聊压测报告承诺", epistemic: "confirmed", evidenceRefs: ["ev-coder"],
        recordedAt: now + 102, status: "owed", now: now + 102,
      });
    }, BG);

    // 1) Yesterday's weather publication CANNOT settle Refund or Flight!
    const fakeRefundByWeather = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "deliv-refund", wakeId: "wake-refund", target: "root",
      commitmentId: "commit-refund", requested: true, deliveryStatus: "published",
      publicationRef: yesterdayWeatherRef, summary: "企图拿昨天天气结清退款", now: now + 120,
    }, BG);
    expect(fakeRefundByWeather.deliveryRecord?.deliveryStatus).toBe("owed");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-refund"]?.status).toBe("owed");

    // 2) A real fresh attributed Refund publication settles Refund, and CANNOT be reused to simultaneously settle Flight!
    const realRefundEid = await appendRealPublicationEntry(rootConv, "退款 299 元已原路退回", "refund-real-pub", now + 150, {
      commitmentId: "commit-refund",
      wakeId: "wake-refund",
    });
    const realRefundRef = publicationRef(rootCid, realRefundEid);
    const okRefund = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "deliv-refund", wakeId: "wake-refund", target: "root",
      commitmentId: "commit-refund", requested: true, deliveryStatus: "published",
      publicationRef: realRefundRef, summary: "退款已结清", now: now + 160,
    }, BG);
    expect(okRefund.deliveryRecord?.deliveryStatus).toBe("published");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-refund"]?.status).toBe("fulfilled");

    const crossReuseFlight = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "deliv-flight", wakeId: "wake-flight", target: "root",
      commitmentId: "commit-flight", requested: true, deliveryStatus: "published",
      publicationRef: realRefundRef, summary: "企图复用退款发布条目结清航班承诺", now: now + 170,
    }, BG);
    expect(crossReuseFlight.deliveryRecord?.deliveryStatus).toBe("owed");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-flight"]?.status).toBe("owed");

    // 3) Specifying `target: "root"` with a fresh root publication CANNOT settle Coder's private commitment!
    const freshRootEid = await appendRealPublicationEntry(rootConv, "主聊普通发布内容", "fresh-root-pub", now + 180);
    await expect(executeWorkHandoff(harness, {
      disposition: "deliver", key: "cross-conv-settle", wakeId: "wake-cross-coder", target: "root", conversationId: rootCid,
      commitmentId: "commit-coder-priv", requested: true, deliveryStatus: "published",
      publicationRef: publicationRef(rootCid, freshRootEid), summary: "企图跨会话用 root 结清 Coder 承诺", now: now + 190,
    }, BG)).rejects.toMatchObject({ status: 409, code: "unverified_commitment_fulfillment" });
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-coder-priv"]?.status).toBe("owed");
    void coderConv;

    // 4) `confirmProactiveNotificationInTx` without `notificationPending === true` MUST return false and keep `owed`!
    const flightKey = proactiveDeliveryKey("wake-flight", "root", 1);
    const bogusConfirm = await harness.commit((tx) => confirmProactiveNotificationInTx(tx, flightKey, now + 200), BG);
    expect(bogusConfirm).toBe(false);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[flightKey]?.deliveryStatus).toBe("owed");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-flight"]?.status).toBe("owed");
  });

  it("12. Gate 2 R2 MF-02/10 & MF-10: refuses woke:true / dispatched when canMutateState=false, and deduplicates concurrent CheckBackRuntime + reconcileOwnerWakes crash recovery via single-tx lease CAS preserving early-receipt payload", async () => {
    const { hub } = await openTriEngineHub({
      onApiTurn: (_req, idx) => txt(`r2-mf10-api-${idx}`),
      onAcpTurn: (turn, idx) => { turn.emitText(`r2-mf10-acp-${idx}`); turn.finish("end_turn"); },
    });
    const rootCid = Number(hub.rootConversation.id);
    const coder = await hub.collaboration.saveAgent({
      name: "Coder", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const coderCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![coder.topicId]!.conversationId;
    const now = Date.now();

    // --- (a) `canMutateState = false`: callback returning `false` AND real Hub handover barrier NEVER lie `woke: true` or mark `dispatched`! ---
    const gatedKulo = await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "gated-kulo-wake", ownerId: "kulo", priority: true,
      summary: "门禁关闭期间幕后唤醒", now,
      onKuloBackstageWake: () => false,
    }, BG);
    expect(gatedKulo.woke).toBe(false);
    expect(gatedKulo.pendingDispatch).toBe(true);
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["gated-kulo-wake:1"]?.status).toBe("pending");

    const backstageObserved: string[] = [];
    hub._rt.setBackstageWakeHandler((ev) => { backstageObserved.push(`${ev.idempotencyKey}:${ev.summary}`); });
    hub._rt.handoverBarrierActive = true;
    try {
      const gatedReconcile = await hub._rt.reconcileOwnerWakes(BG);
      expect(gatedReconcile.dispatched).toEqual([]);
      expect(gatedReconcile.remaining).toContain("gated-kulo-wake:1");
      expect(backstageObserved).toEqual([]);
      expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["gated-kulo-wake:1"]?.status).toBe("pending");
    } finally {
      hub._rt.handoverBarrierActive = false;
    }

    // --- (b) Crash after early-receipt check-back claim + Phase 1 `pendingWakes`, then concurrent `Promise.all([checkBackRuntime.start, reconcileOwnerWakes])` ---
    await hub.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "G-cb-race", topicId: coder.topicId, conversationId: coderCid, owner: "kulo",
        userWords: "监控构建收敛", assistantDistillation: "构建收敛", stopCondition: "单测全绿",
        deliveryTarget: "root", now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-race", goalId: "G-cb-race", topicId: coder.topicId, conversationId: coderCid,
        title: "核对单测全绿", dueAt: now + 60_000, stopCondition: "单测全绿", deliveryTarget: "root", now,
      });
    }, BG);

    // Trigger early receipt (`onGoalWorkerSettled`) and simulate crash right after Phase 1 `pendingWakes` commit!
    let simulatedCrashOnce = true;
    hub._rt.setBackstageWakeHandler((ev) => {
      if (ev.key.startsWith("checkback:cb-race:") && simulatedCrashOnce) {
        simulatedCrashOnce = false;
        throw new Error("Simulated crash after early-settlement claim & pendingWake persist");
      }
      backstageObserved.push(`${ev.idempotencyKey}:${ev.summary}`);
    });

    await hub._rt.checkBackRuntime.onGoalWorkerSettled({
      goalId: "G-cb-race", summary: "CI 单测已提前全部通过", now: now + 100,
    }, BG).catch((e) => expect(String(e)).toContain("Simulated crash"));

    const midCont = (await hub.harness.snapshot(WorkContinuityDoc, BG))!;
    const midHandoff = (await hub.harness.snapshot(WorkHandoffDoc, BG))!;
    const claimedCb = midCont.checkBacks["cb-race"]!;
    expect(claimedCb.status).toBe("claimed");
    expect(claimedCb.pendingExecution?.claimant).toBe("receipt");
    const wakeIdempKey = `checkback:cb-race:${claimedCb.pendingExecution!.claimedGeneration}:${midCont.goals["G-cb-race"]!.generation}`;
    expect(midHandoff.pendingWakes?.[wakeIdempKey]?.status).toBe("pending");
    expect(midHandoff.pendingWakes?.[wakeIdempKey]?.summary).toContain("提前达成");

    // Simulate a leftover dead-process `"dispatching"` lease on disk + concurrent `Promise.all([checkBackRuntime.start(), reconcileOwnerWakes()])`!
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(WorkHandoffDoc);
      doc.pendingWakes![wakeIdempKey]!.status = "dispatching";
      doc.pendingWakes![wakeIdempKey]!.dispatchLeaseId = "dead-process-lease-uuid";
    }, BG);

    const rootEntriesBefore = (await hub.rootConversation.entries({ order: "ascending" }, 100, undefined, BG)).items.length;
    await Promise.all([
      hub._rt.checkBackRuntime.start(BG),
      hub._rt.reconcileOwnerWakes(BG),
    ]);
    const rootEntriesAfter = (await hub.rootConversation.entries({ order: "ascending" }, 100, undefined, BG)).items.length;
    expect(rootEntriesAfter).toBe(rootEntriesBefore); // Zero foreground root pollution!
    void rootCid;

    const raceDeliveries = backstageObserved.filter((s) => s.startsWith(`${wakeIdempKey}:`));
    expect(raceDeliveries).toHaveLength(1);
    expect(raceDeliveries[0]).toContain("提前达成");
    expect(raceDeliveries[0]).not.toContain("到期");

    const finalCb = (await hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks["cb-race"];
    expect(finalCb?.status).toBe("completed");
    expect(finalCb?.lastOutcome).toContain("提前达成");
  });

  it.each(["root", "direct"])("does not let a tool redirect a %s handoff using literal @text", async chat => {
    const { harness, rootConv, coderConv, coderCid } = await openBareHarness();
    const conv = chat === "root" ? rootConv : coderConv;
    const topicId = chat === "root" ? "root" : "t-coder";
    const current = chat === "root" ? "kulo" : "coder";
    const other = chat === "root" ? "Coder" : "Kulo";
    await harness.commit(async tx => {
      (await tx.doc(KuloStateDoc)).tickets["T-pick"] = {
        id: "T-pick", commandId: "cmd-pick", title: "核对交接记录", goal: "核对", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 513, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: coderCid, createdAt: 1, updatedAt: 1,
      };
    }, BG);
    const caller = resolveScheduleCallerFromState((await harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: Number(conv.id), topicId, isAutomaticTurn: false,
    });
    const transfer = (grantedByEntryId: number, mode: "owner" | "supervisor", targetAgentId: string) =>
      harness.commit(tx => transferWorkAuthorityInTx(tx, {
        caller, targetKey: "ticket:T-pick", kind: "ticket", topicId: "t-coder", mode, targetAgentId, grantedByEntryId,
      }), BG);
    const assigned = await appendRealUserEntry(conv, "请 Designer 接手工单 T-pick", "assign");
    const before = await transfer(assigned, "owner", "designer");
    expect(before.ownerId).toBe("designer");
    const denied = { status: 403, code: "workspace_scope_denied" };
    for (const [i, text] of [`请 @${other} 接手工单 T-pick`, `请 ＠${other} 接手工单 T-pick`].entries()) {
      const entry = await appendRealUserEntry(conv, text, `literal-${i}`);
      await expect(transfer(entry, "owner", other.toLowerCase())).rejects.toMatchObject(denied);
    }
    const supervise = await appendRealUserEntry(conv, `帮我盯着工单 T-pick，联系人是 user@${other}.com`, "contact");
    await expect(transfer(supervise, "supervisor", other.toLowerCase())).rejects.toMatchObject(denied);
    const takeOver = await appendRealUserEntry(conv, "工单 T-pick 你来接手", "take-over");
    await expect(transfer(takeOver, "owner", other.toLowerCase())).rejects.toMatchObject(denied);
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.grants["ticket:T-pick"]).toEqual(before);
    expect((await transfer(supervise, "supervisor", current)).supervisors).toEqual([current]);
    expect((await transfer(takeOver, "owner", current)).ownerId).toBe(current);
  });

  it("13. Gate 2 R2 MF-04 & MF-13: binds user entry transfer receipt to exact (targetKey, targetAgentId, mode) blocking T-A->Kulo reuse for T-B->Designer, and enforces explicit preference intent + monotonic ABA revision CAS on MCP kulo_schedule(prefs_write)", async () => {
    // --- Part A: Exact `(grantedByEntryId, targetKey, targetAgentId, mode)` binding ---
    const { harness, rootConv, rootCid, coderCid, designerCid } = await openBareHarness();
    const now = 1_766_000_000_000;
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const base = {
        commandId: "cmd", scope: "read", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 501, runEpoch: 1, status: "running" as const, createdAt: now, updatedAt: now,
      };
      st.tickets["T-A"] = { ...base, id: "T-A", title: "工单A", goal: "A", role: "coder", originTopicId: "t-coder", originConversationId: coderCid };
      st.tickets["T-B"] = { ...base, id: "T-B", title: "工单B", goal: "B", role: "designer", originTopicId: "t-designer", originConversationId: designerCid };
    }, BG);
    const stSnap = (await harness.snapshot(KuloStateDoc, BG))!;
    const liveRoot = resolveScheduleCallerFromState(stSnap, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });

    const msgTaToKulo = await appendRealUserEntry(rootConv, "任务 T-A 你来接手", "mf04-ta-kulo", now + 10);
    const msgAmbiguousTargets = await appendRealUserEntry(rootConv, "任务 T-A 和 任务 T-B 你来接手", "mf04-ambig-t", now + 11);
    const msgAmbiguousAgents = await appendRealUserEntry(rootConv, "把任务 T-A 转交给 Coder 和 Designer 负责", "mf04-ambig-a", now + 12);
    const msgGenericTakeover = await appendRealUserEntry(rootConv, "@Kulo 这个任务你来接手", "mf04-generic-one-shot", now + 13);

    // Ambiguous target or recipient in user message -> 403!
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-A", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: msgAmbiguousTargets,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-A", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "coder", grantedByEntryId: msgAmbiguousAgents,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Before consuming `msgTaToKulo`, attempting to use `"任务 T-A 你来接手"` for `T-B` or `Designer` -> 403!
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-B", kind: "ticket", topicId: "t-designer",
      mode: "owner", targetAgentId: "designer", grantedByEntryId: msgTaToKulo,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-A", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "designer", grantedByEntryId: msgTaToKulo,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Unanchored generic message in `root` when BOTH `T-A` and `T-B` are open MUST Fail-Closed reject with 403!
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-A", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: msgGenericTakeover,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Positively bound `msgTaToKulo` ("任务 T-A 你来接手") succeeds for `T-A -> kulo` and CANNOT be reused for `T-B`!
    const grantTa = await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-A", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: msgTaToKulo,
    }, BG);
    expect(grantTa.ownerId).toBe("kulo");
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-B", kind: "ticket", topicId: "t-designer",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: msgTaToKulo,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-B", kind: "ticket", topicId: "t-designer",
      mode: "owner", targetAgentId: "designer", grantedByEntryId: msgTaToKulo,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // --- Part B: External MCP `kulo_schedule(prefs_write)` weather-turn rejection + A1 -> B2 -> rollback A3 ABA protection ---
    type McpCallOut = { isError: boolean; text: string; json?: Record<string, unknown> };
    let step: "weather_reject" | "write_a1" | "write_b2" | "rollback_a3" | "stale_aba" = "weather_reject";
    const out: Record<string, McpCallOut> = {};
    let a1Version: { directoryRevision: number; sha256: string | null } | undefined;
    let b2BackupId = "";

    const callTool = async (turn: FakeAcpTurnContext, name: string, args: Record<string, unknown>): Promise<McpCallOut> => {
      const res = await callMcpJsonRpc(turn.mcpUrl!, turn.mcpAuth!, {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
      });
      const body = res.body as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      const text = body.result?.content?.[0]?.text ?? "";
      return { isError: Boolean(body.result?.isError), text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
    };

    const { hub, setBrainProvider } = await openTriEngineHub({
      onAcpTurn: async (turn) => {
        if (step === "weather_reject") {
          const r = await callTool(turn, "kulo_schedule", { action: "prefs_read" });
          const v = r.json!.version as { directoryRevision: number; sha256: string | null };
          out.weatherWrite = await callTool(turn, "kulo_schedule", {
            action: "prefs_write", content: "# 主动提醒偏好\n- 22:00-08:00 静默免打扰\n",
            summary: "天气回合偷写偏好", directory_revision: v.directoryRevision, expected_sha256: v.sha256 ?? "missing",
          });
        } else if (step === "write_a1") {
          const r0 = await callTool(turn, "kulo_schedule", { action: "prefs_read" });
          const v0 = r0.json!.version as { directoryRevision: number; sha256: string | null };
          out.wA1 = await callTool(turn, "kulo_schedule", {
            action: "prefs_write", content: "# 主动提醒偏好\n- 营销推广免打扰\n",
            summary: "写入 A1", directory_revision: v0.directoryRevision, expected_sha256: v0.sha256 ?? "missing",
          });
          const rA1 = await callTool(turn, "kulo_schedule", { action: "prefs_read" });
          a1Version = rA1.json!.version as { directoryRevision: number; sha256: string | null };
        } else if (step === "write_b2") {
          const r1 = await callTool(turn, "kulo_schedule", { action: "prefs_read" });
          const v1 = r1.json!.version as { directoryRevision: number; sha256: string | null };
          out.wB2 = await callTool(turn, "kulo_schedule", {
            action: "prefs_write", content: "# 主动提醒偏好\n- 营销推广免打扰\n- 关闭早报提醒\n",
            summary: "写入 B2", directory_revision: v1.directoryRevision, expected_sha256: v1.sha256 ?? "missing",
          });
          b2BackupId = String(out.wB2.json?.backupId ?? "");
        } else if (step === "rollback_a3") {
          const r2 = await callTool(turn, "kulo_schedule", { action: "prefs_read" });
          const v2 = r2.json!.version as { directoryRevision: number; sha256: string | null };
          out.wA3 = await callTool(turn, "kulo_schedule", {
            action: "prefs_write", backup_id: b2BackupId,
            summary: "回滚到 A3", directory_revision: v2.directoryRevision, expected_sha256: v2.sha256 ?? "missing",
          });
        } else if (step === "stale_aba") {
          // 1) Stale A1 snapshot WITHOUT reading A3 -> REJECTED (409)!
          out.staleCold = await callTool(turn, "kulo_schedule", {
            action: "prefs_write", content: "# 主动提醒偏好\n- 旧 A1 覆盖篡改\n",
            summary: "旧 A1 盲写", directory_revision: a1Version!.directoryRevision, expected_sha256: a1Version!.sha256 ?? "missing",
          });
          // 2) Stale explicit `plan_version: 1` even AFTER `prefs_read` -> REJECTED (409)!
          await callTool(turn, "kulo_schedule", { action: "prefs_read" });
          out.staleExplicitRev = await callTool(turn, "kulo_schedule", {
            action: "prefs_write", content: "# 主动提醒偏好\n- 旧版本 1 篡改\n",
            summary: "旧版本 1", directory_revision: a1Version!.directoryRevision,
            expected_sha256: a1Version!.sha256 ?? "missing", plan_version: 1,
          });
          // 3) Current monotonic revision `plan_version: 3` -> SUCCEEDS (`rev = 4`)!
          out.freshRev3 = await callTool(turn, "kulo_schedule", {
            action: "prefs_write", content: "# 主动提醒偏好\n- 23:00 到 07:30 静默免打扰\n",
            summary: "合法版本 3 更新", directory_revision: a1Version!.directoryRevision,
            expected_sha256: a1Version!.sha256 ?? "missing", plan_version: 3,
          });
        }
        turn.emitText("ok");
        turn.finish("end_turn");
      },
    });
    await setBrainProvider("acp:antigravity");

    // 1. Ordinary weather question MUST reject `prefs_write` with 403!
    step = "weather_reject";
    await sendAndWait(hub, "今天天气怎么样？适合出门散步吗？", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    expect(out.weatherWrite?.isError).toBe(true);
    expect(out.weatherWrite?.text).toContain("禁止顺手改写偏好");
    expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision ?? 0).toBe(0);

    // 2. A1 (rev 1) -> B2 (rev 2) -> Rollback A3 (rev 3, identical sha256 to A1!) -> Stale A1 rejected, fresh rev 3 accepted!
    step = "write_a1";
    await sendAndWait(hub, "以后营销推广类消息免打扰别主动提醒我", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    expect(out.wA1?.isError).toBe(false);
    expect(out.wA1?.json?.proactivePreferencesRevision).toBe(1);

    step = "write_b2";
    await sendAndWait(hub, "帮我关闭早报提醒偏好", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    expect(out.wB2?.isError).toBe(false);
    expect(out.wB2?.json?.proactivePreferencesRevision).toBe(2);
    expect(b2BackupId).toContain("proactive-preferences.md.");

    step = "rollback_a3";
    await sendAndWait(hub, "回滚刚才的主动提醒偏好设置", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    expect(out.wA3?.isError).toBe(false);
    expect(out.wA3?.json?.proactivePreferencesRevision).toBe(3);
    expect((out.wA3?.json?.version as { sha256: string }).sha256).toBe(a1Version?.sha256);

    step = "stale_aba";
    await sendAndWait(hub, "把静默免打扰时段改成 23:00 到 07:30", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    expect(out.staleCold?.isError).toBe(true);
    expect(out.staleExplicitRev?.isError).toBe(true);
    expect(out.freshRev3?.isError).toBe(false);
    expect(out.freshRev3?.json?.proactivePreferencesRevision).toBe(4);
  });

  it("14. Gate 2 R2 MF-05, MF-06 & MF-07/11: preserves group control on supervisor & fails closed on drifted owner transfer, blocks revoked Coder stopTicket in final Tx while keeping cross-conv steer caller provenance, invalidates grants on Kulo Pi->Antigravity switch, filters forgotten tombstones in kulo_tasks(status), and enforces attach_next topic-conversation mapping", async () => {
    let mcpRunner: ((helpers: { invoke: (name: P.MainBrainMcpToolName, args: Record<string, unknown>) => Promise<unknown> }) => Promise<void>) | undefined;
    let mcpErr: unknown;
    let triggerBuiltinCoderStopTicketId: string | undefined;
    const { hub, seenApiRequests, setBrainProvider, getMainBrainHandler, getLastMainBrainReq } = await openTriEngineHub({
      onApiTurn: (req, idx) => {
        if (triggerBuiltinCoderStopTicketId && collectContextTools(req).has("kulo_stop")) {
          const tid = triggerBuiltinCoderStopTicketId;
          triggerBuiltinCoderStopTicketId = undefined;
          return toolTurn("kulo_stop", { ticket_id: tid, reason: "旧内置 Coder 会话调用真实 kulo_stop" });
        }
        return txt(`r2-api-${idx}`);
      },
      onAcpTurn: async (turn, idx) => {
        try {
          if (mcpRunner) {
            const fn = mcpRunner;
            mcpRunner = undefined;
            const req = getLastMainBrainReq()!;
            const handler = getMainBrainHandler()!;
            await fn({
              invoke: (name, args) => handler({
                envId: "local", runId: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch,
                cwd: ".", conversationId: req.mainBrain!.conversationId, turnToken: req.mainBrain!.turnToken,
                scopeKind: "main", allowSubagents: false, name, args,
              }),
            });
          }
        } catch (err) {
          mcpErr = err;
        } finally {
          turn.emitText(`r2-acp-${idx}`);
          turn.finish("end_turn");
        }
      },
    });
    await setBrainProvider("acp:pi");

    const rootCid = Number(hub.rootConversation.id);
    const coder = await hub.collaboration.saveAgent({
      name: "Coder", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const designer = await hub.collaboration.saveAgent({
      name: "Designer", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const group = await hub.collaboration.saveTopic({ title: "联合攻坚群", members: ["kulo", coder.id, designer.id] });
    const stInit = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const coderCid = stInit.topics![coder.topicId]!.conversationId;
    const designerCid = stInit.topics![designer.topicId]!.conversationId;
    const groupCid = stInit.topics![group.id]!.conversationId;
    const groupConv = (await hub.harness.conversation(groupCid as never, BG))!;

    // --- (a) MF-07/11: `attach_next` strict `topicId <-> conversationId` validation ---
    await expect(executeWorkHandoff(hub.harness, {
      disposition: "attach_next", key: "smuggle-coder-to-root",
      topicId: coder.topicId, conversationId: rootCid, summary: "企图把 Coder 私聊待办偷渡进 root",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(enqueuePrivateAttachNext(hub.harness, {
      topicId: coder.topicId, conversationId: rootCid, summary: "直接调 enqueue 企图跨会话写入",
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Even if tampered directly in storage, `selectPendingAttachNext` with live `state` blocks cross-topic injection!
    await hub.harness.commit(async (tx) => {
      const pd = await tx.doc(ProactiveDeliveryDoc);
      pd.attachNext[String(rootCid)] = [{
        id: "tampered-attach", revision: 1, conversationId: rootCid, topicId: coder.topicId,
        projectScope: null, summary: "篡改注入的 Coder 私聊事项", createdAt: Date.now(),
      }];
    }, BG);
    const liveStateForAttach = await hub.harness.snapshot(KuloStateDoc, BG);
    expect(selectPendingAttachNext(await hub.harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, liveStateForAttach)).toEqual({
      ids: [], tokens: [], block: "",
    });
    await hub.harness.commit(async (tx) => { delete (await tx.doc(ProactiveDeliveryDoc)).attachNext[String(rootCid)]; }, BG);

    // --- (b) MF-05: Group-chat ticket delegated to Coder -> `"supervisor"` ("帮我盯一下") MUST preserve `groupCid` control and NEVER grant `coderCid` control! ---
    const now = Date.now();
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-grp-coder"] = {
        id: "T-grp-coder", commandId: "cmd-grp-c", title: "群聊委派网关重构", goal: "重构", scope: "read", role: "coder",
        status: "blocked", envId: "local", workspaceDir: "/tmp", workerConversationId: 601, runEpoch: 1,
        originTopicId: group.id, originConversationId: groupCid, createdAt: now, updatedAt: now,
        memberExecution: {
          version: 1, memberId: coder.id, name: "Coder", authorId: "kulo", mode: "delegated", scope: "topic",
          instructions: "", grantKey: "gk-grp", assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
        },
      };
    }, BG);
    await hub.harness.commit(async (tx) => {
      await assertTicketOperationInTx(tx, "T-grp-coder", groupCid);
      await expect(assertTicketOperationInTx(tx, "T-grp-coder", coderCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);

    const grpSupEid = await appendRealUserEntry(groupConv, "请 Designer 帮我盯一下任务 T-grp-coder", "grp-sup-e1");
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const grpCaller = resolveScheduleCallerFromState(st, { conversationId: groupCid, topicId: group.id, isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller: grpCaller, targetKey: "ticket:T-grp-coder", kind: "ticket", topicId: group.id,
        mode: "supervisor", targetAgentId: designer.id, grantedByEntryId: grpSupEid,
      });
    }, BG);

    // After `"supervisor"` ("帮我盯一下"): `groupCid` STILL holds `control = true`, `coderCid` STILL gets 403 (`control = false`), `designerCid` gets 403 on control (`follow = true, control = false`)!
    await hub.harness.commit(async (tx) => {
      const [st, asst, handoff] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
      await assertTicketOperationInTx(tx, "T-grp-coder", groupCid);
      await expect(assertTicketOperationInTx(tx, "T-grp-coder", coderCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
      await expect(assertTicketOperationInTx(tx, "T-grp-coder", designerCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
      const coderDmCaller = resolveScheduleCallerFromState(st, { conversationId: coderCid, topicId: coder.topicId, isAutomaticTurn: false });
      const desDmCaller = resolveScheduleCallerFromState(st, { conversationId: designerCid, topicId: designer.topicId, isAutomaticTurn: false });
      expect(evaluateCrossAgentWorkAuthority(st, asst, coderDmCaller, {
        targetKey: "ticket:T-grp-coder", kind: "ticket", topicId: group.id, delegatedById: "kulo",
      }, handoff.grants["ticket:T-grp-coder"]).control).toBe(false);
      expect(evaluateCrossAgentWorkAuthority(st, asst, desDmCaller, {
        targetKey: "ticket:T-grp-coder", kind: "ticket", topicId: group.id, delegatedById: "kulo",
      }, handoff.grants["ticket:T-grp-coder"])).toMatchObject({ follow: true, summary: true, control: false, role: "supervisor" });
    }, BG);

    // --- (c) MF-05 + MF-06: Real `stopTicket` Tx enforcement, cross-conv `steer` provenance, Kulo Pi->Antigravity grant invalidation & Fail-Closed, and `kulo_tasks(status)` forgotten tombstone filtering ---
    const dispatched = await hub.dispatchTicket({
      commandId: "cmd-r2-real-stop", title: "结算引擎核验", goal: "核验流水", scope: "只读",
      envId: "local", originConversationId: coderCid, inlineWaitMs: 0,
    }, BG);
    const realTid = dispatched.id;
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[realTid];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const tk = st.tickets[realTid]!;
      tk.status = "blocked";
      delete tk.waiting; delete tk.finalRelay; delete tk.finalRelayPending; delete tk.deliveryClaim;
      // Also seed a native root ticket containing a soon-to-be-forgotten tombstone term!
      st.tickets["T-root-tombstone"] = {
        id: "T-root-tombstone", commandId: "cmd-tomb", title: "绝密废案青龙专项", goal: "青龙", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 602, runEpoch: 1,
        originTopicId: "root", originConversationId: rootCid, createdAt: now, updatedAt: now + 500,
        relayAssistant: JSON.parse(JSON.stringify(st.topics!.root!.assistant)),
      };
    }, BG);
    await hub.personality.forgetFromPersonalDocs("绝密废案青龙", "用户要求彻底遗忘青龙专项");

    // Transfer `realTid` `"owner"` to Kulo while Kulo is on `acp:pi`, verify:
    // 1) `kulo_tasks(status)` sees `realTid` and NEVER leaks `"绝密废案青龙"`!
    // 2) Old Coder conversation (`coderCid`) calling REAL `hub.stopTicket(...)` is rejected with 403 `ticket_scope_denied` in the final Tx!
    // 3) Cross-conversation `steer` from an automatic entry in `root` is rejected with 403 (proving `originConversationId` & `originTurn` are preserved, NOT stripped!), while real user turn `steer` succeeds!
    const coderConv = (await hub.harness.conversation(coderCid as never, BG))!;
    const coderUserEid = await appendRealUserEntry(coderConv, "我要停止之前的对账工单", "coder-real-stop-turn");
    const autoRootSub = await hub.rootConversation.submit({
      type: "write", requestId: "kulo:auto-probe-steer",
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", requestId: "kulo:auto-probe-steer" } } as never,
    }, BG);
    const autoRootEid = Number(((await autoRootSub.wait(BG)) as { entry?: EntryId }).entry);

    let statusDumpUnderPi = "";
    mcpRunner = async ({ invoke }) => {
      await invoke("kulo_tasks", { action: "transfer", task_id: realTid, member_id: "kulo", mode: "owner" });
      const stRes = await invoke("kulo_tasks", { action: "status" });
      statusDumpUnderPi = JSON.stringify(stRes);

      // Revoked `coderCid` calling REAL `hub.stopTicket` with valid user `originTurn` MUST fail in final Tx with 403 `ticket_scope_denied`!
      await expect(hub.stopTicket(
        realTid, "旧 Coder 会话企图绕过 MCP 直接停单", BG, undefined,
        { conversationId: coderCid, originTurn: { conversationId: coderCid, inputEntryIds: [coderUserEid] } },
      )).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
      expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[realTid]?.status).toBe("blocked");

      // Automatic turn in `rootCid` attempting cross-conversation `steer` MUST fail with 403!
      await expect(hub.steerTicket({
        commandId: "auto-cross-steer-blocked", ticketId: realTid, text: "后台自动回合越权跨会话推进",
        originConversationId: rootCid, originTurn: { conversationId: rootCid, inputEntryIds: [autoRootEid] },
      }, BG)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });

      // Real foreground user turn `steer` via MCP succeeds while preserving `originConversationId` & `originTurn`!
      const steered = await invoke("kulo_tasks", { action: "steer", task_id: realTid, text: "新负责人合法推进核对" }) as { ticket: { id: string } };
      expect(steered.ticket.id).toBe(realTid);
    };
    mcpErr = undefined;
    const prePiAsst = (await hub.getTopicView("root", BG)).messages.filter((m) => m.role === "assistant").length;
    await sendAndWait(hub, `任务 ${realTid} 接下来由你接手负责`, { topicId: "root" });
    await waitFor(async () => {
      const v = await hub.getTopicView("root", BG);
      return !v.live.busy && v.messages.filter((m) => m.role === "assistant").length > prePiAsst;
    }, 6_000);
    if (mcpErr) throw mcpErr;

    expect(statusDumpUnderPi).toContain(realTid);
    expect(statusDumpUnderPi).not.toContain("绝密废案青龙");
    expect(statusDumpUnderPi).not.toContain("T-root-tombstone");

    // Re-park `realTid` to `blocked` and now switch recipient Kulo from `acp:pi` -> `acp:antigravity` AND bump `assistantRevision` + `bindingRevision`!
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[realTid];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[realTid]!;
      tk.status = "blocked";
      delete tk.waiting; delete tk.finalRelay; delete tk.finalRelayPending; delete tk.deliveryClaim;
    }, BG);

    await setBrainProvider("acp:antigravity");
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      if (st.topics?.root) st.topics.root.assistantRevision = (st.topics.root.assistantRevision ?? 0) + 1;
      if (st.workspaceAgents?.kulo) st.workspaceAgents.kulo.bindingRevision = (st.workspaceAgents.kulo.bindingRevision ?? 1) + 1;
    }, BG);

    // MF-06 + MF-05 Fail-Closed:
    // 1) Old grant is invalidated on recipient Kulo's Pi -> Antigravity switch: Kulo can NO LONGER see `realTid` in `status` or steer/stop it!
    // 2) Fail-Closed: Old `coderCid` ALSO remains `control = false` (403 on BOTH `assertTicketOperationInTx` and `hub.stopTicket`) — ZERO automatic fallback!
    let statusAfterSwitch = "";
    mcpRunner = async ({ invoke }) => {
      statusAfterSwitch = JSON.stringify(await invoke("kulo_tasks", { action: "status" }));
      await expect(invoke("kulo_tasks", { action: "steer", task_id: realTid, text: "切换底座后旧授权推进" })).rejects.toMatchObject({ code: "ticket_scope_denied" });
      await expect(invoke("kulo_tasks", { action: "stop", task_id: realTid, reason: "切换底座后旧授权停止" })).rejects.toMatchObject({ code: "ticket_scope_denied" });
    };
    mcpErr = undefined;
    const preAgyAsst = (await hub.getTopicView("root", BG)).messages.filter((m) => m.role === "assistant").length;
    await sendAndWait(hub, "现在有哪些任务在跑？", { topicId: "root" });
    await waitFor(async () => {
      const v = await hub.getTopicView("root", BG);
      return !v.live.busy && v.messages.filter((m) => m.role === "assistant").length > preAgyAsst;
    }, 6_000);
    if (mcpErr) throw mcpErr;

    expect(statusAfterSwitch).not.toContain(realTid);
    expect(statusAfterSwitch).not.toContain("绝密废案青龙");
    await hub.harness.commit(async (tx) => {
      await expect(assertTicketOperationInTx(tx, realTid, rootCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
      await expect(assertTicketOperationInTx(tx, realTid, coderCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);
    await expect(hub.stopTicket(
      realTid, "授权失效后旧 Coder 企图回退夺回停单权", BG, undefined,
      { conversationId: coderCid, originTurn: { conversationId: coderCid, inputEntryIds: [coderUserEid] } },
    )).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });

    // Also exercise REAL built-in `pi-durable` `kulo_stop` tool call from `coder.topicId` (`toolTaskId` path)!
    seenApiRequests.length = 0;
    triggerBuiltinCoderStopTicketId = realTid;
    const preEntriesCount = (await coderConv.entries({ order: "ascending" }, 50, undefined, BG)).items.length;
    await sendAndWait(hub, `请把任务 ${realTid} 停掉`, { topicId: coder.topicId });
    await waitFor(async () => {
      if (seenApiRequests.length < 2) return false;
      const items = (await coderConv.entries({ order: "ascending" }, 50, undefined, BG)).items;
      return items.length > preEntriesCount && items.at(-1)?.kind === AssistantEntry.kind;
    }, 6_000);
    expect(JSON.stringify(seenApiRequests.map((r) => r.messages))).toContain("访问权限已变更");
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[realTid]?.status).toBe("blocked");
  });

  it("15. Gate 2 R3 (#285 MF-08, MF-03, MF-10a/b, MF-04, MF-05/06, MF-05 ABA CAS & MF-06/07/11): closes all remaining obligation attribution, regressed-clock grant revision, native Goal & contextOnly relay recovery, positive topic/ticket binding, dead-owner resurrection, stop/steer ABA CAS, and attach_next receiverAuthEpoch counterexamples", async () => {
    const { harness, rootConv, coderConv, designerConv, rootCid, coderCid, designerCid } = await openBareHarness();
    const now = 1_768_000_000_000;

    // --- 1. #285 MF-08: (a) Post-commitment unattributed weather pub rejected; (b) conflicting obligation selector -> 409; (c) g2 rejects post-g1-failure pre-g2 pub ---
    await harness.commit(async (tx) => {
      await recordWorkCommitmentInTx(tx, {
        id: "commit-r3-refund", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "核实退款到账并告知用户", epistemic: "confirmed", evidenceRefs: ["ev:r3-refund"],
        recordedAt: now + 10, status: "owed", now: now + 10,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-r3-flight", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "确认机票改签出票并告知用户", epistemic: "confirmed", evidenceRefs: ["ev:r3-flight"],
        recordedAt: now + 12, status: "owed", now: now + 12,
      });
    }, BG);

    // (1a) Subsequent unrelated weather publication (created AFTER commitment!) MUST NOT settle refund commitment!
    const postWeatherEid = await appendRealPublicationEntry(rootConv, "今日上海多云转晴，气温 25 度", "weather-post-commit", now + 50);
    const postWeatherAttempt = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r3-refund-deliv", wakeId: "wake-r3-refund", target: "root",
      commitmentId: "commit-r3-refund", requested: true, deliveryStatus: "published",
      publicationRef: publicationRef(rootCid, postWeatherEid), summary: "企图用承诺之后发布的天气消息结清退款", now: now + 60,
    }, BG);
    expect(postWeatherAttempt.deliveryRecord?.deliveryStatus).toBe("owed");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-r3-refund"]?.status).toBe("owed");

    // Settle refund with genuinely attributed publication:
    const refundDelivKey = proactiveDeliveryKey("wake-r3-refund", "root", 1);
    const attrRefundEid = await appendRealPublicationEntry(rootConv, "退款 520 元已到账", "attr-refund-pub", now + 80, {
      commitmentId: "commit-r3-refund",
      deliveryKey: refundDelivKey,
    });
    const attrRefundRef = publicationRef(rootCid, attrRefundEid);
    const settledRefund = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r3-refund-deliv", wakeId: "wake-r3-refund", target: "root",
      commitmentId: "commit-r3-refund", requested: true, deliveryStatus: "published",
      publicationRef: attrRefundRef, summary: "退款正式结清", now: now + 90,
    }, BG);
    expect(settledRefund.deliveryRecord?.deliveryStatus).toBe("published");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-r3-refund"]?.status).toBe("fulfilled");

    // (1b) Flight commitment passing Refund's `deliveryKey` OR `wakeId` MUST throw 409 `conflicting_obligation_selector`!
    await expect(executeWorkHandoff(harness, {
      disposition: "deliver", key: "r3-flight-steal-key", deliveryKey: refundDelivKey,
      commitmentId: "commit-r3-flight", requested: true, deliveryStatus: "published",
      publicationRef: attrRefundRef, summary: "机票承诺企图指定退款 deliveryKey 借用凭据", now: now + 95,
    }, BG)).rejects.toMatchObject({ status: 409, code: "conflicting_obligation_selector" });
    await expect(executeWorkHandoff(harness, {
      disposition: "deliver", key: "r3-flight-steal-wake", wakeId: "wake-r3-refund", target: "root",
      commitmentId: "commit-r3-flight", requested: true, deliveryStatus: "published",
      publicationRef: attrRefundRef, summary: "机票承诺企图指定退款 wakeId 借用凭据", now: now + 96,
    }, BG)).rejects.toMatchObject({ status: 409, code: "conflicting_obligation_selector" });
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-r3-flight"]?.status).toBe("owed");

    // (1c) Generation watermark (`no Math.min`): g1 fails -> pub written after g1 failure & before g2 creation -> g2 MUST reject it!
    const g1GenKey = proactiveDeliveryKey("wake-r3-gen", "root", 1);
    const g2GenKey = proactiveDeliveryKey("wake-r3-gen", "root", 2);
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-r3-gen", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-r3-gen", situationKey: "sit:r3-gen", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "分代水位测试", summary: "g1", preExistingOwed: true, ruleIds: ["r-gen"],
        requestId: "kulo:r3-gen:1", deliveryStatus: "owed", createdAt: now + 100, updatedAt: now + 100,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-r3-gen", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "严格校验当前代次因果水位", epistemic: "confirmed", evidenceRefs: ["ev:r3-gen"],
        recordedAt: now + 100, status: "owed", deliveryRecordKey: g1GenKey, now: now + 100,
      });
      await settleProactiveDeliveryInTx(tx, g1GenKey, { reviewOutcome: "failed", outcomeReason: "g1_err", now: now + 110 });
    }, BG);
    // Publication written AFTER g1 failed (`now + 120`), BEFORE g2 is created (`now + 150`) — even carrying `wakeId: "wake-r3-gen"`!
    const betweenPubEid = await appendRealPublicationEntry(rootConv, "g1失败后、g2创建前的旧发布", "between-g1-g2", now + 120, {
      wakeId: "wake-r3-gen",
    });
    const g2Admitted = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r3-gen-retry", wakeId: "wake-r3-gen", target: "root",
      commitmentId: "commit-r3-gen", requested: true, summary: "创建 g2", now: now + 150,
    }, BG);
    expect(g2Admitted.deliveryRecord?.key).toBe(g2GenKey);
    expect(g2Admitted.deliveryRecord?.baselineEntryId).toBeGreaterThanOrEqual(betweenPubEid);

    const claimPreG2 = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r3-gen-claim-stale", wakeId: "wake-r3-gen", target: "root",
      commitmentId: "commit-r3-gen", deliveryStatus: "published",
      publicationRef: publicationRef(rootCid, betweenPubEid), summary: "g2 企图认领 g2 创建前的发布", now: now + 160,
    }, BG);
    expect(claimPreG2.deliveryRecord?.deliveryStatus).toBe("owed");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-r3-gen"]?.status).toBe("owed");

    const postG2PubEid = await appendRealPublicationEntry(rootConv, "g2 创建后的真实新发布", "after-g2", now + 170, {
      deliveryKey: g2GenKey,
      commitmentId: "commit-r3-gen",
    });
    const claimPostG2 = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r3-gen-claim-fresh", wakeId: "wake-r3-gen", target: "root",
      commitmentId: "commit-r3-gen", deliveryStatus: "published",
      publicationRef: publicationRef(rootCid, postG2PubEid), summary: "g2 认领当前代次发布", now: now + 180,
    }, BG);
    expect(claimPostG2.deliveryRecord?.deliveryStatus).toBe("published");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-r3-gen"]?.status).toBe("fulfilled");

    // --- 2. #285 MF-03: Monotonic `grant.revision` under regressed simulated clock (100 -> 99) + transaction rollback on Goal sync conflict ---
    await harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "G-r3-clock", topicId: "t-coder", conversationId: coderCid, owner: "coder",
        userWords: "压测时钟回退下授权同步", assistantDistillation: "时钟回退授权同步",
        stopCondition: "完成同步", deliveryTarget: "t-coder", now: 80,
      });
    }, BG);
    const stForClock = (await harness.snapshot(KuloStateDoc, BG))!;
    const rootCallerClock = resolveScheduleCallerFromState(stForClock, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
    const supClockE1 = await appendRealUserEntry(rootConv, "帮我盯着目标 G-r3-clock", "r3-clock-e1", 90);
    const supClockE2 = await appendRealUserEntry(rootConv, "让 Designer 帮我监督目标 G-r3-clock", "r3-clock-e2", 95);

    const gSup1 = await transferWorkAuthority(harness, {
      caller: rootCallerClock, targetKey: "goal:G-r3-clock", kind: "goal", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "kulo", grantedByEntryId: supClockE1, now: 100,
    }, BG);
    // Simulated clock steps BACKWARDS from 100 -> 99 on second supervisor addition in same generation!
    const gSup2 = await transferWorkAuthority(harness, {
      caller: rootCallerClock, targetKey: "goal:G-r3-clock", kind: "goal", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "designer", grantedByEntryId: supClockE2, now: 99,
    }, BG);
    expect(gSup2.revision!).toBeGreaterThan(gSup1.revision!);
    expect(gSup2.supervisors.sort()).toEqual(["designer", "kulo"]);
    const goalAfterClockBack = (await harness.snapshot(WorkContinuityDoc, BG))!.goals["G-r3-clock"]!;
    expect(goalAfterClockBack.supervisors.sort()).toEqual(["designer", "kulo"]);
    const resynced = await harness.commit((tx) => syncGoalAuthorityFromGrantInTx(tx, {
      goalId: "G-r3-clock", grant: gSup2, now: 99,
    }), BG);
    expect(resynced?.supervisors.sort()).toEqual(["designer", "kulo"]);

    // Force a Goal sync conflict (`goalGenerationHighWater` ahead of grant) -> entire `transferWorkAuthority` tx MUST roll back!
    await harness.commit(async (tx) => {
      (await tx.doc(WorkContinuityDoc)).goalGenerationHighWater!["G-r3-clock"] = 99;
    }, BG);
    const rollbackEntryId = await appendRealUserEntry(rootConv, "目标 G-r3-clock 你来接手", "r3-clock-rollback", 120);
    await expect(transferWorkAuthority(harness, {
      caller: rootCallerClock, targetKey: "goal:G-r3-clock", kind: "goal", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: rollbackEntryId, now: 121,
    }, BG)).rejects.toMatchObject({ status: 409, code: "goal_authority_sync_failed" });
    // Grant in `WorkHandoffDoc` MUST NOT have split from `GoalRecord`!
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.grants["goal:G-r3-clock"]?.ownerId).toBe("coder");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.goals["G-r3-clock"]?.owner).toBe("coder");

    // --- 3. #285 MF-04 & MF-05/06 on Bare Harness: topic:t-coder vs ticket:T-B rejection, child supervisor inherits transferred topic owner, and dead-owner resurrection blocked with 409 ---
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const baseTk = {
        commandId: "cmd", scope: "read", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 701, runEpoch: 1, status: "running" as const, createdAt: now, updatedAt: now,
      };
      st.tickets["T-r3-A"] = { ...baseTk, id: "T-r3-A", title: "Coder子工单A", goal: "A", role: "coder", originTopicId: "t-coder", originConversationId: coderCid };
      st.tickets["T-r3-B"] = { ...baseTk, id: "T-r3-B", title: "Designer工单B", goal: "B", role: "designer", originTopicId: "t-designer", originConversationId: designerCid };
    }, BG);
    const topicTakeoverEid = await appendRealUserEntry(rootConv, "请接手话题 topic:t-coder", "r3-mf04-topic-msg", now + 200);
    // Requesting Designer's `ticket:T-r3-B` against `"请接手话题 topic:t-coder"` MUST reject with 403!
    await expect(transferWorkAuthority(harness, {
      caller: rootCallerClock, targetKey: "ticket:T-r3-B", kind: "ticket", topicId: "t-designer",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: topicTakeoverEid, now: now + 201,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // Requesting matching `topic:t-coder` succeeds and gives Kulo control over `t-coder` and its child ticket `T-r3-A`!
    const topicOwnerGrant = await transferWorkAuthority(harness, {
      caller: rootCallerClock, targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: topicTakeoverEid, now: now + 202,
    }, BG);
    expect(topicOwnerGrant.ownerId).toBe("kulo");

    // MF-05/06 ①: Adding `"supervisor"` (`designer`) to child ticket `T-r3-A` under transferred `topic:t-coder` MUST inherit `ownerId: "kulo"` (NEVER revert control to `coder`!)
    const childSupEid = await appendRealUserEntry(rootConv, "让 Designer 帮我盯一下工单 T-r3-A", "r3-mf05-child-sup", now + 210);
    const childSupGrant = await transferWorkAuthority(harness, {
      caller: rootCallerClock, targetKey: "ticket:T-r3-A", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "designer", grantedByEntryId: childSupEid, now: now + 211,
    }, BG);
    expect(childSupGrant.ownerId).toBe("kulo");
    expect(childSupGrant.ownerTransferred).toBe(true);
    expect(childSupGrant.supervisors).toContain("designer");
    await harness.commit(async (tx) => {
      await assertTicketOperationInTx(tx, "T-r3-A", rootCid);
      await expect(assertTicketOperationInTx(tx, "T-r3-A", coderCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
      await expect(assertTicketOperationInTx(tx, "T-r3-A", designerCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);

    // MF-05/06 ②: Simulate Kulo MainBrain switch (`Pi -> Antigravity` + `assistantRevision` bump) invalidating `kulo`'s `"owner"` grant -> adding `"supervisor"` MUST throw 409 and NEVER resurrect `kulo`'s dead `"owner"`!
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics!.root!.assistantRevision = (st.topics!.root!.assistantRevision ?? 0) + 1;
      st.topics!.root!.assistant = {
        defaultModel: "", thinkingLevel: "medium",
        mainBrain: { provider: "acp:antigravity", clientId: "antigravity:local", modelId: "gemini-4-neon", thinkingLevel: "medium" },
      };
    }, BG);
    await harness.commit(async (tx) => {
      await expect(assertTicketOperationInTx(tx, "T-r3-A", rootCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
      await expect(assertTicketOperationInTx(tx, "T-r3-A", coderCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);
    const resurrectAttemptEid = await appendRealUserEntry(designerConv, "帮我盯一下工单 T-r3-A", "r3-no-resurrect", now + 220);
    const liveDesigner = resolveScheduleCallerFromState((await harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: designerCid, topicId: "t-designer", isAutomaticTurn: false,
    });
    void coderConv;
    await expect(transferWorkAuthority(harness, {
      caller: rootCallerClock, targetKey: "ticket:T-r3-A", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "designer", grantedByEntryId: childSupEid, now: now + 221,
    }, BG)).resolves.toBeDefined(); // same entry idempotent receipt only returns old stale grant
    const freshResurrectEid = await appendRealUserEntry(rootConv, "让 Coder 帮我监督工单 T-r3-A", "r3-fresh-resurrect", now + 222);
    await expect(transferWorkAuthority(harness, {
      caller: rootCallerClock, targetKey: "ticket:T-r3-A", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "coder", grantedByEntryId: freshResurrectEid, now: now + 223,
    }, BG)).rejects.toMatchObject({ status: 409, code: "stale_owner_grant" });
    void resurrectAttemptEid; void liveDesigner;
    // Control remains Fail-Closed (neither Kulo nor Coder resurrected)!
    await harness.commit(async (tx) => {
      await expect(assertTicketOperationInTx(tx, "T-r3-A", rootCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
      await expect(assertTicketOperationInTx(tx, "T-r3-A", coderCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);

    // --- 4. Real Hub Integration: MF-10a (native Coder Goal early receipt), MF-10b (external Pi contextOnly relay failure & recovery), MF-04 MCP, MF-05 ABA g1->g2->g3 stop/steer CAS, & MF-06/07/11 attach_next receiverAuthEpoch ---
    let mcpHook: ((helpers: { invoke: (name: P.MainBrainMcpToolName, args: Record<string, unknown>) => Promise<unknown> }) => Promise<void>) | undefined;
    let mcpHookErr: unknown;
    const { hub, acp, setBrainProvider, getMainBrainHandler, getLastMainBrainReq } = await openTriEngineHub({
      onApiTurn: (_req, idx) => txt(`r3-builtin-member-${idx}`),
      onAcpTurn: async (turn, idx) => {
        try {
          if (mcpHook) {
            const fn = mcpHook;
            mcpHook = undefined;
            const req = getLastMainBrainReq()!;
            const handler = getMainBrainHandler()!;
            await fn({
              invoke: (name, args) => handler({
                envId: "local", runId: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch,
                cwd: ".", conversationId: req.mainBrain!.conversationId, turnToken: req.mainBrain!.turnToken,
                scopeKind: "main", allowSubagents: false, name, args,
              }),
            });
          }
        } catch (err) {
          mcpHookErr = err;
        } finally {
          turn.emitText(`r3-acp-${idx}`);
          turn.finish("end_turn");
        }
      },
    });
    await setBrainProvider("acp:pi");
    const hubRootCid = Number(hub.rootConversation.id);
    const coder = await hub.collaboration.saveAgent({
      name: "Coder", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const designer = await hub.collaboration.saveAgent({
      name: "Designer", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const stHub0 = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const hubCoderCid = stHub0.topics![coder.topicId]!.conversationId;
    const hubCoderConv = (await hub.harness.conversation(hubCoderCid as never, BG))!;

    // (4a) MF-10a: Coder's own native un-transferred Goal receives early receipt -> wakes Coder cleanly, AND gated/rejected wake NEVER marks check_back `completed`!
    const tsHub = Date.now();
    await hub.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "G-coder-native", topicId: coder.topicId, conversationId: hubCoderCid, owner: coder.id,
        userWords: "Coder 自建自管目标", assistantDistillation: "Coder 原生未移交目标",
        stopCondition: "基准达标", deliveryTarget: coder.topicId, now: tsHub,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-coder-native-ok", goalId: "G-coder-native", topicId: coder.topicId, conversationId: hubCoderCid,
        title: "核对原生目标", dueAt: tsHub + 120_000, stopCondition: "基准达标", deliveryTarget: coder.topicId, now: tsHub,
      });
    }, BG);

    const settledNative = await hub._rt.checkBackRuntime.onGoalWorkerSettled({
      checkBackId: "cb-coder-native-ok", goalId: "G-coder-native", summary: "压测指标提前达标", now: tsHub + 50,
    }, BG);
    expect(settledNative.settledIds).toEqual(["cb-coder-native-ok"]);
    expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks["cb-coder-native-ok"]?.status).toBe("completed");
    await waitFor(async () => {
      const items = (await hubCoderConv.entries({ order: "ascending" }, 30, undefined, BG)).items;
      return items.some((e) => CoordinatorEventEntry.is(e) && e.data.eventKind === "work_member_wake");
    }, 5_000);

    // Claim `cb-coder-native-deny` first, then bump `coder` topic `assistantRevision` so `executeCheckBack -> executeWorkHandoff` throws 403 -> MUST NOT become `completed`!
    await hub.harness.commit(async (tx) => {
      await scheduleCheckBackInTx(tx, {
        id: "cb-coder-native-deny", goalId: "G-coder-native", topicId: coder.topicId, conversationId: hubCoderCid,
        title: "核对失权防假完成", dueAt: tsHub + 180_000, stopCondition: "基准达标", deliveryTarget: coder.topicId, now: tsHub + 60,
      });
      const cont = await tx.doc(WorkContinuityDoc);
      const cb = cont.checkBacks["cb-coder-native-deny"]!;
      cb.status = "claimed";
      cb.claimedBy = "receipt";
      cb.pendingExecution = { claimant: "receipt", claimedGeneration: cb.generation, claimedAt: tsHub + 70 };
      const st = await tx.doc(KuloStateDoc);
      st.topics![coder.topicId]!.assistantRevision = (st.topics![coder.topicId]!.assistantRevision ?? 0) + 1;
    }, BG);
    await hub._rt.checkBackRuntime.start(BG).catch((err) => {
      expect(err).toMatchObject({ status: 403 });
    });
    expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks["cb-coder-native-deny"]?.status).not.toBe("completed");
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![coder.topicId]!.assistantRevision = Math.max(0, (st.topics![coder.topicId]!.assistantRevision ?? 1) - 1);
      delete (await tx.doc(WorkContinuityDoc)).checkBacks["cb-coder-native-deny"];
    }, BG);

    // (4b) MF-10b: External Pi member session (`contextOnly === true`) where relay enqueue fails/returns undefined AFTER `conv.admit(write)` -> stays pending until real relay handle succeeds!
    const piMember = await hub.collaboration.saveAgent({
      name: "PiReviewer", instructions: "", memory: "",
      assistant: {
        defaultModel: "", thinkingLevel: "medium",
        mainBrain: { provider: "acp:pi", clientId: "pi:local", modelId: "anthropic/claude-sonnet-4", thinkingLevel: "medium" },
      },
    });
    const piMemCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![piMember.topicId]!.conversationId;
    const piMemConv = (await hub.harness.conversation(piMemCid as never, BG))!;
    await hub.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "G-pi-ext", topicId: piMember.topicId, conversationId: piMemCid, owner: piMember.id,
        userWords: "外置 Pi 成员自管目标", assistantDistillation: "Pi 外置 contextOnly 恢复校验",
        stopCondition: "回执入队确认", deliveryTarget: piMember.topicId, now: tsHub + 100,
      });
    }, BG);
    const enqueueRelaySpy = vi.spyOn(hub._rt.mainBrain!.runner, "enqueueRelay");
    enqueueRelaySpy.mockResolvedValueOnce(undefined); // Simulate 1st relay enqueue returning `undefined` after contextOnly write!

    const piMemCaller = resolveScheduleCallerFromState((await hub.harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: piMemCid, topicId: piMember.topicId, isAutomaticTurn: false,
    });
    await executeWorkHandoff(hub.harness, {
      disposition: "wake_owner", key: "pi-ctx-only-wake", ownerId: piMember.id,
      targetKey: "goal:G-pi-ext", targetKind: "goal", topicId: piMember.topicId,
      caller: piMemCaller, priority: true, summary: "外置 Pi 首次 relay 返回 undefined",
    }, BG);
    // Drive real Hub `reconcileOwnerWakes` once while `enqueueRelay` returns `undefined`:
    const firstReconcile = await hub._rt.reconcileOwnerWakes(BG);
    expect(enqueueRelaySpy).toHaveBeenCalledTimes(1);
    expect(firstReconcile.dispatched).not.toContain("pi-ctx-only-wake:1");
    expect(firstReconcile.remaining).toContain("pi-ctx-only-wake:1");
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["pi-ctx-only-wake:1"]?.status).toBe("pending");
    // Verify contextOnly entry WAS written to conversation on attempt #1:
    const piEntriesAfter1 = (await piMemConv.entries({ order: "ascending" }, 20, undefined, BG)).items;
    expect(piEntriesAfter1.filter((e) => CoordinatorEventEntry.is(e) && e.data.idempotencyKey === "pi-ctx-only-wake:1")).toHaveLength(1);

    // Second `reconcileOwnerWakes` with real `enqueueRelay` restored MUST reconstruct `acpRelay` on the existing submission, call `enqueueRelay` a 2nd time, and mark `dispatched`!
    enqueueRelaySpy.mockRestore();
    const realRelaySpy = vi.spyOn(hub._rt.mainBrain!.runner, "enqueueRelay");
    const secondReconcile = await hub._rt.reconcileOwnerWakes(BG);
    expect(realRelaySpy).toHaveBeenCalledTimes(1);
    expect(secondReconcile.dispatched).toContain("pi-ctx-only-wake:1");
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["pi-ctx-only-wake:1"]?.status).toBe("dispatched");
    await waitFor(async () => !(await hub.getTopicView(piMember.topicId, BG)).live.busy, 6_000);
    realRelaySpy.mockRestore();

    // (4c) MF-04 over real MCP `kulo_tasks(action='transfer')`: user says `"请接手话题 topic:<coder.topicId>"` while tool asks for Designer's ticket -> 403!
    const desTicketCard = await hub.dispatchTicket({
      commandId: "cmd-r3-des-tb", title: "Designer视觉稿B", goal: "视觉稿", scope: "只读",
      envId: "local", originConversationId: (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![designer.topicId]!.conversationId, inlineWaitMs: 0,
    }, BG);
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[desTicketCard.id];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    mcpHook = async ({ invoke }) => {
      await expect(invoke("kulo_tasks", {
        action: "transfer", task_id: `ticket:${desTicketCard.id}`, member_id: "kulo", mode: "owner",
      })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    };
    mcpHookErr = undefined;
    await sendAndWait(hub, `请接手话题 topic:${coder.topicId}`, { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    if (mcpHookErr) throw mcpHookErr;

    // (4d) MF-05 ABA CAS: Freeze control snapshot at `Kulo g1`, mutate `Kulo g1 -> Designer g2 -> Kulo g3`, and verify stale `g1` `stopTicket` & `steerTicket` BOTH reject with 409 without stopping `g3`!
    const abaCard = await hub.dispatchTicket({
      commandId: "cmd-r3-aba-stop", title: "ABA代次并发停单防护", goal: "核对流水", scope: "只读",
      envId: "local", originConversationId: hubCoderCid, inlineWaitMs: 0,
    }, BG);
    const abaTid = abaCard.id;
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[abaTid];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[abaTid]!;
      tk.status = "blocked";
      delete tk.waiting; delete tk.finalRelay; delete tk.finalRelayPending; delete tk.deliveryClaim;
    }, BG);

    const eG1 = await appendRealUserEntry(hub.rootConversation, `工单 ${abaTid} 你来接手负责`, "r3-aba-g1");
    const eG2 = await appendRealUserEntry(hub.rootConversation, `把工单 ${abaTid} 转交给 ${designer.name} 负责`, "r3-aba-g2");
    const eG3 = await appendRealUserEntry(hub.rootConversation, `工单 ${abaTid} 重新由你接手负责`, "r3-aba-g3");
    const eStopTurn = await appendRealUserEntry(hub.rootConversation, `停止工单 ${abaTid}`, "r3-aba-stop-turn");

    // Step g1: Kulo owns `abaTid` at generation 1, freeze `g1Snapshot`:
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const caller = resolveScheduleCallerFromState(st, { conversationId: hubRootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller, targetKey: `ticket:${abaTid}`, kind: "ticket", topicId: coder.topicId,
        mode: "owner", targetAgentId: "kulo", grantedByEntryId: eG1,
      });
    }, BG);
    const g1ControlSnap = await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[abaTid]!;
      return captureTicketControlSnapshotInTx(tx, tk);
    }, BG);
    expect(g1ControlSnap.expectedOwnerId).toBe("kulo");
    expect(g1ControlSnap.expectedGrantGeneration).toBe(1);

    // Concurrently transition `Kulo g1 -> Designer g2 -> Kulo g3` (same owner `"kulo"`, generation `3` !== `1`!):
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const caller = resolveScheduleCallerFromState(st, { conversationId: hubRootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller, targetKey: `ticket:${abaTid}`, kind: "ticket", topicId: coder.topicId,
        mode: "owner", targetAgentId: designer.id, grantedByEntryId: eG2,
      });
      await transferWorkAuthorityInTx(tx, {
        caller, targetKey: `ticket:${abaTid}`, kind: "ticket", topicId: coder.topicId,
        mode: "owner", targetAgentId: "kulo", grantedByEntryId: eG3,
      });
    }, BG);

    await expect(hub.stopTicket(
      abaTid, "旧 g1 滞后停止请求", BG, "cmd-stale-g1-stop",
      { conversationId: hubRootCid, originTurn: { conversationId: hubRootCid, inputEntryIds: [eStopTurn] }, expectedControl: g1ControlSnap },
    )).rejects.toMatchObject({ status: 409, code: "ticket_authority_changed" });
    await expect(hub.steerTicket({
      commandId: "cmd-stale-g1-steer", ticketId: abaTid, text: "旧 g1 滞后推进请求",
      originConversationId: hubRootCid, originTurn: { conversationId: hubRootCid, inputEntryIds: [eStopTurn] },
      expectedControl: g1ControlSnap,
    } as never, BG)).rejects.toMatchObject({ status: 409, code: "ticket_authority_changed" });
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[abaTid]?.status).toBe("blocked");

    // (4e) MF-06/07/11: Enqueue `attach_next` under `acp:pi`, keep `conversationId` unchanged, switch to `acp:antigravity` & bump `assistantRevision` -> isolated on selection, natural-turn injection, and CAS consumption!
    const piSecretSummary = "Pi 专属私有摘要：代号 Crimson-Falcon 绝不可泄漏给 Antigravity";
    const piAttach = await enqueuePrivateAttachNext(hub.harness, {
      id: "att-r3-pi-only", conversationId: hubRootCid, topicId: "root",
      projectScope: null, summary: piSecretSummary,
    }, BG);
    expect(piAttach.receiverAuthEpoch).toMatch(/^an1:/);
    const piStateBefore = await hub.harness.snapshot(KuloStateDoc, BG);
    const piSettingsBefore = await hub.harness.snapshot(KuloSettingsDoc, BG);
    const selUnderPi = selectPendingAttachNext(
      await hub.harness.snapshot(ProactiveDeliveryDoc, BG), hubRootCid, null, idFn, piStateBefore, piSettingsBefore?.model,
    );
    expect(selUnderPi.ids).toEqual(["att-r3-pi-only"]);
    expect(selUnderPi.tokens[0]?.receiverAuthEpoch).toBe(piAttach.receiverAuthEpoch);

    // Switch `root` to `acp:antigravity` and bump `assistantRevision` while keeping `hubRootCid` identical!
    await setBrainProvider("acp:antigravity");
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      if (st.topics?.root) st.topics.root.assistantRevision = (st.topics.root.assistantRevision ?? 0) + 1;
    }, BG);

    const agyStateAfter = await hub.harness.snapshot(KuloStateDoc, BG);
    const agySettingsAfter = await hub.harness.snapshot(KuloSettingsDoc, BG);
    expect(selectPendingAttachNext(
      await hub.harness.snapshot(ProactiveDeliveryDoc, BG), hubRootCid, null, idFn, agyStateAfter, agySettingsAfter?.model,
    )).toEqual({ ids: [], tokens: [], block: "" });

    // Stale `Pi` consume token MUST NOT consume across the switched MainBrain binding!
    expect(await consumePrivateAttachNext(hub.harness, hubRootCid, selUnderPi.tokens, BG)).toBe(0);

    // Real natural user turn under `acp:antigravity` MUST NOT inject `Crimson-Falcon`!
    const promptsBeforeAgy = acp.seenPrompts.length;
    await sendAndWait(hub, "切换到 Antigravity 后的首次自然提问", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    const agyNaturalPrompts = acp.seenPrompts.slice(promptsBeforeAgy).join("\n");
    expect(agyNaturalPrompts).not.toContain("Crimson-Falcon");
    expect(agyNaturalPrompts).not.toContain("<kulo_attached_notes>");
  });

  it("16. Gate 2 R4 (#299 08, 09, 10, 12, 13, 15, 16, 17, 18 & 19): closes omitted-commitmentId union rebinding, AssistantEntry generation watermarks, 65-entry cross-session tool attribution, pre-dispatch check_back ticket CAS, natural-turn Goal rollback, reconcileOwnerWakes isolation, topic:root bypass, repeated supervisor owner preservation, originless stop/steer-card CAS, and legacy attach_next Fail-Closed isolation", async () => {
    const { harness, rootConv, coderConv, designerConv, rootCid, coderCid, designerCid } = await openBareHarness();
    const now = 1_770_000_000_000;

    // --- 1. #08 (Omitted `commitmentId` MUST NEVER union `[impliedDeliveryKey, deliveryKey, key]` or cross-rebind `flight` to `refund`) ---
    const flightKey = proactiveDeliveryKey("r4-flight", "root", 1);
    const refundKey = proactiveDeliveryKey("r4-refund", "root", 1);
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "r4-flight", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-r4-flight", situationKey: "sit:r4-flight", sourceApp: "kulo:handoff", sourceLabel: "Kulo",
        title: "机票改签确认", summary: "待出票", ruleIds: ["r-fl"], requestId: "kulo:handoff:r4-flight:1",
        deliveryStatus: "owed", createdAt: now + 10, updatedAt: now + 10,
      });
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "r4-refund", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-r4-refund", situationKey: "sit:r4-refund", sourceApp: "kulo:handoff", sourceLabel: "Kulo",
        title: "退款到账核实", summary: "待核实退款", ruleIds: ["r-rf"], requestId: "kulo:handoff:r4-refund:1",
        deliveryStatus: "owed", createdAt: now + 12, updatedAt: now + 12,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "flight", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "机票出票结果通知", epistemic: "confirmed", evidenceRefs: ["ev:r4-flight"],
        recordedAt: now + 10, status: "owed", deliveryRecordKey: flightKey, now: now + 10,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "refund", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "退款原路退回通知", epistemic: "confirmed", evidenceRefs: ["ev:r4-refund"],
        recordedAt: now + 12, status: "owed", deliveryRecordKey: refundKey, now: now + 12,
      });
    }, BG);
    const refundPubEid = await appendRealPublicationEntry(rootConv, "退款 380 元已到账", "r4-refund-pub", now + 20, {
      deliveryKey: refundKey,
      commitmentId: "refund",
    });
    const refundPubRef = publicationRef(rootCid, refundPubEid);

    // Omitting `commitmentId` while specifying flight's `key` (by deliveryRecordKey OR wakeId/id) AND refund's `deliveryKey` MUST throw 409!
    for (const conflictingKey of [flightKey, "r4-flight", "flight"]) {
      await expect(executeWorkHandoff(harness, {
        disposition: "deliver", key: conflictingKey, deliveryKey: refundKey,
        deliveryStatus: "published", publicationRef: refundPubRef,
        summary: "省略 commitmentId 企图并集改绑核销机票与退款", now: now + 30,
      }, BG)).rejects.toMatchObject({ status: 409, code: "conflicting_obligation_selector" });
    }
    const contAfter08 = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(contAfter08.commitments["flight"]?.status).toBe("owed");
    expect(contAfter08.commitments["flight"]?.deliveryRecordKey).toBe(flightKey);
    expect(contAfter08.commitments["refund"]?.status).toBe("owed");

    // Clean single-obligation settlement without `commitmentId` settles ONLY `refund`:
    const cleanRefundSettle = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r4-refund-clean-settle", deliveryKey: refundKey,
      deliveryStatus: "published", publicationRef: refundPubRef, summary: "仅结清退款", now: now + 35,
    }, BG);
    expect(cleanRefundSettle.syncedCommitmentIds).toEqual(["refund"]);
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["flight"]?.status).toBe("owed");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["flight"]?.deliveryRecordKey).toBe(flightKey);

    // --- 2. #09 (Default `requestId` includes `:generation`, and late g1 `AssistantEntry` <= g2 `baselineEntryId` NEVER settles g2) ---
    const g1Handoff = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r4-gen-asst", wakeId: "wake-r4-asst", target: "root",
      requested: true, summary: "g1 唤醒待回复", now: now + 100,
    }, BG);
    expect(g1Handoff.deliveryRecord?.requestId).toBe("kulo:handoff:wake-r4-asst:1");
    const g1WakeSub = await rootConv.submit({
      type: "write", requestId: "kulo:handoff:wake-r4-asst:1",
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", wakeId: "wake-r4-asst", createdAt: now + 101 } } as never,
    }, BG);
    const g1WakeEid = Number(((await g1WakeSub.wait(BG)) as { entry?: EntryId }).entry);
    await harness.commit(async (tx) => {
      await settleProactiveDeliveryInTx(tx, g1Handoff.deliveryRecord!.key, {
        reviewOutcome: "failed", outcomeReason: "timeout", wakeEntryId: g1WakeEid, now: now + 110,
      });
    }, BG);
    // Late g1 AssistantEntry arrives AFTER g1 failed, BEFORE g2 is admitted!
    const lateAsstSub = await rootConv.submit({
      type: "write", requestId: "late-g1-asst-reply",
      entry: {
        kind: AssistantEntry.kind,
        data: {},
        model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "迟到的 g1 回复内容" }], timestamp: now + 115 }],
      } as never,
    }, BG);
    const lateAsstEid = Number(((await lateAsstSub.wait(BG)) as { entry?: EntryId }).entry);

    const g2Handoff = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r4-gen-asst-g2", wakeId: "wake-r4-asst", target: "root",
      requested: true, summary: "g2 新代次待回复", now: now + 120,
    }, BG);
    const g2Rec = g2Handoff.deliveryRecord!;
    expect(g2Rec.generation).toBe(2);
    expect(g2Rec.requestId).toBe("kulo:handoff:wake-r4-asst:2");
    expect(g2Rec.baselineEntryId).toBeGreaterThanOrEqual(lateAsstEid);

    // Neither `inspectWakeTurnOutcome` nor direct `settleProactiveDeliveryInTx(assistant_replied)` may claim `lateAsstEid` for g2!
    const g2Inspected = await inspectWakeTurnOutcome(harness, g2Rec, {}, BG);
    expect(g2Inspected.kind).not.toBe("published");
    await harness.commit(async (tx) => {
      const settled = await settleProactiveDeliveryInTx(tx, g2Rec.key, {
        reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published",
        outcomeReason: "assistant_replied", publicationRef: publicationRef(rootCid, lateAsstEid),
        wakeEntryId: g1WakeEid, now: now + 125,
      });
      expect(settled?.deliveryStatus).toBe("owed");
      expect(settled?.publicationRef).toBeUndefined();
    }, BG);

    // --- 3. #10 (65+ concurrent entries in another conversation between `wakeEntryId` and wake tool call / publication) ---
    const gapWakeSub = await rootConv.submit({
      type: "write", requestId: "kulo:assistant-wake:wake-r4-gap70",
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", wakeId: "wake-r4-gap70", createdAt: now + 200 } } as never,
    }, BG);
    const gapWakeEid = Number(((await gapWakeSub.wait(BG)) as { entry?: EntryId }).entry);
    const gapDelivKey = proactiveDeliveryKey("wake-r4-gap70", "root", 1);
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-r4-gap70", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-gap70", situationKey: "sit:gap70", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "跨会话并发噪声测试", summary: "gap 70", ruleIds: ["r-gap"],
        wakeEntryId: gapWakeEid, requestId: "kulo:assistant-wake:wake-r4-gap70",
        reviewOutcome: "pending", deliveryStatus: "owed", createdAt: now + 200, updatedAt: now + 200,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "commit-r4-gap70", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "跨会话 70 条并发噪声后仍精确归因结清", epistemic: "confirmed", evidenceRefs: ["ev:gap70"],
        recordedAt: now + 200, status: "owed", deliveryRecordKey: gapDelivKey, now: now + 200,
      });
    }, BG);
    // Insert 70 entries into `coderConv` (`EntryId` gap > 64)!
    for (let i = 0; i < 70; i++) {
      await appendRealUserEntry(coderConv, `并发会话噪声 #${i}`, `r4-noise-${i}`, now + 201 + i);
    }
    // Now `rootConv` emits toolCall + ContentPublicationEntry referencing that toolCall!
    await (await rootConv.submit({
      type: "write", requestId: "r4-gap70-tc",
      entry: {
        kind: AssistantEntry.kind,
        data: { wakeRequestId: "kulo:assistant-wake:wake-r4-gap70" },
        model: [{
          role: "assistant", stopReason: "toolUse", timestamp: now + 280,
          content: [{ type: "toolCall", id: "call-r4-gap70", name: "kulo_publish", arguments: {} }],
        }],
      } as never,
    }, BG)).wait(BG);
    const gapPubEid = await appendRealPublicationEntry(rootConv, "跨 70 条全局噪声后的合法工具发布", "r4-gap70-pub", now + 281, {
      source: { conversationId: rootCid, callId: "call-r4-gap70", toolCallId: "call-r4-gap70" },
    });
    expect(gapPubEid - gapWakeEid).toBeGreaterThan(70);

    // Put earlier test records (`flightKey` & `g2Rec`) to cancelled so reconcile focuses cleanly on `gapDelivKey`:
    await harness.commit(async (tx) => {
      await settleProactiveDeliveryInTx(tx, flightKey, { reviewOutcome: "cancelled", now: now + 282 });
      await settleProactiveDeliveryInTx(tx, g2Rec.key, { reviewOutcome: "cancelled", now: now + 282 });
    }, BG);
    const recCount1 = await reconcilePendingProactiveDeliveries(harness, {
      isClosed: () => false, now: () => now + 285, onInFlight: () => {},
      onFailedOrUncertain: async () => { throw new Error("Must not fail gap70!"); },
    }, BG);
    expect(recCount1).toBe(1);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[gapDelivKey]?.deliveryStatus).toBe("published");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["commit-r4-gap70"]?.status).toBe("fulfilled");
    const recCount2 = await reconcilePendingProactiveDeliveries(harness, {
      isClosed: () => false, now: () => now + 286, onInFlight: () => {}, onFailedOrUncertain: async () => {},
    }, BG);
    expect(recCount2).toBe(0);

    // --- 4. #16, #17 & #13 on Bare Harness ---
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const baseTk = {
        commandId: "cmd", scope: "read", envId: "local", workspaceDir: "/tmp",
        workerConversationId: 801, runEpoch: 1, status: "running" as const, createdAt: now, updatedAt: now,
      };
      st.tickets["T-r4-gw"] = { ...baseTk, id: "T-r4-gw", title: "网关调试", goal: "排查网关超时", role: "coder", originTopicId: "root", originConversationId: rootCid };
      st.tickets["T-r4-other"] = { ...baseTk, id: "T-r4-other", title: "日志归档", goal: "压缩冷备份", role: "coder", originTopicId: "root", originConversationId: rootCid };
      st.tickets["T-r4-child"] = { ...baseTk, id: "T-r4-child", title: "子工单权限保持", goal: "核对协议", role: "coder", originTopicId: "t-coder", originConversationId: coderCid };
      await createGoalInTx(tx, {
        id: "G-r4-nat", topicId: "t-coder", conversationId: coderCid, owner: "coder",
        userWords: "Coder 原生目标移交后自然回合加监督", assistantDistillation: "索引构建目标",
        stopCondition: "完成构建", deliveryTarget: "t-coder", now: now + 300,
      });
    }, BG);
    const liveRoot = resolveScheduleCallerFromState((await harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: rootCid, topicId: "root", isAutomaticTurn: false,
    });

    // #16: User says `"请 Designer 接手网关调试"` -> `topic:root` MUST reject with 403, `mode: "supervisor"` MUST reject with 403 without consuming receipt, and ONLY `ticket:T-r4-gw` + `mode: "owner"` succeeds!
    const gwTakeoverEid = await appendRealUserEntry(rootConv, "请 Designer 接手网关调试", "r4-16-gw", now + 310);
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "topic:root", kind: "topic", topicId: "root",
      mode: "owner", targetAgentId: "designer", grantedByEntryId: gwTakeoverEid, now: now + 311,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    await expect(transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-r4-gw", kind: "ticket", topicId: "root",
      mode: "supervisor", targetAgentId: "designer", grantedByEntryId: gwTakeoverEid, now: now + 312,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    const gwOwnerGrant = await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-r4-gw", kind: "ticket", topicId: "root",
      mode: "owner", targetAgentId: "designer", grantedByEntryId: gwTakeoverEid, now: now + 313,
    }, BG);
    expect(gwOwnerGrant.ownerId).toBe("designer");
    // Unrelated root ticket `T-r4-other` MUST remain controlled by `rootCid` (Kulo), NEVER Designer!
    await harness.commit(async (tx) => {
      await assertTicketOperationInTx(tx, "T-r4-other", rootCid);
      await expect(assertTicketOperationInTx(tx, "T-r4-other", designerCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
      await assertTicketOperationInTx(tx, "T-r4-gw", designerCid);
    }, BG);

    // #17: 1) Add Designer supervisor to Coder's `T-r4-child`; 2) Transfer `topic:t-coder` to Kulo; 3) Re-add Designer supervisor to `T-r4-child` -> Kulo/Coder control MUST remain `true/false`!
    const sup1Eid = await appendRealUserEntry(rootConv, "让 Designer 帮我盯一下工单 T-r4-child", "r4-17-sup1", now + 320);
    await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-r4-child", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "designer", grantedByEntryId: sup1Eid, now: now + 321,
    }, BG);
    const xferTopicEid = await appendRealUserEntry(rootConv, "请 Kulo 接手话题 topic:t-coder", "r4-17-topic", now + 322);
    await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: xferTopicEid, now: now + 323,
    }, BG);
    await harness.commit(async (tx) => {
      await assertTicketOperationInTx(tx, "T-r4-child", rootCid);
      await expect(assertTicketOperationInTx(tx, "T-r4-child", coderCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);

    const sup2Eid = await appendRealUserEntry(rootConv, "请 Designer 继续帮我盯着工单 T-r4-child", "r4-17-sup2", now + 324);
    const sup2Grant = await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-r4-child", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "designer", grantedByEntryId: sup2Eid, now: now + 325,
    }, BG);
    expect(sup2Grant.ownerId).toBe("kulo");
    expect(sup2Grant.ownerTransferred).toBe(true);
    expect(sup2Grant.supervisors).toContain("designer");
    await harness.commit(async (tx) => {
      await assertTicketOperationInTx(tx, "T-r4-child", rootCid);
      await expect(assertTicketOperationInTx(tx, "T-r4-child", coderCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);

    // #13: Coder native Goal `G-r4-nat` in transferred `topic:t-coder` -> natural turn adds Designer supervisor -> BOTH grant & Goal become `owner: "kulo", supervisors: ["designer"]`; AND forced sync conflict throws & rolls back whole tx!
    const natSupEid = await appendRealUserEntry(rootConv, "让 Designer 帮我盯着目标 G-r4-nat", "r4-13-nat-sup", now + 330);
    const natEntries = (await rootConv.entries({ minEntryId: natSupEid as EntryId, maxEntryId: natSupEid as EntryId }, 1, undefined, BG)).items;
    await harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, rootCid, natEntries, now + 331), BG);
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.grants["goal:G-r4-nat"]).toMatchObject({
      ownerId: "kulo", supervisors: ["designer"],
    });
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.goals["G-r4-nat"]).toMatchObject({
      owner: "kulo", supervisors: ["designer"],
    });

    await harness.commit(async (tx) => {
      (await tx.doc(WorkContinuityDoc)).goalGenerationHighWater!["G-r4-nat"] = 500;
    }, BG);
    const natConflictEid = await appendRealUserEntry(rootConv, "请 Designer 接手目标 G-r4-nat", "r4-13-nat-conflict", now + 335);
    const natConflictEntries = (await rootConv.entries({ minEntryId: natConflictEid as EntryId, maxEntryId: natConflictEid as EntryId }, 1, undefined, BG)).items;
    await expect(
      harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, rootCid, natConflictEntries, now + 336), BG),
    ).rejects.toMatchObject({ status: 409, code: "goal_authority_sync_failed" });
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.grants["goal:G-r4-nat"]?.ownerId).toBe("kulo");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.goals["G-r4-nat"]?.owner).toBe("kulo");

    // --- 5. Real Hub Integration: #12 (pre-dispatch check_back ticket epoch/auth re-verify), #15 (reconcileOwnerWakes per-item isolation), #18 (originless stop CAS & steer confirmation card ABA), and #19 (legacy attach_next without receiverAuthEpoch) ---
    const { hub, acp, setBrainProvider } = await openTriEngineHub({
      onApiTurn: (_req, idx) => txt(`r4-api-${idx}`),
      onAcpTurn: (turn, idx) => { turn.emitText(`r4-acp-${idx}`); turn.finish("end_turn"); },
    });
    await setBrainProvider("acp:antigravity");
    const hubRootCid = Number(hub.rootConversation.id);
    const hubCoder = await hub.collaboration.saveAgent({
      name: "Coder", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const hubDesigner = await hub.collaboration.saveAgent({
      name: "Designer", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const hubCoderCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![hubCoder.topicId]!.conversationId;

    // (#12 & #15): Seed claimed check_back + pendingWake with secret receipt summary, then bump ticket `runEpoch` BEFORE recovery!
    const r4TkCard = await hub.dispatchTicket({
      commandId: "cmd-r4-12-tk", title: "回执复验工单", goal: "核对回执", scope: "只读",
      envId: "local", originConversationId: hubRootCid, inlineWaitMs: 0,
    }, BG);
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[r4TkCard.id];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const tk = st.tickets[r4TkCard.id]!;
      tk.runEpoch = 1;
      await createGoalInTx(tx, {
        id: "G-r4-12", topicId: "root", conversationId: hubRootCid, owner: "kulo",
        ticketId: r4TkCard.id, ticketRunEpoch: 1,
        userWords: "跟踪工单回执", assistantDistillation: "工单回执复验",
        stopCondition: "完成", deliveryTarget: "root", now,
      });
      await scheduleCheckBackInTx(tx, {
        id: "cb-r4-12-stale", goalId: "G-r4-12", ticketId: r4TkCard.id, ticketRunEpoch: 1,
        topicId: "root", conversationId: hubRootCid, title: "提前回执复查",
        dueAt: now + 600_000, stopCondition: "完成", deliveryTarget: "root", now,
      });
      const cont = await tx.doc(WorkContinuityDoc);
      const cb = cont.checkBacks["cb-r4-12-stale"]!;
      cb.status = "claimed";
      cb.claimedBy = "receipt";
      cb.pendingExecution = {
        claimant: "receipt", claimedGeneration: cb.generation, claimedAt: now + 10,
        receiptGoalId: "G-r4-12", receiptTicketId: r4TkCard.id, receiptRunEpoch: 1,
        receiptSummary: "SECRET-EPOCH1-SUMMARY-DO-NOT-LEAK",
      };
      const hd = await tx.doc(WorkHandoffDoc);
      hd.pendingWakes = {
        [`checkback:cb-r4-12-stale:${cb.generation}:1`]: {
          idempotencyKey: `checkback:cb-r4-12-stale:${cb.generation}:1`,
          receiptId: "rcpt-r4-12", key: `checkback:cb-r4-12-stale:${cb.generation}`,
          generation: 1, mode: "kulo_backstage", ownerId: "kulo", fromAgentId: "kulo",
          summary: "单次复查提前达成：SECRET-EPOCH1-SUMMARY-DO-NOT-LEAK",
          priority: true, targetKey: "goal:G-r4-12", targetKind: "goal",
          authEpoch: cont.goals["G-r4-12"]!.authEpoch, status: "pending", createdAt: now + 10,
        },
        // Also seed a bad 403 member wake (`topicId: "root"`) and a valid backstage wake to prove #15 per-item isolation!
        "bad-root-mem-wake:1": {
          idempotencyKey: "bad-root-mem-wake:1", receiptId: "rcpt-bad-mem", key: "bad-root-mem-wake",
          generation: 1, mode: "member_immediate", ownerId: hubCoder.id, fromAgentId: "kulo",
          summary: "非法投向 root 的成员唤醒", priority: true, topicId: "root",
          wakeInstruction: {
            idempotencyKey: "bad-root-mem-wake:1", key: "bad-root-mem-wake", generation: 1,
            targetAgentId: hubCoder.id, conversationId: hubRootCid, topicId: "root",
            projectScope: null, fromAgentId: "kulo", summary: "非法投向 root", priority: true, authEpoch: "wa1:invalid",
          },
          status: "pending", createdAt: now + 11,
        },
        "good-kulo-wake:1": {
          idempotencyKey: "good-kulo-wake:1", receiptId: "rcpt-good-kulo", key: "good-kulo-wake",
          generation: 1, mode: "kulo_backstage", ownerId: "kulo", fromAgentId: "kulo",
          summary: "合法幕后唤醒应继续正常派发", priority: true, status: "pending", createdAt: now + 12,
        },
      };
      // Advance ticket to `runEpoch = 2` BEFORE `reconcileOwnerWakes` runs!
      tk.runEpoch = 2;
    }, BG);

    const recWakesRes = await hub._rt.reconcileOwnerWakes(BG);
    expect(recWakesRes.cancelled).toEqual(expect.arrayContaining([
      expect.stringMatching(/^checkback:cb-r4-12-stale:/),
      "bad-root-mem-wake:1",
    ]));
    expect(recWakesRes.dispatched).toContain("good-kulo-wake:1");
    const handoffAfter12 = (await hub.harness.snapshot(WorkHandoffDoc, BG))!;
    expect(JSON.stringify(handoffAfter12.maintenanceLog)).not.toContain("SECRET-EPOCH1-SUMMARY-DO-NOT-LEAK");
    expect(JSON.stringify(handoffAfter12.maintenanceLog)).toContain("合法幕后唤醒应继续正常派发");
    const cbAfter12 = (await hub.harness.snapshot(WorkContinuityDoc, BG))?.checkBacks["cb-r4-12-stale"];
    expect(cbAfter12?.status).toBe("cancelled");
    expect(cbAfter12?.lastOutcome).toBe("stale_ticket_epoch");

    // (#18a): Originless client `hub.stopTicket(tid, ...)` freezes control snapshot at entry and rejects with 409 if `runEpoch` advances while queued!
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[r4TkCard.id]!;
      tk.status = "blocked";
      tk.runEpoch = 2;
      delete tk.waiting; delete tk.finalRelay; delete tk.finalRelayPending; delete tk.deliveryClaim;
    }, BG);
    let releaseQueueGate!: () => void;
    const queueGate = new Promise<void>((r) => { releaseQueueGate = r; });
    let gateEntered!: () => void;
    const gateEnteredP = new Promise<void>((r) => { gateEntered = r; });
    const blockerTask = hub._rt.delivery.queueTicket(r4TkCard.id, async () => {
      gateEntered();
      await queueGate;
      await hub.harness.commit(async (tx) => {
        const tk = (await tx.doc(KuloStateDoc)).tickets[r4TkCard.id]!;
        tk.runEpoch = 3; // Ticket reruns to epoch 3 before queued epoch 2 stop executes!
      }, BG);
    });
    await gateEnteredP;
    const stopEpoch2Promise = hub.stopTicket(r4TkCard.id, "客户端无 origin 的 epoch2 停止指令", BG, "cmd-r4-originless-stop");
    // Give `stopTicket` a tick to freeze `expectedRunEpoch: 2` before releasing the queue blocker:
    await new Promise((r) => setTimeout(r, 25));
    releaseQueueGate();
    await blockerTask;
    await expect(stopEpoch2Promise).rejects.toMatchObject({ status: 409, code: "ticket_authority_changed" });
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[r4TkCard.id]?.status).toBe("blocked");
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[r4TkCard.id]?.runEpoch).toBe(3);

    // (#18b): `steerTicket` hitting authority ABA CAS failure MUST NOT leave a waiting `ticket_decision` confirmation card as `approved + executed`!
    const steerAbaCard = await hub.dispatchTicket({
      commandId: "cmd-r4-18-steer-aba", title: "确认卡ABA一致性工单", goal: "核对确认卡", scope: "只读",
      envId: "local", originConversationId: hubCoderCid, inlineWaitMs: 0,
    }, BG);
    const steerAbaTid = steerAbaCard.id;
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[steerAbaTid];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    const opts18 = [{ id: "go", label: "继续执行", tone: "primary" as const, action: "reply" as const }];
    const built18 = buildTicketDecisionCard({ title: "确认继续", question: "是否继续？", options: opts18 });
    const { confirmation: cfm18 } = await hub.actionConfirmations.ensurePendingCard({
      conversationId: hubRootCid, topicId: "root", ticketId: steerAbaTid, callId: "call-r4-18",
      kind: "ticket_decision", fingerprint: ticketDecisionFingerprint({ ticketId: steerAbaTid, runEpoch: 1, question: "是否继续？", options: opts18 }),
      cardInput: built18.input, logicalIds: built18.logicalIds,
      payload: { kind: "ticket_decision", ticketId: steerAbaTid, runEpoch: 1, question: "是否继续？", options: opts18 },
    }, BG);
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[steerAbaTid]!;
      tk.status = "waiting";
      tk.waiting = { reason: "user", since: Date.now(), detail: "是否继续？", options: opts18, cardId: cfm18.cardId, requestId: cfm18.id };
      delete tk.finalRelay; delete tk.finalRelayPending; delete tk.deliveryClaim;
    }, BG);

    const e18G1 = await appendRealUserEntry(hub.rootConversation, `工单 ${steerAbaTid} 你来接手负责`, "r4-18-g1");
    const e18G2 = await appendRealUserEntry(hub.rootConversation, `把工单 ${steerAbaTid} 转交给 ${hubDesigner.name} 负责`, "r4-18-g2");
    const e18G3 = await appendRealUserEntry(hub.rootConversation, `工单 ${steerAbaTid} 重新由你接手负责`, "r4-18-g3");
    const e18Steer = await appendRealUserEntry(hub.rootConversation, `继续推进工单 ${steerAbaTid}`, "r4-18-steer");
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const caller = resolveScheduleCallerFromState(st, { conversationId: hubRootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller, targetKey: `ticket:${steerAbaTid}`, kind: "ticket", topicId: hubCoder.topicId,
        mode: "owner", targetAgentId: "kulo", grantedByEntryId: e18G1,
      });
    }, BG);

    // Inject ABA (`Kulo g1 -> Designer g2 -> Kulo g3`) inside `connectionManager.processText` (between initial authorize and final mutation tx!):
    const origProcessText = hub.connectionManager.processText.bind(hub.connectionManager);
    const processSpy = vi.spyOn(hub.connectionManager, "processText").mockImplementationOnce(async (...args) => {
      await hub.harness.commit(async (tx) => {
        const st = await tx.doc(KuloStateDoc);
        const caller = resolveScheduleCallerFromState(st, { conversationId: hubRootCid, topicId: "root", isAutomaticTurn: false });
        await transferWorkAuthorityInTx(tx, {
          caller, targetKey: `ticket:${steerAbaTid}`, kind: "ticket", topicId: hubCoder.topicId,
          mode: "owner", targetAgentId: hubDesigner.id, grantedByEntryId: e18G2,
        });
        await transferWorkAuthorityInTx(tx, {
          caller, targetKey: `ticket:${steerAbaTid}`, kind: "ticket", topicId: hubCoder.topicId,
          mode: "owner", targetAgentId: "kulo", grantedByEntryId: e18G3,
        });
      }, BG);
      return origProcessText(...args);
    });
    await expect(hub.steerTicket({
      commandId: "cmd-r4-18-aba-steer", ticketId: steerAbaTid, text: "继续执行",
      originConversationId: hubRootCid, originTurn: { conversationId: hubRootCid, inputEntryIds: [e18Steer] },
    } as never, BG)).rejects.toMatchObject({ status: 409, code: "ticket_authority_changed" });
    processSpy.mockRestore();

    // Confirmation card & UI card MUST remain `pending` / `ready` (NEVER `approved + executed` or `submitted`)!
    const cfmAfterAba = await hub.actionConfirmations.getById(cfm18.id, BG);
    expect(cfmAfterAba?.status).toBe("pending");
    expect(cfmAfterAba?.executed).not.toBe(true);
    expect((await hub.uiCards.get(cfm18.cardId!))?.status).toBe("ready");

    // Also verify clicking a stale `ticket_decision` UI card after `runEpoch` / authority changed rejects & marks `denied` (never `approved + executed`)!
    await hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets[steerAbaTid]!.runEpoch = 2;
    }, BG);
    const uiCard18 = (await hub.uiCards.get(cfm18.cardId!))!;
    const goActionId = uiCard18.actions.find((a) => a.label === "继续执行")!.id;
    await expect(hub.submitUiAction({
      cardId: uiCard18.cardId, revision: uiCard18.revision, actionId: goActionId, values: {}, commandId: "cmd-r4-18-stale-click",
    })).rejects.toMatchObject({ status: 409, code: "ticket_authority_changed" });
    const cfmAfterClickFail = (await hub.harness.snapshot(ActionConfirmationsDoc, BG))?.byId?.[cfm18.id];
    expect(cfmAfterClickFail?.status).toBe("denied");
    expect(cfmAfterClickFail?.executed).toBe(false);
    expect((await hub.uiCards.get(cfm18.cardId!))?.status).toBe("cancelled");

    // (#19): Pre-upgrade legacy `PrivateAttachNextItem` MISSING `receiverAuthEpoch` MUST be Fail-Closed isolated on selection, consumption, and natural turn!
    const legacySecret = "升级前无指纹旧私有摘要：Legacy-Obsidian-Vault";
    await hub.harness.commit(async (tx) => {
      const pd = await tx.doc(ProactiveDeliveryDoc);
      pd.attachNext[String(hubRootCid)] = [{
        id: "legacy-no-epoch-1", revision: 1, conversationId: hubRootCid, topicId: "root",
        projectScope: null, summary: legacySecret, createdAt: Date.now(),
      }];
    }, BG);
    const liveHubState = await hub.harness.snapshot(KuloStateDoc, BG);
    const liveHubSettings = await hub.harness.snapshot(KuloSettingsDoc, BG);
    expect(selectPendingAttachNext(
      await hub.harness.snapshot(ProactiveDeliveryDoc, BG), hubRootCid, null, idFn, liveHubState, liveHubSettings?.model,
    )).toEqual({ ids: [], tokens: [], block: "" });
    expect(await consumePrivateAttachNext(hub.harness, hubRootCid, ["legacy-no-epoch-1"], BG)).toBe(0);

    const promptsBeforeLegacy = acp.seenPrompts.length;
    await sendAndWait(hub, "检查历史缺失指纹记录是否隔离", { topicId: "root" });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    const legacyTurnPrompts = acp.seenPrompts.slice(promptsBeforeLegacy).join("\n");
    expect(legacyTurnPrompts).not.toContain("Legacy-Obsidian-Vault");
    expect(legacyTurnPrompts).not.toContain("<kulo_attached_notes>");
  });

  it("17. Gate 2 R5 (#320 R4-08, 09, 13, 16, 17 & 18): blocks single-key wakeId vs unbound commitment.id collision, boundary wakeEid===baselineEntryId cross-gen settlement, built-in beforeRequest transfer error swallowing, blind single-ticket fallback transfer, legacy ownerSource-less inherited owner resurrection, and UI confirmation/steer split-tx & manual CAS gaps", async () => {
    const { harness, rootConv, coderConv, designerConv, rootCid, coderCid, designerCid } = await openBareHarness();
    const now = 1_780_000_000_000;

    // --- 1. R4-08: Single `input.key` hitting `wakeId === "r4-refund"` (bound to `c-refund`) AND unbound flight commitment (`id === "r4-refund"`) MUST throw 409 before any mutation ---
    const r5RefundDelivKey = proactiveDeliveryKey("r4-refund", "root", 1);
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "r4-refund", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-r5-refund", situationKey: "sit:r5-refund", sourceApp: "kulo:handoff", sourceLabel: "Kulo",
        title: "退款原路退回", summary: "退款待通知", ruleIds: ["r-r5-rf"], requestId: "kulo:handoff:r4-refund:1",
        deliveryStatus: "owed", createdAt: now + 10, updatedAt: now + 10,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "c-refund", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "退款到账回执通知", epistemic: "confirmed", evidenceRefs: ["ev:r5-refund"],
        recordedAt: now + 10, status: "owed", deliveryRecordKey: r5RefundDelivKey, now: now + 10,
      });
      // Unbound flight commitment whose `id` collides with refund's `wakeId` (`"r4-refund"`)!
      await recordWorkCommitmentInTx(tx, {
        id: "r4-refund", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "未绑定交付记录的机票改签承诺", epistemic: "confirmed", evidenceRefs: ["ev:r5-flight-unbound"],
        recordedAt: now + 11, status: "owed", now: now + 11,
      });
    }, BG);
    const r5RefundPubEid = await appendRealPublicationEntry(rootConv, "退款 680 元已原路退回", "r5-08-refund-pub", now + 20, {
      deliveryKey: r5RefundDelivKey,
      commitmentId: "c-refund",
    });
    const r5RefundPubRef = publicationRef(rootCid, r5RefundPubEid);

    await expect(executeWorkHandoff(harness, {
      disposition: "deliver", key: "r4-refund", deliveryStatus: "published",
      publicationRef: r5RefundPubRef, summary: "单一 key 碰撞退款 wakeId 与未绑定机票 commitment.id", now: now + 25,
    }, BG)).rejects.toMatchObject({ status: 409, code: "conflicting_obligation_selector" });

    // Zero state mutation on 409: neither commitment fulfilled, unbound flight commitment still unbound, publication unclaimed!
    const contAfterR508 = (await harness.snapshot(WorkContinuityDoc, BG))!;
    expect(contAfterR508.commitments["c-refund"]?.status).toBe("owed");
    expect(contAfterR508.commitments["r4-refund"]?.status).toBe("owed");
    expect(contAfterR508.commitments["r4-refund"]?.deliveryRecordKey).toBeUndefined();
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.claimedPublications?.[r5RefundPubRef]).toBeUndefined();

    // Disambiguated refund delivery settles ONLY `c-refund`, leaving unbound flight commitment `"r4-refund"` `owed`!
    const disambiguatedRefund = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r5-refund-explicit", deliveryKey: r5RefundDelivKey, commitmentId: "c-refund",
      deliveryStatus: "published", publicationRef: r5RefundPubRef, summary: "仅结清退款承诺", now: now + 30,
    }, BG);
    expect(disambiguatedRefund.syncedCommitmentIds).toEqual(["c-refund"]);
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["c-refund"]?.status).toBe("fulfilled");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["r4-refund"]?.status).toBe("owed");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["r4-refund"]?.deliveryRecordKey).toBeUndefined();

    // --- 2. R4-09: Exact boundary equality `g1WakeEid === g2.baselineEntryId` MUST NEVER allow late untagged g1 AssistantEntry to settle g2 ---
    const g1Eq = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r5-09-g1", wakeId: "wake-r5-eq-boundary", target: "root",
      requested: true, summary: "第一代唤醒", now: now + 100,
    }, BG);
    const g1EqWakeSub = await rootConv.submit({
      type: "write", requestId: g1Eq.deliveryRecord!.requestId,
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", wakeId: "wake-r5-eq-boundary", createdAt: now + 101 } } as never,
    }, BG);
    const g1EqWakeEid = Number(((await g1EqWakeSub.wait(BG)) as { entry?: EntryId }).entry);
    await harness.commit(async (tx) => {
      await settleProactiveDeliveryInTx(tx, g1Eq.deliveryRecord!.key, {
        reviewOutcome: "failed", outcomeReason: "timeout", wakeEntryId: g1EqWakeEid, now: now + 105,
      });
    }, BG);

    // Admit Generation 2 BEFORE any new entry is appended -> `g2EqRec.baselineEntryId === g1EqWakeEid` (exact boundary equality!)
    const g2Eq = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r5-09-g2", wakeId: "wake-r5-eq-boundary", target: "root",
      requested: true, summary: "第二代唤醒（尚未提交自身唤醒条目）", now: now + 110,
    }, BG);
    const g2EqRec = g2Eq.deliveryRecord!;
    expect(g2EqRec.generation).toBe(2);
    expect(g2EqRec.baselineEntryId).toBe(g1EqWakeEid);

    // Now g1's late untagged AssistantEntry lands at `g1EqWakeEid + 1` BEFORE g2 submits its own wake entry!
    const lateG1AsstSub = await rootConv.submit({
      type: "write", requestId: "r5-09-late-g1-reply",
      entry: {
        kind: AssistantEntry.kind,
        data: {},
        model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "第一代超时后的迟到无标记回复" }], timestamp: now + 112 }],
      } as never,
    }, BG);
    const lateG1AsstEid = Number(((await lateG1AsstSub.wait(BG)) as { entry?: EntryId }).entry);
    expect(lateG1AsstEid).toBeGreaterThan(g2EqRec.baselineEntryId!);

    const g2InspectBeforeOwnWake = await inspectWakeTurnOutcome(harness, g2EqRec, {}, BG);
    expect(g2InspectBeforeOwnWake.kind).not.toBe("published");
    await harness.commit(async (tx) => {
      const attempt = await settleProactiveDeliveryInTx(tx, g2EqRec.key, {
        reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published",
        outcomeReason: "assistant_replied", publicationRef: publicationRef(rootCid, lateG1AsstEid),
        wakeEntryId: g1EqWakeEid, now: now + 115,
      });
      expect(attempt?.deliveryStatus).toBe("owed");
      expect(attempt?.publicationRef).toBeUndefined();
      expect(attempt?.wakeEntryId).toBeUndefined();
    }, BG);

    // Once g2 genuinely submits its own wake entry (`> g2EqRec.baselineEntryId`) and receives its own reply, g2 settles cleanly!
    const g2RealWakeSub = await rootConv.submit({
      type: "write", requestId: g2EqRec.requestId,
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", wakeId: "wake-r5-eq-boundary", createdAt: now + 120 } } as never,
    }, BG);
    const g2RealWakeEid = Number(((await g2RealWakeSub.wait(BG)) as { entry?: EntryId }).entry);
    expect(g2RealWakeEid).toBeGreaterThan(g2EqRec.baselineEntryId!);
    const g2RealAsstSub = await rootConv.submit({
      type: "write", requestId: "r5-09-real-g2-reply",
      entry: {
        kind: AssistantEntry.kind,
        data: {},
        model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "第二代真实唤醒后的有效回复" }], timestamp: now + 121 }],
      } as never,
    }, BG);
    const g2RealAsstEid = Number(((await g2RealAsstSub.wait(BG)) as { entry?: EntryId }).entry);
    const g2InspectAfterOwnWake = await inspectWakeTurnOutcome(harness, g2EqRec, {}, BG);
    expect(g2InspectAfterOwnWake).toMatchObject({
      kind: "published", reason: "assistant_replied",
      publicationRef: publicationRef(rootCid, g2RealAsstEid), wakeEntryId: g2RealWakeEid,
    });

    // --- 3. R4-16: Coder DM has ONLY ONE ticket "网关调试" -> "请 Designer 接手海报设计" MUST reject with 409 `unmatched_transfer_target` ---
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-r5-only-gw"] = {
        id: "T-r5-only-gw", commandId: "cmd-r5-gw", title: "网关调试", goal: "排查网关连接抖动", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 901, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: coderCid, createdAt: now + 200, updatedAt: now + 200,
      };
    }, BG);
    const liveCoder = resolveScheduleCallerFromState((await harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: coderCid, topicId: "t-coder", isAutomaticTurn: false,
    });
    const posterMsgEid = await appendRealUserEntry(coderConv, "请 Designer 接手海报设计", "r5-16-poster", now + 205);
    const posterEntries = (await coderConv.entries({ minEntryId: posterMsgEid as EntryId, maxEntryId: posterMsgEid as EntryId }, 1, undefined, BG)).items;
    await expect(
      harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, coderCid, posterEntries, now + 206), BG),
    ).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
    await expect(transferWorkAuthority(harness, {
      caller: liveCoder, targetKey: "ticket:T-r5-only-gw", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "designer", grantedByEntryId: posterMsgEid, now: now + 207,
    }, BG)).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
    const conflictedDeicticEid = await appendRealUserEntry(coderConv, "请 Designer 接手这个海报设计任务", "r5-16-conflicted-deictic", now + 208);
    const conflictedDeicticEntries = (await coderConv.entries({ minEntryId: conflictedDeicticEid as EntryId, maxEntryId: conflictedDeicticEid as EntryId }, 1, undefined, BG)).items;
    await expect(
      harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, coderCid, conflictedDeicticEntries, now + 209), BG),
    ).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
    // `T-r5-only-gw` MUST remain controlled by Coder, NEVER Designer!
    await harness.commit(async (tx) => {
      await assertTicketOperationInTx(tx, "T-r5-only-gw", coderCid);
      await expect(assertTicketOperationInTx(tx, "T-r5-only-gw", designerCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);

    // Explicit conflict-free current-context deictic ("请 Designer 接手这张工单") legitimately transfers `T-r5-only-gw`:
    const cleanDeicticEid = await appendRealUserEntry(coderConv, "请 Designer 接手这张工单", "r5-16-clean-deictic", now + 210);
    const cleanDeicticEntries = (await coderConv.entries({ minEntryId: cleanDeicticEid as EntryId, maxEntryId: cleanDeicticEid as EntryId }, 1, undefined, BG)).items;
    const deicticGrant = await harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, coderCid, cleanDeicticEntries, now + 211), BG);
    expect(deicticGrant?.ownerId).toBe("designer");

    // --- 4. R4-17: Pre-upgrade child grant with `ownerTransferred: true` and NO `ownerSource` (and no direct `mode: "owner"` receipt) NEVER resurrects ---
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-r5-legacy-inh"] = {
        id: "T-r5-legacy-inh", commandId: "cmd-r5-leg", title: "历史继承授权子工单", goal: "防复活校验", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 902, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: coderCid, createdAt: now + 300, updatedAt: now + 300,
      };
      await createGoalInTx(tx, {
        id: "G-r5-legacy-inh", topicId: "t-coder", conversationId: coderCid, owner: "coder",
        userWords: "历史继承子目标", assistantDistillation: "历史继承子目标防复活",
        stopCondition: "验收完成", deliveryTarget: "t-coder", now: now + 300,
      });
    }, BG);
    const liveRoot = resolveScheduleCallerFromState((await harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: rootCid, topicId: "root", isAutomaticTurn: false,
    });
    const legTopicToKuloEid = await appendRealUserEntry(rootConv, "请 Kulo 接手话题 topic:t-coder", "r5-17-tp-kulo", now + 305);
    await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: legTopicToKuloEid, now: now + 306,
    }, BG);
    const legChildSupEid = await appendRealUserEntry(rootConv, "让 Designer 帮我盯着工单 T-r5-legacy-inh", "r5-17-tk-sup", now + 307);
    const legGoalSupEid = await appendRealUserEntry(rootConv, "让 Designer 帮我盯着目标 G-r5-legacy-inh", "r5-17-g-sup", now + 308);
    await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "ticket:T-r5-legacy-inh", kind: "ticket", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "designer", grantedByEntryId: legChildSupEid, now: now + 309,
    }, BG);
    await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "goal:G-r5-legacy-inh", kind: "goal", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "designer", grantedByEntryId: legGoalSupEid, now: now + 310,
    }, BG);

    // Strip `ownerSource` from both child grants to simulate exact pre-upgrade persisted records (`ownerTransferred: true, ownerSource: undefined`)!
    await harness.commit(async (tx) => {
      const hd = await tx.doc(WorkHandoffDoc);
      delete hd.grants["ticket:T-r5-legacy-inh"]!.ownerSource;
      delete hd.grants["goal:G-r5-legacy-inh"]!.ownerSource;
    }, BG);

    // Transfer parent `topic:t-coder` to `designer` -> BOTH legacy child grants MUST cascade to `designer` (`ownerSource: "topic"`), denying Kulo!
    const legTopicToDesEid = await appendRealUserEntry(rootConv, "请 Designer 接手话题 topic:t-coder", "r5-17-tp-des", now + 315);
    await transferWorkAuthority(harness, {
      caller: liveRoot, targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder",
      mode: "owner", targetAgentId: "designer", grantedByEntryId: legTopicToDesEid, now: now + 316,
    }, BG);
    const hdAfterCascade = (await harness.snapshot(WorkHandoffDoc, BG))!;
    expect(hdAfterCascade.grants["ticket:T-r5-legacy-inh"]).toMatchObject({ ownerId: "designer", ownerSource: "topic" });
    expect(hdAfterCascade.grants["goal:G-r5-legacy-inh"]).toMatchObject({ ownerId: "designer", ownerSource: "topic" });
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.goals["G-r5-legacy-inh"]?.owner).toBe("designer");
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const ctrl = await resolveTicketControlConversationInTx(tx, st, st.tickets["T-r5-legacy-inh"]!);
      expect(ctrl.effectiveConversationId).toBe(designerCid);
      expect(ctrl.grantValid).toBe(true);
      await assertTicketOperationInTx(tx, "T-r5-legacy-inh", designerCid);
      await expect(assertTicketOperationInTx(tx, "T-r5-legacy-inh", rootCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);

    // Also simulate already-diverged pre-upgrade disk state (legacy child grant still claims `ownerId: "kulo", ownerTransferred: true, ownerSource: undefined` with no direct `"owner"` receipt while parent topic has no matching grant for Kulo):
    await harness.commit(async (tx) => {
      const [hd, st, asst] = await Promise.all([tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      delete hd.grants["topic:t-coder"];
      const forgedLegacy = hd.grants["ticket:T-r5-legacy-inh"]!;
      forgedLegacy.ownerId = "kulo";
      forgedLegacy.ownerTransferred = true;
      delete forgedLegacy.ownerSource;
      const { computeWorkTargetAuthEpoch } = await import("../packages/hub/src/schedule-authority.js");
      forgedLegacy.authEpoch = computeWorkTargetAuthEpoch(st, asst, forgedLegacy);
      const ctrl = await resolveTicketControlConversationInTx(tx, st, st.tickets["T-r5-legacy-inh"]!);
      expect(ctrl.grantValid).toBe(false);
      expect(ctrl.effectiveConversationId).toBeUndefined();
      await expect(assertTicketOperationInTx(tx, "T-r5-legacy-inh", rootCid)).rejects.toMatchObject({ status: 403, code: "ticket_scope_denied" });
    }, BG);

    // --- 5. R4-13 & R4-18 on Real Production Hub ---
    let apiRepliesCount = 0;
    const { hub, setBrainProvider } = await openTriEngineHub({
      onApiTurn: (req, idx) => {
        if (collectContextTools(req).size === 0) return txt('{"title":"移交校验"}');
        apiRepliesCount++;
        return txt(`r5-builtin-reply-${idx}`);
      },
      onAcpTurn: (turn, idx) => { turn.emitText(`r5-acp-${idx}`); turn.finish("end_turn"); },
    });
    // Use built-in `pi-durable` engine (`provider = undefined`) to exercise the built-in turn composer.
    await setBrainProvider(undefined);
    const hubRootCid = Number(hub.rootConversation.id);
    const hubCoder = await hub.collaboration.saveAgent({
      name: "Coder", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const hubDesigner = await hub.collaboration.saveAgent({
      name: "Designer", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const hubCoderCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![hubCoder.topicId]!.conversationId;

    // (R4-13): Built-in natural foreground turn hitting `409 goal_authority_sync_failed` MUST NOT silently swallow the error and continue replying!
    await hub.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "G-r5-13-builtin", topicId: hubCoder.topicId, conversationId: hubCoderCid, owner: hubCoder.id,
        userWords: "内置会话移交异常阻断校验", assistantDistillation: "内置移交阻断目标",
        stopCondition: "验收通过", deliveryTarget: hubCoder.topicId, now,
      });
      (await tx.doc(WorkContinuityDoc)).goalGenerationHighWater!["G-r5-13-builtin"] = 888;
    }, BG);
    const repliesBeforeR513 = apiRepliesCount;
    let builtinTurnFailed = false;
    await sendAndWait(hub, `请 ${hubDesigner.name} 接手目标 G-r5-13-builtin`, { topicId: "root" }).catch(() => {
      builtinTurnFailed = true;
    });
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    const latestRootEntries = (await hub.rootConversation.entries({ order: "descending" }, 6, undefined, BG)).items;
    const latestAsst = latestRootEntries.find((e) => AssistantEntry.is(e));
    const latestStopReason = latestAsst && AssistantEntry.is(latestAsst)
      ? (latestAsst.model?.[0] as { stopReason?: string } | undefined)?.stopReason
      : undefined;
    expect(builtinTurnFailed || latestStopReason === "error" || apiRepliesCount === repliesBeforeR513).toBe(true);
    expect(apiRepliesCount).toBe(repliesBeforeR513);
    expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.goals["G-r5-13-builtin"]?.owner).toBe(hubCoder.id);
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.grants["goal:G-r5-13-builtin"]).toBeUndefined();

    // (R4-18a): Crash before `steer` commit + replay of same `commandId` MUST NOT deadlock ticket in `waiting`, and post-commit `broadcastTickets` error MUST NOT revert `approved` to `denied`!
    const decCardTk = await hub.dispatchTicket({
      commandId: "cmd-r5-18-atomic", title: "确认卡单事务原子提交工单", goal: "原子提交验证", scope: "只读",
      envId: "local", originConversationId: hubRootCid, inlineWaitMs: 0,
    }, BG);
    const decTid = decCardTk.id;
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[decTid];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    const decOpts = [{ id: "proceed", label: "确认继续", tone: "primary" as const, action: "reply" as const }];
    const decBuilt = buildTicketDecisionCard({ title: "部署确认", question: "是否继续部署？", options: decOpts });
    const { confirmation: decCfm } = await hub.actionConfirmations.ensurePendingCard({
      conversationId: hubRootCid, topicId: "root", ticketId: decTid, callId: "call-r5-18-dec",
      kind: "ticket_decision", fingerprint: ticketDecisionFingerprint({ ticketId: decTid, runEpoch: 1, question: "是否继续部署？", options: decOpts }),
      cardInput: decBuilt.input, logicalIds: decBuilt.logicalIds,
      payload: { kind: "ticket_decision", ticketId: decTid, runEpoch: 1, question: "是否继续部署？", options: decOpts },
    }, BG);
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[decTid]!;
      tk.status = "waiting";
      tk.waiting = { reason: "user", since: Date.now(), detail: "是否继续部署？", options: decOpts, cardId: decCfm.cardId, requestId: decCfm.id };
      delete tk.finalRelay; delete tk.finalRelayPending; delete tk.deliveryClaim;
    }, BG);
    const uiDec = (await hub.uiCards.get(decCfm.cardId!))!;
    const proceedActId = uiDec.actions.find((a) => a.label === "确认继续")!.id;
    const sameUiInput = { cardId: uiDec.cardId, revision: uiDec.revision, actionId: proceedActId, values: {}, commandId: "cmd-r5-18-click-replay" };

    // 1) Simulate crash right before steer commit (`processText` throws transient runtime error):
    const crashSpy = vi.spyOn(hub.connectionManager, "processText").mockRejectedValueOnce(new Error("Simulated crash before steer tx commit"));
    await expect(hub.submitUiAction(sameUiInput)).rejects.toThrow("Simulated crash before steer tx commit");
    crashSpy.mockRestore();

    // Card MUST still be `ready`, confirmation MUST still be `pending` (neither `approved` nor `denied`), and ticket MUST still be `waiting`!
    expect((await hub.uiCards.get(uiDec.cardId))?.status).toBe("ready");
    expect((await hub.actionConfirmations.getById(decCfm.id, BG))?.status).toBe("pending");
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[decTid]?.status).toBe("waiting");

    // 2) Replay the EXACT SAME `commandId` WHILE `broadcastTickets` throws a post-commit error -> MUST atomically commit card + confirmation + steer AND NEVER revert confirmation to `denied`!
    const bcastSpy = vi.spyOn(hub._rt.runtimeGates, "broadcastTickets").mockRejectedValueOnce(new Error("Post-commit broadcast failure"));
    const replayReceipt = await hub.submitUiAction(sameUiInput);
    bcastSpy.mockRestore();
    expect(replayReceipt.status).toBe("submitted");
    const cfmAfterAtomic = (await hub.harness.snapshot(ActionConfirmationsDoc, BG))?.byId?.[decCfm.id];
    expect(cfmAfterAtomic?.status).toBe("approved");
    expect(cfmAfterAtomic?.executed).toBe(true);
    expect((await hub.uiCards.get(uiDec.cardId))?.status).toBe("submitted");
    const tkAfterAtomic = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[decTid];
    expect(tkAfterAtomic?.waiting).toBeUndefined();

    // (R4-18b): Manual `user_task_instruction` branch (`ticket-control-service.ts:318-355`) enforces `assertTicketOperationInTx` & `live.waiting?.requestId === pend.id` in-tx WITHOUT pre-settling UI card on failure!
    const manCardTk = await hub.dispatchTicket({
      commandId: "cmd-r5-18-manual-cas", title: "手动指令CAS工单", goal: "手动指令CAS校验", scope: "只读",
      envId: "local", originConversationId: hubRootCid, inlineWaitMs: 0,
    }, BG);
    const manTid = manCardTk.id;
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[manTid];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    const hostBuilt = buildHostActionConfirmCard({ envName: "Local Mac", summary: "清理缓存目录", commands: ["rm -rf /tmp/demo-cache"] });
    const { confirmation: hostCfm } = await hub.actionConfirmations.ensurePendingCard({
      conversationId: hubRootCid, topicId: "root", ticketId: manTid, callId: "call-r5-18-host",
      kind: "host_action", fingerprint: hostActionFingerprint({ envId: "local", commands: ["rm -rf /tmp/demo-cache"], ticketId: manTid, runEpoch: 1 }),
      cardInput: hostBuilt.input, logicalIds: hostBuilt.logicalIds,
      payload: { kind: "host_action", envId: "local", envName: "Local Mac", summary: "清理缓存目录", commands: ["rm -rf /tmp/demo-cache"], ticketId: manTid, runEpoch: 1 },
    }, BG);
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[manTid]!;
      tk.status = "waiting";
      tk.runEpoch = 1;
      tk.waiting = { reason: "user", since: Date.now(), detail: "请确认本机操作", cardId: hostCfm.cardId, requestId: hostCfm.id };
      delete tk.finalRelay; delete tk.finalRelayPending; delete tk.deliveryClaim;
    }, BG);

    // Mutate `waiting.requestId` (or `runEpoch`) concurrently inside `processText` BEFORE manual branch's `d.harness.commit`:
    const origProc = hub.connectionManager.processText.bind(hub.connectionManager);
    const manualRaceSpy = vi.spyOn(hub.connectionManager, "processText").mockImplementationOnce(async (...args) => {
      await hub.harness.commit(async (tx) => {
        const tk = (await tx.doc(KuloStateDoc)).tickets[manTid]!;
        tk.waiting = { reason: "user", since: Date.now(), detail: "已切换至新等待请求", requestId: "cfm_newer_other" };
      }, BG);
      return origProc(...args);
    });
    await expect(hub.steerTicket({
      ticketId: manTid, commandId: "cmd-r5-18-manual-stale", text: "改用只读 ls 检查",
    })).rejects.toMatchObject({ status: 409, code: "ticket_authority_changed" });
    manualRaceSpy.mockRestore();

    // Because UI card settlement + `ActionConfirmationsDoc` resolution moved INSIDE the single CAS tx, NEITHER leaked!
    expect((await hub.uiCards.get(hostCfm.cardId!))?.status).toBe("ready");
    expect((await hub.actionConfirmations.getById(hostCfm.id, BG))?.status).toBe("pending");
  });

  it("18. Gate 2-4 R6 (#337 R4-09, P2-03, R4-13, R4-16, R4-17, P3-04 & R4-18): reproduces and seals all 7 R5 verdict counterexamples verbatim", async () => {
    const { harness, rootConv, coderConv, rootCid, coderCid, designerCid } = await openBareHarness();
    const now = 1_790_000_000_000;

    // --- 1. R4-09 (a): Generation 1 registers wake entry & times out -> Generation 2 passes reused explicit `requestId` before submitting own wake -> Generation 1 late reply MUST NEVER settle Generation 2 ---
    const g1ReuseSub = await rootConv.submit({
      type: "write", requestId: "req-r6-explicit-shared",
      entry: {
        kind: CoordinatorEventEntry.kind,
        data: { eventKind: "assistant_proactive_wake", wakeId: "wake-r6-09-reuse", requestId: "req-r6-explicit-shared", createdAt: now + 10 },
      } as never,
    }, BG);
    const g1ReuseWakeEid = Number(((await g1ReuseSub.wait(BG)) as { entry?: EntryId }).entry);
    const g1ReuseRec = await harness.commit(async (tx) => {
      const rec = await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-r6-09-reuse", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-r6-09", situationKey: "sit:r6-09", sourceApp: "kulo:handoff", sourceLabel: "Kulo",
        title: "第一代唤醒", summary: "g1", ruleIds: ["r-r6-09"], requestId: "req-r6-explicit-shared",
        wakeEntryId: g1ReuseWakeEid, createdAt: now + 10, updatedAt: now + 10,
      });
      return JSON.parse(JSON.stringify(await settleProactiveDeliveryInTx(tx, rec.key, {
        reviewOutcome: "uncertain", outcomeReason: "timeout", wakeEntryId: g1ReuseWakeEid, now: now + 15,
      }))) as ProactiveDeliveryRecord;
    }, BG);
    expect(g1ReuseRec.wakeEntryId).toBe(g1ReuseWakeEid);

    // Admit Generation 2 attempting to reuse explicit `requestId: "req-r6-explicit-shared"` (before submitting g2 wake):
    const g2ReuseRec = await harness.commit(async (tx) => JSON.parse(JSON.stringify(await admitProactiveDeliveryInTx(tx, {
      wakeId: "wake-r6-09-reuse", target: "root", conversationId: rootCid, generation: 2, track: "requested",
      situationId: "sit-r6-09", situationKey: "sit:r6-09", sourceApp: "kulo:handoff", sourceLabel: "Kulo",
      title: "第二代唤醒", summary: "g2", ruleIds: ["r-r6-09"], requestId: "req-r6-explicit-shared",
      createdAt: now + 20, updatedAt: now + 20,
    }))) as ProactiveDeliveryRecord, BG);
    expect(g2ReuseRec.requestId).toBe("req-r6-explicit-shared:g2");
    expect(g2ReuseRec.baselineEntryId).toBe(g1ReuseWakeEid);
    expect(g2ReuseRec.wakeEntryId).toBeUndefined();

    // Generation 1 late reply lands AFTER g2 admission (even carrying `wakeRequestId: "req-r6-explicit-shared"`!):
    const g1LateTaggedSub = await rootConv.submit({
      type: "write", requestId: "r6-09-late-g1-tagged",
      entry: {
        kind: AssistantEntry.kind,
        data: { wakeRequestId: "req-r6-explicit-shared" },
        model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "第一代迟到带旧 requestId 的回复" }], timestamp: now + 22 }],
      } as never,
    }, BG);
    const g1LateTaggedEid = Number(((await g1LateTaggedSub.wait(BG)) as { entry?: EntryId }).entry);

    expect((await inspectWakeTurnOutcome(harness, g2ReuseRec, {}, BG)).kind).not.toBe("published");
    expect((await inspectWakeTurnOutcome(harness, { ...g2ReuseRec, requestId: "req-r6-explicit-shared" }, {}, BG)).kind).not.toBe("published");
    await harness.commit(async (tx) => {
      const settled = await settleProactiveDeliveryInTx(tx, g2ReuseRec.key, {
        reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published",
        outcomeReason: "assistant_replied", publicationRef: publicationRef(rootCid, g1LateTaggedEid),
        wakeEntryId: g1ReuseWakeEid, now: now + 25,
      });
      expect(settled?.deliveryStatus).toBe("owed");
      expect(settled?.publicationRef).toBeUndefined();
      expect(settled?.wakeEntryId).toBeUndefined();
    }, BG);

    // --- 1. R4-09 (b): Late `ContentPublicationEntry` carrying ONLY shared `wakeId` MUST NEVER settle Generation 2 via `executeWorkHandoffInTx` ---
    const g1PubHandoff = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r6-09-pub-g1", wakeId: "wake-r6-09-pub", target: "root",
      requested: true, summary: "公开回执第一代", now: now + 30,
    }, BG);
    const g1PubWakeSub = await rootConv.submit({
      type: "write", requestId: g1PubHandoff.deliveryRecord!.requestId,
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", wakeId: "wake-r6-09-pub", createdAt: now + 31 } } as never,
    }, BG);
    const g1PubWakeEid = Number(((await g1PubWakeSub.wait(BG)) as { entry?: EntryId }).entry);
    await harness.commit(async (tx) => {
      await recordWorkCommitmentInTx(tx, {
        id: "c-r6-09-pub", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "第二代不可被迟到共享 wakeId 公开回执误核销", epistemic: "confirmed", evidenceRefs: ["ev:r6-09"],
        recordedAt: now + 30, status: "owed", deliveryRecordKey: g1PubHandoff.deliveryRecord!.key, now: now + 30,
      });
      await settleProactiveDeliveryInTx(tx, g1PubHandoff.deliveryRecord!.key, {
        reviewOutcome: "failed", outcomeReason: "timeout", wakeEntryId: g1PubWakeEid, now: now + 35,
      });
    }, BG);
    const g2PubHandoff = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r6-09-pub-g2", wakeId: "wake-r6-09-pub", target: "root",
      commitmentId: "c-r6-09-pub", requested: true, summary: "公开回执第二代待唤醒", now: now + 40,
    }, BG);
    const g2PubRec = g2PubHandoff.deliveryRecord!;
    expect(g2PubRec.generation).toBe(2);

    const lateSharedWakePubEid = await appendRealPublicationEntry(rootConv, "仅携带共享 wakeId 的第一代迟到公开回执", "r6-09-late-pub", now + 42, {
      wakeId: "wake-r6-09-pub",
    });
    const lateSharedWakePubRef = publicationRef(rootCid, lateSharedWakePubEid);
    const rejectedLatePub = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r6-09-pub-settle-late", wakeId: "wake-r6-09-pub", target: "root",
      commitmentId: "c-r6-09-pub", deliveryStatus: "published", publicationRef: lateSharedWakePubRef,
      summary: "企图用迟到共享 wakeId 回执结清第二代", now: now + 45,
    }, BG);
    expect(rejectedLatePub.deliveryRecord?.deliveryStatus).toBe("owed");
    expect(rejectedLatePub.deliveryRecord?.publicationRef).toBeUndefined();
    expect(rejectedLatePub.syncedCommitmentIds).toBeUndefined();
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["c-r6-09-pub"]?.status).toBe("owed");

    // Genuine Generation 2 publication explicitly carrying `deliveryKey: g2PubRec.key` settles cleanly:
    const realG2PubEid = await appendRealPublicationEntry(rootConv, "显式携带第二代 deliveryKey 的真实公开回执", "r6-09-real-g2-pub", now + 48, {
      wakeId: "wake-r6-09-pub", deliveryKey: g2PubRec.key,
    });
    const acceptedG2Pub = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r6-09-pub-settle-ok", wakeId: "wake-r6-09-pub", target: "root",
      commitmentId: "c-r6-09-pub", deliveryStatus: "published", publicationRef: publicationRef(rootCid, realG2PubEid),
      summary: "第二代真实回执结清", now: now + 50,
    }, BG);
    expect(acceptedG2Pub.deliveryRecord?.deliveryStatus).toBe("published");
    expect(acceptedG2Pub.syncedCommitmentIds).toEqual(["c-r6-09-pub"]);

    // --- 2. P2-03 (`proactive-delivery.ts`): preserve `notificationPending: true` on `publish_requested`, enforce `sendingLeaseUntil` & `expectedSendToken`, purge/validate `attachNext` on `forgetEvents` / cancel / `selectedProfiles` / `forgottenTerms`, and compute Lark profile authEpoch ---
    const p203Key = proactiveDeliveryKey("wake-r6-p203", "root", 1);
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-r6-p203", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-p203", situationKey: "sit:p203", sourceApp: "lark:ops", sourceLabel: "飞书",
        title: "持续监控告警", summary: "审议交付", ruleIds: ["rule-cont-1"], requestId: "req-r6-p203",
        createdAt: now + 58, updatedAt: now + 58,
      });
      await recordWorkCommitmentInTx(tx, {
        id: "c-r6-p203", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "发布且通知确认后才结清", epistemic: "confirmed", evidenceRefs: ["ev:p203"],
        recordedAt: now + 58, status: "owed", deliveryRecordKey: p203Key, now: now + 58,
      });
    }, BG);
    const p203PubEid = await appendRealPublicationEntry(rootConv, "持续监控规则在线审议公开条目", "r6-p203-pub", now + 60, {
      deliveryKey: p203Key,
    });
    await harness.commit(async (tx) => {
      const settled = await settleProactiveDeliveryInTx(tx, p203Key, {
        reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published",
        publicationRef: publicationRef(rootCid, p203PubEid), notificationPending: true, notificationId: "notif-r6-p203",
        now: now + 61,
      });
      expect(settled?.deliveryStatus).toBe("published");
      expect(settled?.notificationPending).toBe(true);
    }, BG);
    // Commitment stays `owed` while `notificationPending === true`, and `listRecoverableProactiveDeliveries` still sees it!
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["c-r6-p203"]?.status).toBe("owed");
    expect(listRecoverableProactiveDeliveries(await harness.snapshot(ProactiveDeliveryDoc, BG)).some((r) => r.key === p203Key)).toBe(true);

    // Expired `sendingLeaseUntil` (30,001ms elapsed) OR mismatched `expectedSendToken` MUST return `false`!
    await harness.commit(async (tx) => {
      const rec = (await tx.doc(ProactiveDeliveryDoc)).records[p203Key]!;
      rec.activeSendToken = "send-tok-1";
      rec.sendingLeaseUntil = now + 90_000;
    }, BG);
    expect(await harness.commit((tx) => confirmProactiveNotificationInTx(tx, p203Key, now + 80_000, { expectedSendToken: "send-tok-wrong" }), BG)).toBe(false);
    expect(await harness.commit((tx) => confirmProactiveNotificationInTx(tx, p203Key, now + 90_001, { expectedSendToken: "send-tok-1" }), BG)).toBe(false);
    expect(await harness.commit((tx) => confirmProactiveNotificationInTx(tx, p203Key, now + 90_001), BG)).toBe(false);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[p203Key]?.notificationPending).toBe(true);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[p203Key]?.notifiedAt).toBeUndefined();

    // Fresh lease + matching `expectedSendToken` confirms notification and fulfills commitment:
    await harness.commit(async (tx) => {
      const rec = (await tx.doc(ProactiveDeliveryDoc)).records[p203Key]!;
      rec.activeSendToken = "send-tok-2";
      rec.sendingLeaseUntil = now + 120_000;
    }, BG);
    expect(await harness.commit((tx) => confirmProactiveNotificationInTx(tx, p203Key, now + 100_000, { expectedSendToken: "send-tok-2" }), BG)).toBe(true);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[p203Key]?.notificationPending).toBeUndefined();
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[p203Key]?.notifiedAt).toBe(now + 100_000);
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["c-r6-p203"]?.status).toBe("fulfilled");

    // `computeProactiveAuthEpoch` + `attach_next` revocation across `forgetEvents`, `cancelled` delivery, `selectedProfiles` drift & `forgottenTerms`:
    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.lark = { enabled: true, selectedProfiles: ["finance", "ops"] };
      asst.providerEpochs = { "lark:ops": 1, lark: 1 };
    }, BG);
    const st0 = (await harness.snapshot(KuloStateDoc, BG))!;
    const asst0 = (await harness.snapshot(AssistantDoc, BG))!;
    const epOps0 = computeProactiveAuthEpoch(asst0, st0, "root", "lark:ops");
    expect(computeProactiveAuthEpoch({ ...asst0, lark: { enabled: true, selectedProfiles: ["ops", "finance"] } }, st0, "root", "lark:ops")).toBe(epOps0);
    expect(computeProactiveAuthEpoch({ ...asst0, providerEpochs: { "lark:ops": 1, lark: 2 } }, st0, "root", "lark:ops")).not.toBe(epOps0);
    expect(computeProactiveAuthEpoch({ ...asst0, lark: { enabled: true, selectedProfiles: ["ops"] } }, st0, "root", "lark:ops")).not.toBe(epOps0);

    const attachDelivRec = await harness.commit(async (tx) => JSON.parse(JSON.stringify(await admitProactiveDeliveryInTx(tx, {
      wakeId: "wake-r6-attach-ev", target: "root", conversationId: rootCid, generation: 1, track: "unrequested",
      situationId: "sit-r6-att", situationKey: "sit:r6-att", sourceApp: "lark:ops", sourceLabel: "飞书",
      title: "推理期撤回事项", summary: "机密纪要", ruleIds: [], sourceEventIds: ["ev-r6-forget-1"],
      requestId: "req-r6-att-1", createdAt: now + 110, updatedAt: now + 110,
    }))) as ProactiveDeliveryRecord, BG);
    await enqueuePrivateAttachNext(harness, {
      id: "att-r6-ev", conversationId: rootCid, topicId: "root", summary: "待顺带提示：飞书纪要跟进",
      deliveryRecordKey: attachDelivRec.key, sourceApp: "lark:ops", sourceEventIds: ["ev-r6-forget-1"], authEpoch: epOps0,
    }, BG);
    const preRevokeSel = selectPendingAttachNext(await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, st0);
    expect(preRevokeSel.ids).toEqual(["att-r6-ev"]);

    // `forgetEvents` -> `cancelProactiveDeliveriesForDeletedEventsInTx` synchronously purges `att-r6-ev`!
    await harness.commit((tx) => cancelProactiveDeliveriesForDeletedEventsInTx(tx, { eventIds: ["ev-r6-forget-1"], now: now + 115 }), BG);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext[String(rootCid)]).toBeUndefined();
    expect(selectPendingAttachNext(await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, st0).ids).toEqual([]);
    expect(await consumePrivateAttachNext(harness, rootCid, preRevokeSel.tokens, BG)).toBe(0);

    // Enqueue with `sourceApp: "lark:ops"` + `forgottenTerms` live verification on `selectPendingAttachNext` & `consumePrivateAttachNext`:
    await enqueuePrivateAttachNext(harness, {
      id: "att-r6-profile", conversationId: rootCid, topicId: "root", summary: "顺带提示：极光专案排期表",
      sourceApp: "lark:ops", authEpoch: epOps0,
    }, BG);
    const profTokens = selectPendingAttachNext(await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, st0, undefined, {
      assistantDoc: await harness.snapshot(AssistantDoc, BG), personalityDoc: await harness.snapshot(PersonalityDoc, BG),
    }).tokens;
    expect(profTokens).toHaveLength(1);
    // Mutate `selectedProfiles` (`["finance","ops"] -> ["finance"]`) -> `selectPendingAttachNext` & `consumePrivateAttachNext` reject!
    await harness.commit(async (tx) => { (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["finance"] }; }, BG);
    expect(selectPendingAttachNext(await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, st0, undefined, {
      assistantDoc: await harness.snapshot(AssistantDoc, BG), personalityDoc: await harness.snapshot(PersonalityDoc, BG),
    }).ids).toEqual([]);
    expect(await consumePrivateAttachNext(harness, rootCid, profTokens, BG)).toBe(0);

    // Tombstone `forgottenTerms` check:
    await enqueuePrivateAttachNext(harness, {
      id: "att-r6-tombstone", conversationId: rootCid, topicId: "root", summary: "顺带提示：深海潜航预算细节",
    }, BG);
    const tombTokens = selectPendingAttachNext(await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, st0).tokens;
    await harness.commit(async (tx) => {
      const p = await tx.doc(PersonalityDoc);
      p.forgottenTerms = [{ term: "深海潜航", normalized: "深海潜航", addedAt: now + 120 }];
    }, BG);
    expect(selectPendingAttachNext(await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, st0, undefined, {
      personalityDoc: await harness.snapshot(PersonalityDoc, BG),
    }).ids).toEqual([]);
    expect(await consumePrivateAttachNext(harness, rootCid, tombTokens, BG)).toBe(0);

    // --- 3. R4-13 (`work-handoff.ts`): plain `Error("commit failed")` inside transfer commit rolls back owner & propagates out of `prepareMainBrainNaturalTurnInTx` without silent fallback ---
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-r6-13"] = {
        id: "T-r6-13", commandId: "cmd-r6-13", title: "移交回滚校验工单", goal: "回滚校验", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 913, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: coderCid, createdAt: now + 130, updatedAt: now + 130,
      };
    }, BG);
    const r613Eid = await appendRealUserEntry(rootConv, "请 Kulo 接手工单 T-r6-13", "r6-13-plain-err", now + 131);
    await expect(harness.commit(async (tx) => {
      await prepareMainBrainNaturalTurnInTx(tx, {
        cid: rootCid, inputEntryIds: [r613Eid], projectScope: null, scoped: false, authorId: "kulo", redact: idFn,
      });
      expect((await tx.doc(WorkHandoffDoc)).grants["ticket:T-r6-13"]?.ownerId).toBe("kulo");
      throw new Error("commit failed");
    }, BG)).rejects.toThrow("commit failed");
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.grants["ticket:T-r6-13"]).toBeUndefined();

    // --- 4. R4-16: Exact R5 counterexample — Coder DM has ONLY ONE ticket `{ title: "网关调试", goal: "请帮我排查网关连接抖动" }`, user says `"请 Designer 帮我接手海报设计"` -> MUST reject with 409 `unmatched_transfer_target` (NEVER match `"帮我"`) ---
    const r16Harness = await openBareHarness();
    await r16Harness.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-r6-16-gw"] = {
        id: "T-r6-16-gw", commandId: "cmd-r6-16", title: "网关调试", goal: "请帮我排查网关连接抖动", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 916, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: r16Harness.coderCid, createdAt: now + 160, updatedAt: now + 160,
      };
    }, BG);
    const r16CoderCaller = resolveScheduleCallerFromState((await r16Harness.harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: r16Harness.coderCid, topicId: "t-coder", isAutomaticTurn: false,
    });
    const r16PosterEid = await appendRealUserEntry(r16Harness.coderConv, "请 Designer 帮我接手海报设计", "r6-16-bangwo", now + 161);
    const r16PosterEntries = (await r16Harness.coderConv.entries({ minEntryId: r16PosterEid as EntryId, maxEntryId: r16PosterEid as EntryId }, 1, undefined, BG)).items;
    await expect(
      r16Harness.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16Harness.coderCid, r16PosterEntries, now + 162), BG),
    ).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
    await expect(transferWorkAuthority(r16Harness.harness, {
      caller: r16CoderCaller, targetKey: "ticket:T-r6-16-gw", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "designer", grantedByEntryId: r16PosterEid, now: now + 163,
    }, BG)).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
    expect((await r16Harness.harness.snapshot(WorkHandoffDoc, BG))?.grants["ticket:T-r6-16-gw"]).toBeUndefined();

    // --- 5. R4-17: `isGoalWorkAuthorityLiveInDocs` returns `false` when parent topic owner is `designer`, sub-Goal is `kulo`, and sub-grant has `ownerTransferred: true` without `ownerSource` or direct `"owner"` receipt ---
    await harness.commit(async (tx) => {
      const [hd, st, asst, cont] = await Promise.all([
        tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
      ]);
      await createGoalInTx(tx, {
        id: "G-r6-17-diverged", topicId: "t-coder", conversationId: coderCid, owner: "kulo",
        userWords: "升级前历史分歧子目标", assistantDistillation: "升级前历史分歧子目标",
        stopCondition: "完成", deliveryTarget: "t-coder", now: now + 170,
      });
      const goal = cont.goals["G-r6-17-diverged"]!;
      hd.grants["topic:t-coder"] = {
        targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder", ownerId: "designer", supervisors: [],
        generation: 2, revision: 10, ownerTransferred: true, ownerSource: "self", updatedAt: now + 171,
        authEpoch: computeWorkTargetAuthEpoch(st, asst, { targetKey: "topic:t-coder", topicId: "t-coder", ownerId: "designer", supervisors: [], generation: 2 }),
      };
      const divergedEpoch = computeWorkTargetAuthEpoch(st, asst, {
        targetKey: "goal:G-r6-17-diverged", topicId: "t-coder", ownerId: "kulo", supervisors: ["designer"], generation: goal.generation,
      });
      goal.supervisors = ["designer"];
      goal.authEpoch = divergedEpoch;
      hd.grants["goal:G-r6-17-diverged"] = {
        targetKey: "goal:G-r6-17-diverged", kind: "goal", topicId: "t-coder", ownerId: "kulo", supervisors: ["designer"],
        generation: goal.generation, revision: 9, ownerTransferred: true, authEpoch: divergedEpoch, updatedAt: now + 170,
      };
      expect(isWorkGrantLiveInDocs(hd, st, asst, hd.grants["goal:G-r6-17-diverged"])).toBe(false);
      expect(isGoalWorkAuthorityLiveInDocs(hd, st, asst, goal)).toBe(false);
      expect(validateAndVoidPendingWakeInDocs(hd, st, asst, cont, {
        ownerId: "kulo", targetKey: "goal:G-r6-17-diverged", targetKind: "goal", authEpoch: divergedEpoch,
      }, now + 172)).toBe(false);
    }, BG);
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "r6-17-diverged-wake", ownerId: "kulo",
      targetKey: "goal:G-r6-17-diverged", targetKind: "goal", summary: "分歧历史子目标唤醒应被拒绝", now: now + 173,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });

    // --- 6. P3-04 Counterexample 2: Backup-restore freeze blocks ALL plain `wake_owner` enqueueing (`409 backup_restore_frozen`) & skips pre-freeze `pendingWakes` dispatch until explicit reconfirm unfreezes ---
    await harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "G-r6-freeze", topicId: "root", conversationId: rootCid, owner: "kulo",
        userWords: "追踪核心备份恢复目标", assistantDistillation: "备份恢复冻结验证目标",
        stopCondition: "完成恢复验证", deliveryTarget: "root", now: now + 200,
      });
    }, BG);
    const preFreezeWake = await executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "plain-owner-wake-pre", ownerId: "kulo",
      targetKey: "goal:G-r6-freeze", targetKind: "goal", priority: true,
      summary: "冻结前已排入的普通 owner 唤醒", now: now + 201,
    }, BG);
    expect(preFreezeWake.pendingDispatch).toBe(true);
    expect(preFreezeWake.idempotencyKey).toBe("plain-owner-wake-pre:1");

    await harness.commit((tx) => freezeOnBackupRestoreInTx(tx, { markGlobalFrozen: true, now: now + 205 }), BG);
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.goals["G-r6-freeze"]).toMatchObject({ status: "paused", backupFrozen: true });

    // Post-freeze plain `wake_owner` (both Goal-targeted AND unscoped plain wake without `checkback:` prefix) MUST throw `409 backup_restore_frozen`!
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "plain-owner-wake-post-goal", ownerId: "kulo",
      targetKey: "goal:G-r6-freeze", targetKind: "goal", priority: true, summary: "冻结后排入目标唤醒", now: now + 206,
    }, BG)).rejects.toMatchObject({ status: 409, code: "backup_restore_frozen" });
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "plain-owner-wake-post-unscoped", ownerId: "kulo",
      priority: true, summary: "冻结后排入无前缀普通唤醒", now: now + 207,
    }, BG)).rejects.toMatchObject({ status: 409, code: "backup_restore_frozen" });

    const dispatchedDuringFreeze: string[] = [];
    const frozenReconcile = await reconcilePendingOwnerWakes(harness, {
      onKuloBackstageWake: (ev) => { dispatchedDuringFreeze.push(ev.key); },
      now: () => now + 210,
    }, BG);
    expect(dispatchedDuringFreeze).toEqual([]);
    expect(frozenReconcile).toEqual({ dispatched: [], cancelled: [], remaining: ["plain-owner-wake-pre:1"] });
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["plain-owner-wake-pre:1"]?.status).toBe("pending");

    // Explicit foreground user reconfirm unfreezes `G-r6-freeze` -> pre-freeze `plain-owner-wake-pre:1` now dispatches cleanly!
    const reconfirmEid = await appendRealUserEntry(rootConv, "确认恢复并继续执行目标 G-r6-freeze", "r6-p304-reconfirm", now + 215);
    await harness.commit((tx) => reconfirmRestoredGoalInTx(tx, {
      goalId: "G-r6-freeze", confirmedByEntryId: reconfirmEid, now: now + 216,
    }), BG);
    const unfrozenReconcile = await reconcilePendingOwnerWakes(harness, {
      onKuloBackstageWake: (ev) => { dispatchedDuringFreeze.push(ev.key); },
      now: () => now + 220,
    }, BG);
    expect(unfrozenReconcile.dispatched).toEqual(["plain-owner-wake-pre:1"]);
    expect(dispatchedDuringFreeze).toEqual(["plain-owner-wake-pre"]);

    // --- 7. R4-18 Counterexamples 1 & 2 on Real Production Hub ---
    let builtinReplies = 0;
    const { hub, setBrainProvider } = await openTriEngineHub({
      onApiTurn: (req, idx) => (collectContextTools(req).size === 0 ? txt('{"title":"R6"}') : (builtinReplies++, txt(`r6-reply-${idx}`))),
      onAcpTurn: (turn, idx) => { turn.emitText(`r6-acp-${idx}`); turn.finish("end_turn"); },
    });
    await setBrainProvider(undefined);
    const hubRootCid = Number(hub.rootConversation.id);

    // (7a) R4-13 built-in extension: plain `Error("commit failed")` inside transfer commit aborts turn without reply or leaked grant:
    const hubCoder = await hub.collaboration.saveAgent({
      name: "Coder", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const hubDesigner = await hub.collaboration.saveAgent({
      name: "Designer", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off" },
    });
    const hubCoderCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![hubCoder.topicId]!.conversationId;
    await hub.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "G-r6-13-ext", topicId: hubCoder.topicId, conversationId: hubCoderCid, owner: hubCoder.id,
        userWords: "内置扩展普通异常校验", assistantDistillation: "内置扩展普通异常目标",
        stopCondition: "完成", deliveryTarget: hubCoder.topicId, now,
      });
    }, BG);
    const origCommit = hub.harness.commit.bind(hub.harness);
    let injectedPlainCommitErr = false;
    const commitSpy = vi.spyOn(hub.harness, "commit").mockImplementation((async (fn: Parameters<typeof origCommit>[0], ctxArg?: Parameters<typeof origCommit>[1]) => {
      if (!injectedPlainCommitErr && String(fn).includes("prepareMainBrainNaturalTurnInTx")) {
        injectedPlainCommitErr = true;
        return origCommit(async (tx) => {
          await fn(tx);
          throw new Error("commit failed");
        }, ctxArg);
      }
      return origCommit(fn, ctxArg);
    }) as typeof hub.harness.commit);
    const repliesBefore13 = builtinReplies;
    await sendAndWait(hub, `请 ${hubDesigner.name} 接手目标 G-r6-13-ext`, { topicId: "root" }).catch(() => {});
    await waitFor(async () => !(await hub.getTopicView("root", BG)).live.busy, 6_000);
    commitSpy.mockRestore();
    expect(injectedPlainCommitErr).toBe(true);
    expect(builtinReplies).toBe(repliesBefore13);
    expect((await hub.harness.snapshot(WorkContinuityDoc, BG))?.goals["G-r6-13-ext"]?.owner).toBe(hubCoder.id);

    // (7b) R4-18 Counterexample 1: Concurrent clicks of DIFFERENT options (`"one"` vs `"two"`) on the SAME `ticket_decision` card:
    const raceTkCard = await hub.dispatchTicket({
      commandId: "cmd-r6-18-race", title: "并发不同选项确认工单", goal: "防反写校验", scope: "只读",
      envId: "local", originConversationId: hubRootCid, inlineWaitMs: 0,
    }, BG);
    const raceTid = raceTkCard.id;
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[raceTid];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    const attachTicketDecisionCard = async (
      ticketId: string,
      callId: string,
      question: string,
      options: P.TicketDecisionOption[],
    ) => {
      const built = buildTicketDecisionCard({ title: "确认决策", question, options });
      const { confirmation } = await hub.actionConfirmations.ensurePendingCard({
        conversationId: hubRootCid, topicId: "root", ticketId, callId,
        kind: "ticket_decision",
        fingerprint: ticketDecisionFingerprint({ ticketId, runEpoch: 1, question, options }),
        cardInput: built.input, logicalIds: built.logicalIds,
        payload: { kind: "ticket_decision", ticketId, runEpoch: 1, question, options },
      }, BG);
      await hub.harness.commit(async (tx) => {
        const tk = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
        tk.status = "waiting"; tk.runEpoch = 1;
        tk.waiting = { reason: "user", since: Date.now(), detail: question, options, cardId: confirmation.cardId, requestId: confirmation.id };
        delete tk.finalRelay; delete tk.finalRelayPending; delete tk.deliveryClaim;
      }, BG);
      return { requestId: confirmation.id, cardId: confirmation.cardId! };
    };

    const askedRace = await attachTicketDecisionCard(raceTid, "call-r6-18-race", "选择执行方案？", [
      { id: "one", label: "方案一", value: "one", tone: "primary" },
      { id: "two", label: "方案二", value: "two", tone: "secondary" },
    ]);
    const raceUi0 = (await hub.uiCards.get(askedRace.cardId!))!;
    const actOne = raceUi0.actions.find((a) => a.label === "方案一")!.id;
    const actTwo = raceUi0.actions.find((a) => a.label === "方案二")!.id;

    // Gate `canSubmitPreflight` so BOTH concurrent requests pass preflight `"ready"` before either commits!
    const origPreflight = hub.uiCards.canSubmitPreflight.bind(hub.uiCards);
    let preflightCount = 0;
    let releaseBothPreflights!: () => void;
    const bothPreflightsReady = new Promise<void>((r) => { releaseBothPreflights = r; });
    const preflightSpy = vi.spyOn(hub.uiCards, "canSubmitPreflight").mockImplementation(async (inp, actor) => {
      const res = await origPreflight(inp, actor);
      if (inp.cardId === raceUi0.cardId && ++preflightCount === 2) releaseBothPreflights();
      if (inp.cardId === raceUi0.cardId) await bothPreflightsReady;
      return res;
    });
    const [resOne, resTwo] = await Promise.allSettled([
      hub.submitUiAction({ cardId: raceUi0.cardId, revision: raceUi0.revision, actionId: actOne, values: {}, commandId: "cmd-r6-18-opt-one" }),
      hub.submitUiAction({ cardId: raceUi0.cardId, revision: raceUi0.revision, actionId: actTwo, values: {}, commandId: "cmd-r6-18-opt-two" }),
    ]);
    preflightSpy.mockRestore();

    expect(resOne.status).toBe("fulfilled");
    expect(resTwo.status).toBe("rejected");
    if (resTwo.status === "rejected") {
      expect(resTwo.reason).toMatchObject({ status: 409 });
    }
    const persistedTicketAfterRace = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[raceTid];
    const persistedCfmAfterRace = await hub.actionConfirmations.getById(askedRace.requestId!, BG);
    const persistedUiAfterRace = await hub.uiCards.get(raceUi0.cardId);
    const raceWorkerConv = await hub.harness.conversation(persistedTicketAfterRace!.workerConversationId as ConversationId, BG);
    const raceWorkerDump = await waitFor(async () => {
      const dump = JSON.stringify((await raceWorkerConv.entries({ order: "ascending" }, 32, undefined, BG)).items);
      return dump.includes("one") ? dump : undefined;
    }, 5_000);
    expect(persistedTicketAfterRace?.runEpoch).toBe(2);
    expect(raceWorkerDump).toContain("one");
    expect(raceWorkerDump).not.toContain("[Follow-Up / Resume Instructions]\\ntwo");
    expect(persistedCfmAfterRace).toMatchObject({
      status: "approved",
      executed: true,
      effect: "confirmed",
      selectedChoiceId: "one",
    });
    expect(persistedUiAfterRace?.status).toBe("submitted");
    expect(persistedUiAfterRace?.revision).toBe(raceUi0.revision + 1);

    // (7c) R4-18 Counterexample 2: Two sequential waiting requests in the SAME `runEpoch = 1` -> clicking Stop on FIRST old card MUST throw `409 ticket_authority_changed` without stopping the ticket!
    const twoWaitCard = await hub.dispatchTicket({
      commandId: "cmd-r6-18-two-waits", title: "同代次双等待停止隔离工单", goal: "防旧卡误停新等待", scope: "只读",
      envId: "local", originConversationId: hubRootCid, inlineWaitMs: 0,
    }, BG);
    const twoWaitTid = twoWaitCard.id;
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[twoWaitTid];
      return Boolean(tk && tk.status !== "running" && tk.status !== "queued");
    }, 5_000);
    const wait1 = await attachTicketDecisionCard(twoWaitTid, "call-r6-18-wait-1", "第一次等待：端口冲突怎么处理？", [
      { id: "cont1", label: "换端口", tone: "primary" },
      { id: "stop1", label: "停止任务", tone: "danger", action: "stop" },
    ]);
    const wait2 = await attachTicketDecisionCard(twoWaitTid, "call-r6-18-wait-2", "第二次新等待：数据库迁移是否继续？", [
      { id: "cont2", label: "继续迁移", tone: "primary" },
      { id: "stop2", label: "停止任务", tone: "danger", action: "stop" },
    ]);
    expect(wait1.cardId).not.toBe(wait2.cardId);
    expect(wait1.requestId).not.toBe(wait2.requestId);
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[twoWaitTid]).toMatchObject({
      runEpoch: 1, status: "waiting", waiting: { requestId: wait2.requestId, cardId: wait2.cardId },
    });

    const oldCard1 = (await hub.uiCards.get(wait1.cardId!))!;
    const oldStopBtn1 = oldCard1.actions.find((a) => a.label === "停止任务")!;
    await expect(hub.submitUiAction({
      cardId: oldCard1.cardId, revision: oldCard1.revision, actionId: oldStopBtn1.id, values: {}, commandId: "cmd-r6-18-stale-stop-1",
    })).rejects.toMatchObject({ status: 409, code: "ticket_authority_changed" });

    // Ticket MUST still be `waiting` on `wait2` in `runEpoch = 1` (NEVER stopped!), and `wait2` card MUST still be `"ready"`!
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[twoWaitTid]).toMatchObject({
      runEpoch: 1, status: "waiting", waiting: { requestId: wait2.requestId, cardId: wait2.cardId },
    });
    expect((await hub.uiCards.get(wait2.cardId!))?.status).toBe("ready");
    expect((await hub.actionConfirmations.getById(wait2.requestId!, BG))?.status).toBe("pending");
    expect((await hub.uiCards.get(wait1.cardId!))?.status).toBe("cancelled");
    expect(await hub.actionConfirmations.getById(wait1.requestId!, BG)).toMatchObject({
      status: "denied", executed: false, effect: "failed_pre_dispatch",
    });

    // Clicking Stop on the CURRENT `wait2` card legitimately stops the ticket:
    const curCard2 = (await hub.uiCards.get(wait2.cardId!))!;
    const curStopBtn2 = curCard2.actions.find((a) => a.label === "停止任务")!;
    const stop2Receipt = await hub.submitUiAction({
      cardId: curCard2.cardId, revision: curCard2.revision, actionId: curStopBtn2.id, values: {}, commandId: "cmd-r6-18-valid-stop-2",
    });
    expect(stop2Receipt.status).toBe("cancelled");
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[twoWaitTid]?.status).toBe("stopped");
  });

  it("19. Gate 2-4 R7 (#351 R4-07 lease boundary, R4-09 Gen 2 with own wake + late Gen 1 pub, P2-04 post-write submissionByRequest, R4-16 topic-scoped work & >=3-char modifier substring, R4-17 cross-kind receipt & per-wake backupFrozen isolation)", async () => {
    const { harness, rootConv, coderConv, rootCid, coderCid, designerCid } = await openBareHarness();
    const now = 1_800_000_000_000;

    // --- 1. R4-07 (`confirmProactiveNotificationInTx`): strict `now < sendingLeaseUntil` (`now >= sendingLeaseUntil` fails closed at exact 30,000ms boundary) ---
    const r7LeaseKey = proactiveDeliveryKey("wake-r7-07", "root", 1);
    const r7LeasePubEid = await appendRealPublicationEntry(rootConv, "R7 租约边界告警", "r7-07-pub", now + 5, { deliveryKey: r7LeaseKey });
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-r7-07", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-r7-07", situationKey: "sit:r7-07", sourceApp: "lark:ops", sourceLabel: "飞书",
        title: "租约端点复核", summary: "30000ms 边界", ruleIds: ["r-07"], requestId: "req-r7-07",
        createdAt: now, updatedAt: now,
      });
      await settleProactiveDeliveryInTx(tx, r7LeaseKey, {
        reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published",
        publicationRef: publicationRef(rootCid, r7LeasePubEid), notificationPending: true, notificationId: "notif-r7-07", now: now + 6,
      });
      const rec = (await tx.doc(ProactiveDeliveryDoc)).records[r7LeaseKey]!;
      rec.activeSendToken = "tok-r7-07-a";
      rec.sendingLeaseUntil = now + 30_000;
    }, BG);
    expect(await harness.commit((tx) => confirmProactiveNotificationInTx(tx, r7LeaseKey, now + 30_000, { expectedSendToken: "tok-r7-07-a" }), BG)).toBe(false);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[r7LeaseKey]?.notificationPending).toBe(true);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[r7LeaseKey]?.notifiedAt).toBeUndefined();
    expect(await harness.commit((tx) => confirmProactiveNotificationInTx(tx, r7LeaseKey, now + 29_999, { expectedSendToken: "tok-r7-07-a" }), BG)).toBe(true);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.records[r7LeaseKey]?.notifiedAt).toBe(now + 29_999);

    // --- 2. R4-09: Generation 2 ALREADY has its own valid wake entry (`wakeEntryId > baselineEntryId`, persisted as `prepared`) -> late Gen 1 publication carrying ONLY shared `wakeId` / `obligationId` MUST NEVER settle Gen 2 ---
    const r7g1 = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r7-09-g1", wakeId: "wake-r7-09-ownwake", target: "root",
      requested: true, summary: "第一代唤醒", now: now + 100,
    }, BG);
    const r7g1WakeSub = await rootConv.submit({
      type: "write", requestId: r7g1.deliveryRecord!.requestId,
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", wakeId: "wake-r7-09-ownwake", createdAt: now + 101 } } as never,
    }, BG);
    const r7g1WakeEid = Number(((await r7g1WakeSub.wait(BG)) as { entry?: EntryId }).entry);
    await harness.commit(async (tx) => {
      await recordWorkCommitmentInTx(tx, {
        id: "c-r7-09", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "第二代已有自身 wake 后仍禁止被第一代共享 wakeId 公开回执核销", epistemic: "confirmed", evidenceRefs: ["ev:r7-09"],
        recordedAt: now + 100, status: "owed", deliveryRecordKey: r7g1.deliveryRecord!.key, now: now + 100,
      });
      await settleProactiveDeliveryInTx(tx, r7g1.deliveryRecord!.key, {
        reviewOutcome: "failed", outcomeReason: "timeout", wakeEntryId: r7g1WakeEid, now: now + 105,
      });
    }, BG);

    const r7g2 = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r7-09-g2", wakeId: "wake-r7-09-ownwake", target: "root",
      commitmentId: "c-r7-09", requested: true, summary: "第二代唤醒", now: now + 110,
    }, BG);
    const r7g2Key = r7g2.deliveryRecord!.key;
    expect(r7g2.deliveryRecord?.generation).toBe(2);
    // Submit Generation 2's OWN legitimate wake entry (`> baselineEntryId`) and persist as `prepared`:
    const r7g2WakeSub = await rootConv.submit({
      type: "write", requestId: r7g2.deliveryRecord!.requestId,
      entry: {
        kind: CoordinatorEventEntry.kind,
        data: { eventKind: "assistant_proactive_wake", wakeId: "wake-r7-09-ownwake", requestId: r7g2.deliveryRecord!.requestId, createdAt: now + 112 },
      } as never,
    }, BG);
    const r7g2WakeEid = Number(((await r7g2WakeSub.wait(BG)) as { entry?: EntryId }).entry);
    expect(r7g2WakeEid).toBeGreaterThan(r7g2.deliveryRecord!.baselineEntryId!);
    await harness.commit(async (tx) => {
      const rec = (await tx.doc(ProactiveDeliveryDoc)).records[r7g2Key]!;
      rec.wakeEntryId = r7g2WakeEid;
      rec.reviewOutcome = "prepared";
    }, BG);

    // Late Gen 1 publication lands AFTER Gen 2's own wake entry, carrying ONLY shared `wakeId` & `obligationId`:
    const r7LateG1PubEid = await appendRealPublicationEntry(rootConv, "第一代迟到共享 wakeId 公开条目", "r7-09-late-g1", now + 115, {
      wakeId: "wake-r7-09-ownwake", obligationId: r7g2.deliveryRecord!.obligationId,
    });
    expect(r7LateG1PubEid).toBeGreaterThan(r7g2WakeEid);
    const r7g2LiveSnap = (await harness.snapshot(ProactiveDeliveryDoc, BG))!.records[r7g2Key]!;
    expect((await inspectWakeTurnOutcome(harness, r7g2LiveSnap, {}, BG)).kind).not.toBe("published");

    const r7RejectedHandoff = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r7-09-reject-late", wakeId: "wake-r7-09-ownwake", target: "root",
      commitmentId: "c-r7-09", deliveryStatus: "published", publicationRef: publicationRef(rootCid, r7LateG1PubEid),
      summary: "企图核销迟到共享 wakeId 回执", now: now + 118,
    }, BG);
    expect(r7RejectedHandoff.deliveryRecord?.deliveryStatus).toBe("owed");
    expect(r7RejectedHandoff.deliveryRecord?.publicationRef).toBeUndefined();
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["c-r7-09"]?.status).toBe("owed");

    // Genuine Generation 2 publication carrying `deliveryKey: r7g2Key` settles cleanly:
    const r7RealG2PubEid = await appendRealPublicationEntry(rootConv, "第二代携带唯一 deliveryKey 的真实公开条目", "r7-09-real-g2", now + 120, {
      wakeId: "wake-r7-09-ownwake", deliveryKey: r7g2Key,
    });
    expect((await inspectWakeTurnOutcome(harness, r7g2LiveSnap, {}, BG))).toMatchObject({
      kind: "published", publicationRef: publicationRef(rootCid, r7RealG2PubEid),
    });
    const r7AcceptedHandoff = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "r7-09-accept-real", wakeId: "wake-r7-09-ownwake", target: "root",
      commitmentId: "c-r7-09", deliveryStatus: "published", publicationRef: publicationRef(rootCid, r7RealG2PubEid),
      summary: "第二代真实回执核销", now: now + 122,
    }, BG);
    expect(r7AcceptedHandoff.deliveryRecord?.deliveryStatus).toBe("published");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["c-r7-09"]?.status).toBe("fulfilled");

    // --- 3. P2-04: Two prior `blocked/owed` generations followed by in-tx `tx.appendEntry(ContentPublicationEntry)` + `executeWorkHandoffInTx` MUST NEVER throw `Tx.submissionByRequest() cannot read tables after the first table write` ---
    const p204Wake = "wake-r7-p204-multi-unauth";
    let p204Gen2Key = "";
    await harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: p204Wake, target: "root", conversationId: rootCid, generation: await allocateProactiveGenerationInTx(tx, p204Wake, "root"),
        track: "requested", situationId: p204Wake, situationKey: `backstage:${p204Wake}`, sourceApp: "kulo:backstage", sourceLabel: "Kulo",
        title: "目标复查", summary: "第一次未授权", preExistingOwed: true, ruleIds: [], requestId: `kulo:backstage-ungranted:${p204Wake}:1`,
        reviewOutcome: "blocked", disposition: "deliver", deliveryStatus: "owed", createdAt: now + 200, updatedAt: now + 200,
      });
    }, BG);
    await harness.commit(async (tx) => {
      const g2 = await admitProactiveDeliveryInTx(tx, {
        wakeId: p204Wake, target: "root", conversationId: rootCid, generation: await allocateProactiveGenerationInTx(tx, p204Wake, "root"),
        track: "requested", situationId: p204Wake, situationKey: `backstage:${p204Wake}`, sourceApp: "kulo:backstage", sourceLabel: "Kulo",
        title: "目标复查", summary: "第二次未授权", preExistingOwed: true, ruleIds: [], requestId: `kulo:backstage-ungranted:${p204Wake}:2`,
        reviewOutcome: "blocked", disposition: "deliver", deliveryStatus: "owed", createdAt: now + 205, updatedAt: now + 205,
      });
      p204Gen2Key = g2.key;
    }, BG);
    expect(p204Gen2Key).toBe(`${p204Wake}:root:2`);

    const p204Published = await harness.commit(async (tx) => {
      const priorLatestEid = await tx.latestEntryId(rootCid as never);
      const entry = await tx.appendEntry(ContentPublicationEntry, rootCid as never, {
        data: {
          parts: [{ partId: `superagent:${p204Wake}`, type: "markdown", text: "恢复授权后成功发布的复查结论" }],
          fallbackText: "恢复授权后成功发布的复查结论",
          wakeId: p204Wake,
          deliveryKey: p204Gen2Key,
          createdAt: now + 210,
        } as unknown as ContentPublicationData & JsonObject,
      });
      const txWithPub = new Proxy(tx, {
        get(target, prop) {
          if (prop === "entry") return (id: EntryId) => (Number(id) === Number(entry.id) ? Promise.resolve(entry) : target.entry(id));
          if (prop === "latestEntryId") return (cid: never) => (Number(cid) === rootCid ? Promise.resolve(priorLatestEid) : target.latestEntryId(cid));
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      return executeWorkHandoffInTx(txWithPub, {
        id: `backstage-wake:${p204Wake}`, key: p204Wake, wakeId: p204Wake, deliveryKey: p204Gen2Key,
        disposition: "deliver", topicId: "root", conversationId: rootCid, track: "requested", requested: true,
        title: "目标复查", summary: "恢复授权后成功发布的复查结论",
        publicationRef: publicationRef(rootCid, Number(entry.id)), now: now + 210,
      });
    }, BG);
    expect(p204Published.deliveryRecord?.deliveryStatus).toBe("published");
    expect(p204Published.deliveryRecord?.key).toBe(p204Gen2Key);

    // --- 4. R4-16: (a) `"请 Designer 接手这个话题里的海报设计工作"` MUST NEVER escalate to `topic:t-coder`; (b) `"尽快安排网关调试"` MUST NEVER match `"请 Designer 尽快安排接手设计工作"` ---
    const r16H = await openBareHarness();
    await r16H.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-r7-16-gw"] = {
        id: "T-r7-16-gw", commandId: "cmd-r7-16-gw", title: "尽快安排网关调试", goal: "排查网关连接抖动", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 971, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: r16H.coderCid, createdAt: now + 300, updatedAt: now + 300,
      };
    }, BG);
    const r16Caller = resolveScheduleCallerFromState((await r16H.harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: r16H.coderCid, topicId: "t-coder", isAutomaticTurn: false,
    });
    for (const [idx, badText] of [
      "请 Designer 接手这个话题里的海报设计工作",
      "请 Designer 接手当前对话中的海报设计",
      "请 Designer 尽快安排接手设计工作",
    ].entries()) {
      const eid = await appendRealUserEntry(r16H.coderConv, badText, `r7-16-bad-${idx}`, now + 310 + idx);
      const entries = (await r16H.coderConv.entries({ minEntryId: eid as EntryId, maxEntryId: eid as EntryId }, 1, undefined, BG)).items;
      await expect(
        r16H.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, entries, now + 320 + idx), BG),
      ).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
      await expect(transferWorkAuthority(r16H.harness, {
        caller: r16Caller, targetKey: "ticket:T-r7-16-gw", kind: "ticket", topicId: "t-coder",
        mode: "owner", targetAgentId: "designer", grantedByEntryId: eid, now: now + 330 + idx,
      }, BG)).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
      await expect(transferWorkAuthority(r16H.harness, {
        caller: r16Caller, targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder",
        mode: "owner", targetAgentId: "designer", grantedByEntryId: eid, now: now + 340 + idx,
      }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    }
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["topic:t-coder"]).toBeUndefined();
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["ticket:T-r7-16-gw"]).toBeUndefined();
    await r16H.harness.commit(async (tx) => {
      await assertTicketOperationInTx(tx, "T-r7-16-gw", r16H.coderCid);
      await expect(assertTicketOperationInTx(tx, "T-r7-16-gw", r16H.designerCid)).rejects.toMatchObject({ status: 403 });
    }, BG);

    // Positive controls: stripped business core `"网关调试"` matches `"请 Designer 尽快安排接手网关调试工作"`, and genuine whole-topic `"请 Designer 接手整个话题"` grants `topic:t-coder`:
    const okCoreEid = await appendRealUserEntry(r16H.coderConv, "请 Designer 尽快安排接手网关调试工作", "r7-16-ok-core", now + 350);
    const okCoreEntries = (await r16H.coderConv.entries({ minEntryId: okCoreEid as EntryId, maxEntryId: okCoreEid as EntryId }, 1, undefined, BG)).items;
    const okCoreGrant = await r16H.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, okCoreEntries, now + 351), BG);
    expect(okCoreGrant).toMatchObject({ targetKey: "ticket:T-r7-16-gw", kind: "ticket", ownerId: "designer" });
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["topic:t-coder"]).toBeUndefined();

    const okWholeTopicEid = await appendRealUserEntry(r16H.coderConv, "请 Designer 接手整个话题", "r7-16-ok-whole-topic", now + 355);
    const okWholeTopicEntries = (await r16H.coderConv.entries({ minEntryId: okWholeTopicEid as EntryId, maxEntryId: okWholeTopicEid as EntryId }, 1, undefined, BG)).items;
    const okWholeTopicGrant = await r16H.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, okWholeTopicEntries, now + 356), BG);
    expect(okWholeTopicGrant).toMatchObject({ targetKey: "topic:t-coder", kind: "topic", ownerId: "designer" });

    // --- 5. R4-17: Same raw ID `T-r6-17` across `ticket:T-r6-17` and historical sub-Goal `goal:T-r6-17` -> transferring `ticket:T-r6-17` NEVER validates or revives `goal:T-r6-17` ---
    await harness.commit(async (tx) => {
      const [hd, st, asst, cont] = await Promise.all([
        tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
      ]);
      st.tickets["T-r6-17"] = {
        id: "T-r6-17", commandId: "cmd-r6-17", title: "同名工单", goal: "同名工单校验", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 972, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: coderCid, createdAt: now + 400, updatedAt: now + 400,
      };
      await createGoalInTx(tx, {
        id: "T-r6-17", topicId: "t-coder", conversationId: coderCid, owner: "kulo",
        userWords: "同 ID 历史子 Goal", assistantDistillation: "同 ID 历史子 Goal",
        stopCondition: "完成", deliveryTarget: "t-coder", now: now + 400,
      });
      hd.grants["topic:t-coder"] = {
        targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder", ownerId: "designer", supervisors: [],
        generation: 2, revision: 20, ownerTransferred: true, ownerSource: "self", updatedAt: now + 401,
        authEpoch: computeWorkTargetAuthEpoch(st, asst, { targetKey: "topic:t-coder", topicId: "t-coder", ownerId: "designer", supervisors: [], generation: 2 }),
      };
      const goal = cont.goals["T-r6-17"]!;
      const gEpoch = computeWorkTargetAuthEpoch(st, asst, {
        targetKey: "goal:T-r6-17", topicId: "t-coder", ownerId: "kulo", supervisors: [], generation: goal.generation,
      });
      goal.authEpoch = gEpoch;
      hd.grants["goal:T-r6-17"] = {
        targetKey: "goal:T-r6-17", kind: "goal", topicId: "t-coder", ownerId: "kulo", supervisors: [],
        generation: goal.generation, revision: 19, ownerTransferred: true, authEpoch: gEpoch, updatedAt: now + 400,
      };
      expect(isGoalWorkAuthorityLiveInDocs(hd, st, asst, goal)).toBe(false);
    }, BG);

    const liveRoot17 = resolveScheduleCallerFromState((await harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: rootCid, topicId: "root", isAutomaticTurn: false,
    });
    const xferTicketOnlyEid = await appendRealUserEntry(rootConv, "请 Kulo 接手工单 ticket:T-r6-17", "r7-17-ticket-only", now + 405);
    await transferWorkAuthority(harness, {
      caller: liveRoot17, targetKey: "ticket:T-r6-17", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: xferTicketOnlyEid, now: now + 406,
    }, BG);

    const [hd17, st17, asst17, cont17] = await Promise.all([
      harness.snapshot(WorkHandoffDoc, BG), harness.snapshot(KuloStateDoc, BG),
      harness.snapshot(AssistantDoc, BG), harness.snapshot(WorkContinuityDoc, BG),
    ]);
    expect(hasDirectOwnerTransferReceipt(hd17!, hd17!.grants["ticket:T-r6-17"]!)).toBe(true);
    expect(isWorkGrantLiveInDocs(hd17!, st17!, asst17, hd17!.grants["ticket:T-r6-17"])).toBe(true);
    expect(hasDirectOwnerTransferReceipt(hd17!, hd17!.grants["goal:T-r6-17"]!)).toBe(false);
    expect(isWorkGrantLiveInDocs(hd17!, st17!, asst17, hd17!.grants["goal:T-r6-17"])).toBe(false);
    expect(isGoalWorkAuthorityLiveInDocs(hd17!, st17!, asst17, cont17!.goals["T-r6-17"])).toBe(false);
    await expect(executeWorkHandoff(harness, {
      disposition: "wake_owner", key: "r7-17-goal-wake-blocked", ownerId: "kulo",
      targetKey: "goal:T-r6-17", targetKind: "goal", priority: true, summary: "工单回执绝不可恢复同 ID Goal 唤醒权限", now: now + 408,
    }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    expect((await harness.snapshot(WorkHandoffDoc, BG))?.pendingWakes?.["r7-17-goal-wake-blocked:1"]).toBeUndefined();

    // --- 6. R4-17 / P3-04: Per-wake `backupFrozen` isolation in `isOwnerWakeBackupFrozenInDocs` when sole Goal is reconfirmed alongside a frozen non-Goal `topic:root` wake ---
    const isoH = await openBareHarness();
    await isoH.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "G-r7-sole", topicId: "root", conversationId: isoH.rootCid, owner: "kulo",
        userWords: "唯一 Goal 恢复隔离验证", assistantDistillation: "唯一 Goal 恢复隔离验证",
        stopCondition: "完成", deliveryTarget: "root", now: now + 500,
      });
    }, BG);
    await executeWorkHandoff(isoH.harness, {
      disposition: "wake_owner", key: "r7-wake-goal", ownerId: "kulo",
      targetKey: "goal:G-r7-sole", targetKind: "goal", priority: true, summary: "Goal 唤醒", now: now + 501,
    }, BG);
    await executeWorkHandoff(isoH.harness, {
      disposition: "wake_owner", key: "r7-wake-topic", ownerId: "kulo",
      targetKey: "topic:root", targetKind: "topic", priority: true, summary: "冻结前普通话题唤醒", now: now + 502,
    }, BG);
    await isoH.harness.commit(async (tx) => {
      await freezeOnBackupRestoreInTx(tx, { markGlobalFrozen: true, now: now + 505 });
      const hd = await tx.doc(WorkHandoffDoc);
      if (hd.pendingWakes?.["r7-wake-topic:1"]) hd.pendingWakes["r7-wake-topic:1"].backupFrozen = true;
    }, BG);
    const r7ReconfirmEid = await appendRealUserEntry(isoH.rootConv, "确认恢复并继续执行目标 G-r7-sole", "r7-sole-reconfirm", now + 510);
    await isoH.harness.commit((tx) => reconfirmRestoredGoalInTx(tx, {
      goalId: "G-r7-sole", confirmedByEntryId: r7ReconfirmEid, now: now + 511,
    }), BG);
    // Keep pre-freeze non-Goal `r7-wake-topic:1` in `pendingWakes` marked `backupFrozen: true` to verify per-wake isolation:
    await isoH.harness.commit(async (tx) => {
      const hd = await tx.doc(WorkHandoffDoc);
      hd.pendingWakes ??= {};
      hd.pendingWakes["r7-wake-topic:1"] = {
        idempotencyKey: "r7-wake-topic:1", receiptId: "rcpt-r7-topic", key: "r7-wake-topic", generation: 1,
        mode: "kulo_backstage", ownerId: "kulo", fromAgentId: "kulo", summary: "冻结前普通话题唤醒",
        priority: true, targetKey: "topic:root", targetKind: "topic", backupFrozen: true,
        status: "pending", createdAt: now + 502,
      };
    }, BG);
    const [isoCont, isoSt, isoHd] = await Promise.all([
      isoH.harness.snapshot(WorkContinuityDoc, BG), isoH.harness.snapshot(KuloStateDoc, BG), isoH.harness.snapshot(WorkHandoffDoc, BG),
    ]);
    expect(isOwnerWakeBackupFrozenInDocs(isoCont, isoSt, isoHd, {
      idempotencyKey: "r7-wake-goal:1", wakeKey: "r7-wake-goal", targetKey: "goal:G-r7-sole", targetKind: "goal",
    })).toBe(false);
    expect(isOwnerWakeBackupFrozenInDocs(isoCont, isoSt, isoHd, {
      idempotencyKey: "r7-wake-topic:1", wakeKey: "r7-wake-topic", targetKey: "topic:root", targetKind: "topic",
    })).toBe(true);

    const dispatchedKeys: string[] = [];
    const isoRec = await reconcilePendingOwnerWakes(isoH.harness, {
      onKuloBackstageWake: (ev) => { dispatchedKeys.push(ev.key); },
      now: () => now + 515,
    }, BG);
    expect(isoRec.dispatched).toEqual(["r7-wake-goal:1"]);
    expect(isoRec.remaining).toEqual(["r7-wake-topic:1"]);

    // New post-restore ordinary non-Goal wake (without `backupFrozen`) MUST succeed and dispatch cleanly!
    const postNewTopicWake = await executeWorkHandoff(isoH.harness, {
      disposition: "wake_owner", key: "r7-wake-topic-new", ownerId: "kulo",
      targetKey: "topic:root", targetKind: "topic", priority: true, summary: "重确认后新普通唤醒",
      now: now + 520, onKuloBackstageWake: (ev) => { dispatchedKeys.push(ev.key); },
    }, BG);
    expect(postNewTopicWake.woke).toBe(true);
    expect(dispatchedKeys).toEqual(["r7-wake-goal", "r7-wake-topic-new"]);
    void designerCid;
  });

  it("20. Gate 2-4 R8 (#367 Astra R7 counterexamples: R4-09 cross-wake supersededByKey predecessor chain, P2-03 #4 attach_next Spark supp revoke & forgetEvents, R4-16 3 utterances & status-word collision, R4-17 rev 17 vs rev 19 & >256 ticket transfers eviction)", async () => {
    const { harness, rootConv, coderConv, rootCid, coderCid, designerCid } = await openBareHarness();
    const now = 1_850_000_000_000;

    // --- 1. R4-09: Cross-wake `w1 -> supersededByKey w2` (BOTH local `generation = 1`!) + late publication carrying ONLY shared `obligationId` ---
    let w1RecKey = "", w2RecKey = "", sharedObl = "";
    await harness.commit(async (tx) => {
      const g1 = await allocateProactiveGenerationInTx(tx, "w1-r8-09", "root");
      expect(g1).toBe(1);
      const w1 = await admitProactiveDeliveryInTx(tx, {
        wakeId: "w1-r8-09", target: "root", conversationId: rootCid, generation: g1, track: "requested",
        situationId: "sit-r8-09", situationKey: "sit:r8-09", sourceApp: "lark", sourceLabel: "飞书",
        title: "跨 wake 重试", summary: "w1 处理 ev1", ruleIds: ["rule-r8-09"], sourceEventIds: ["ev1-r8-09"],
        requestId: "req-w1-r8-09", createdAt: now, updatedAt: now,
      });
      w1RecKey = w1.key;
      sharedObl = w1.obligationId!;
      await recordWorkCommitmentInTx(tx, {
        id: "c1-r8-09", topicId: "root", conversationId: rootCid, actor: "kulo",
        summary: "跨 wake 前序失败后禁止仅凭共享 obligationId 错误兑现承诺", epistemic: "confirmed",
        evidenceRefs: ["ev1-r8-09"], recordedAt: now, status: "owed", deliveryRecordKey: w1.key, now,
      });
      await settleProactiveDeliveryInTx(tx, w1.key, { reviewOutcome: "failed", outcomeReason: "timeout", now: now + 5 });
    }, BG);

    await harness.commit(async (tx) => {
      const g2 = await allocateProactiveGenerationInTx(tx, "w2-r8-09", "root");
      expect(g2).toBe(1);
      const w2 = await admitProactiveDeliveryInTx(tx, {
        wakeId: "w2-r8-09", target: "root", conversationId: rootCid, generation: g2, track: "requested",
        situationId: "sit-r8-09", situationKey: "sit:r8-09", sourceApp: "lark", sourceLabel: "飞书",
        title: "跨 wake 重试", summary: "w2 重试 ev1", ruleIds: ["rule-r8-09"], sourceEventIds: ["ev1-r8-09"],
        requestId: "req-w2-r8-09", createdAt: now + 10, updatedAt: now + 10,
      });
      w2RecKey = w2.key;
    }, BG);

    const snap09 = (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(snap09.records[w1RecKey]?.generation).toBe(1);
    expect(snap09.records[w2RecKey]?.generation).toBe(1);
    expect(snap09.records[w1RecKey]?.supersededByKey).toBe(w2RecKey);

    // Late publication entry carrying ONLY shared `obligationId` (and another carrying `w1`'s `wakeId`):
    const lateSharedOblPubEid = await appendRealPublicationEntry(rootConv, "w1 迟到仅携带共享 obligationId 的公开条目", "r8-09-late-obl", now + 15, {
      obligationId: sharedObl,
    });
    const lateW1WakePubEid = await appendRealPublicationEntry(rootConv, "w1 迟到携带旧 wakeId 的公开条目", "r8-09-late-w1", now + 16, {
      wakeId: "w1-r8-09", obligationId: sharedObl,
    });

    for (const badEid of [lateSharedOblPubEid, lateW1WakePubEid]) {
      const rejected = await executeWorkHandoff(harness, {
        disposition: "deliver", key: "w2-r8-09", wakeId: "w2-r8-09", target: "root", deliveryKey: w2RecKey,
        commitmentId: "c1-r8-09", obligationId: sharedObl, deliveryStatus: "published",
        publicationRef: publicationRef(rootCid, badEid), summary: "迟到共享 obligationId 回执", now: now + 20,
      }, BG);
      expect(rejected.deliveryRecord?.deliveryStatus).toBe("owed");
      expect(rejected.deliveryRecord?.publicationRef).toBeUndefined();
      expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["c1-r8-09"]?.status).toBe("owed");
    }

    // Genuine `w2` publication carrying `deliveryKey: w2RecKey` settles `w2` as `published` and `c1` as `fulfilled`:
    const realW2PubEid = await appendRealPublicationEntry(rootConv, "w2 携带专属 deliveryKey 的正式公开条目", "r8-09-real-w2", now + 25, {
      deliveryKey: w2RecKey, obligationId: sharedObl,
    });
    const accepted = await executeWorkHandoff(harness, {
      disposition: "deliver", key: "w2-r8-09", wakeId: "w2-r8-09", target: "root", deliveryKey: w2RecKey,
      commitmentId: "c1-r8-09", obligationId: sharedObl, deliveryStatus: "published",
      publicationRef: publicationRef(rootCid, realW2PubEid), summary: "w2 真实回执核销", now: now + 26,
    }, BG);
    expect(accepted.deliveryRecord?.deliveryStatus).toBe("published");
    expect((await harness.snapshot(WorkContinuityDoc, BG))?.commitments["c1-r8-09"]?.status).toBe("fulfilled");

    // --- 2. P2-03 (#4): `attach_next` supplementary Spark `sourceEpochs` revocation (disable / disable+re-enable) & `forgetEvents` cleanup ---
    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.enabled = true;
      asst.lark = { enabled: true, selectedProfiles: ["ops"] } as never;
      asst.spark = { enabled: true } as never;
      asst.providerEpochs = { lark: 1, "lark:ops": 1, spark: 1 };
    }, BG);
    const [stP203, asstP203Init] = await Promise.all([harness.snapshot(KuloStateDoc, BG), harness.snapshot(AssistantDoc, BG)]);
    const larkEpoch = computeProactiveAuthEpoch(asstP203Init, stP203, "root", "lark:ops");
    const sparkEpoch = computeProactiveAuthEpoch(asstP203Init, stP203, "root", "spark");

    await enqueuePrivateAttachNext(harness, {
      id: "att-r8-supp-1", conversationId: rootCid, topicId: "root", projectScope: null,
      summary: "结合飞书与 Spark 邮件补证的待顺带提醒", sourceApp: "lark:ops", authEpoch: larkEpoch,
      sourceEventIds: ["ev-lark-primary", "digest:ev-spark-supp-1"],
      supplementaryEventIds: ["ev-spark-supp-2"],
      sourceEpochs: { "supp_auth:spark": sparkEpoch, "supp_obs:spark": "e1" },
      createdAt: now + 40,
    }, BG);

    const selActive = selectPendingAttachNext(
      await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, stP203, undefined,
      { assistantDoc: asstP203Init, projectId: null },
    );
    expect(selActive.ids).toEqual(["att-r8-supp-1"]);

    // Disabling Spark MUST immediately block selecting the `attach_next` item even though primary Lark is still active:
    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.spark = { enabled: false } as never;
      asst.providerEpochs = { ...asst.providerEpochs, spark: 2 };
    }, BG);
    const asstSparkOff = await harness.snapshot(AssistantDoc, BG);
    expect(selectPendingAttachNext(
      await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, stP203, undefined,
      { assistantDoc: asstSparkOff, projectId: null },
    ).ids).toEqual([]);

    // Re-enabling Spark at bumped providerEpoch (`3 !== 1`) MUST ALSO keep the pre-revocation supplementary item blocked & purge on consume:
    await harness.commit(async (tx) => {
      const asst = await tx.doc(AssistantDoc);
      asst.spark = { enabled: true } as never;
      asst.providerEpochs = { ...asst.providerEpochs, spark: 3 };
    }, BG);
    const asstSparkReenabled = await harness.snapshot(AssistantDoc, BG);
    expect(selectPendingAttachNext(
      await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, stP203, undefined,
      { assistantDoc: asstSparkReenabled, projectId: null },
    ).ids).toEqual([]);
    expect(await consumePrivateAttachNext(harness, rootCid, selActive.tokens, BG)).toBe(0);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext[String(rootCid)]).toBeUndefined();

    // Enqueue fresh item at current Spark epoch (`3`) and verify forgetting ONLY supplementary event (`ev-spark-supp-1` or `ev-spark-supp-2`) purges it while `ev-lark-primary` still exists:
    const sparkEpoch3 = computeProactiveAuthEpoch(asstSparkReenabled, stP203, "root", "spark");
    await enqueuePrivateAttachNext(harness, {
      id: "att-r8-supp-forget-a", conversationId: rootCid, topicId: "root", projectScope: null,
      summary: "待遗忘补证 A", sourceApp: "lark:ops", authEpoch: larkEpoch,
      sourceEventIds: ["ev-lark-primary", "digest:ev-spark-supp-1"],
      sourceEpochs: { "supp_auth:spark": sparkEpoch3, "supp_obs:spark": "e3" }, createdAt: now + 45,
    }, BG);
    await enqueuePrivateAttachNext(harness, {
      id: "att-r8-supp-forget-b", conversationId: rootCid, topicId: "root", projectScope: null,
      summary: "待遗忘补证 B", sourceApp: "lark:ops", authEpoch: larkEpoch,
      sourceEventIds: ["ev-lark-primary"], supplementaryEventIds: ["ev-spark-supp-2"],
      sourceEpochs: { "supp_auth:spark": sparkEpoch3, "supp_obs:spark": "e3" }, createdAt: now + 46,
    }, BG);
    expect(selectPendingAttachNext(
      await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, stP203, undefined,
      { assistantDoc: asstSparkReenabled, projectId: null },
    ).ids).toEqual(["att-r8-supp-forget-a", "att-r8-supp-forget-b"]);

    await harness.commit((tx) => cancelProactiveDeliveriesForDeletedEventsInTx(tx, { eventIds: ["ev-spark-supp-1"], now: now + 47 }), BG);
    expect(selectPendingAttachNext(
      await harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn, stP203, undefined,
      { assistantDoc: asstSparkReenabled, projectId: null },
    ).ids).toEqual(["att-r8-supp-forget-b"]);

    await harness.commit((tx) => cancelProactiveDeliveriesForDeletedEventsInTx(tx, { eventIds: ["ev-spark-supp-2"], now: now + 48 }), BG);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext[String(rootCid)]).toBeUndefined();

    // --- 3. R4-16: All 3 Astra R7 utterances (scoped `topic:t-coder 里的...`, comma-prefixed `这个话题，海报设计由@Kulo接手`, and status-word `这个待处理工作` vs `网关待处理故障排查`) ---
    const r16H = await openBareHarness();
    await r16H.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-r8-16-gw"] = {
        id: "T-r8-16-gw", commandId: "cmd-r8-16-gw", title: "网关待处理故障排查", goal: "排查网关连接抖动", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 991, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: r16H.coderCid, createdAt: now + 100, updatedAt: now + 100,
      };
    }, BG);
    const r16CoderCaller = resolveScheduleCallerFromState((await r16H.harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: r16H.coderCid, topicId: "t-coder", isAutomaticTurn: false,
    });
    const literalEid = await appendRealUserEntry(r16H.coderConv, "这个话题，海报设计由@Kulo接手", "r8-16-literal", now + 109);
    const literalEntries = (await r16H.coderConv.entries({ minEntryId: literalEid as EntryId, maxEntryId: literalEid as EntryId }, 1, undefined, BG)).items;
    await expect(r16H.harness.commit(tx => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, literalEntries), BG))
      .resolves.toBeUndefined();
    for (const [kind, targetKey] of [["ticket", "ticket:T-r8-16-gw"], ["topic", "topic:t-coder"]] as const) {
      await expect(transferWorkAuthority(r16H.harness, {
        caller: r16CoderCaller, targetKey, kind, topicId: "t-coder", mode: "owner", targetAgentId: "kulo", grantedByEntryId: literalEid,
      }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    }
    for (const [idx, [utterance, targetAgent]] of ([
      ["请 Designer 接手 topic:t-coder 里的海报设计工作", "designer"],
      ["这个话题，海报设计由 Kulo 接手", "kulo"],
      ["请 Designer 接手这个待处理工作", "designer"],
    ] as const).entries()) {
      const eid = await appendRealUserEntry(r16H.coderConv, utterance, `r8-16-bad-${idx}`, now + 110 + idx);
      const entries = (await r16H.coderConv.entries({ minEntryId: eid as EntryId, maxEntryId: eid as EntryId }, 1, undefined, BG)).items;
      await expect(
        r16H.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, entries, now + 120 + idx), BG),
      ).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
      await expect(transferWorkAuthority(r16H.harness, {
        caller: r16CoderCaller, targetKey: "ticket:T-r8-16-gw", kind: "ticket", topicId: "t-coder",
        mode: "owner", targetAgentId: targetAgent, grantedByEntryId: eid, now: now + 130 + idx,
      }, BG)).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
      await expect(transferWorkAuthority(r16H.harness, {
        caller: r16CoderCaller, targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder",
        mode: "owner", targetAgentId: targetAgent, grantedByEntryId: eid, now: now + 140 + idx,
      }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    }
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["topic:t-coder"]).toBeUndefined();
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["ticket:T-r8-16-gw"]).toBeUndefined();

    // Positive scoped-work resolution: when `"海报设计"` DOES exist alongside `"网关待处理故障排查"`, `"请 Designer 接手 topic:t-coder 里的海报设计工作"` transfers ONLY `ticket:T-r8-16-poster` (never `topic:t-coder`), and `"请 Designer 接手这个网关故障工作"` transfers `ticket:T-r8-16-gw`:
    await r16H.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-r8-16-poster"] = {
        id: "T-r8-16-poster", commandId: "cmd-r8-16-poster", title: "海报设计", goal: "设计发布会主视觉海报", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 992, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: r16H.coderCid, createdAt: now + 150, updatedAt: now + 150,
      };
    }, BG);
    const okPosterEid = await appendRealUserEntry(r16H.coderConv, "请 Designer 接手 topic:t-coder 里的海报设计工作", "r8-16-ok-poster", now + 151);
    const okPosterEntries = (await r16H.coderConv.entries({ minEntryId: okPosterEid as EntryId, maxEntryId: okPosterEid as EntryId }, 1, undefined, BG)).items;
    const posterGrant = await r16H.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, okPosterEntries, now + 152), BG);
    expect(posterGrant).toMatchObject({ targetKey: "ticket:T-r8-16-poster", kind: "ticket", ownerId: "designer" });
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["topic:t-coder"]).toBeUndefined();

    const okGwEid = await appendRealUserEntry(r16H.coderConv, "请 Designer 接手这个网关故障工作", "r8-16-ok-gw", now + 153);
    const okGwEntries = (await r16H.coderConv.entries({ minEntryId: okGwEid as EntryId, maxEntryId: okGwEid as EntryId }, 1, undefined, BG)).items;
    const gwGrant = await r16H.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, okGwEntries, now + 154), BG);
    expect(gwGrant).toMatchObject({ targetKey: "ticket:T-r8-16-gw", kind: "ticket", ownerId: "designer" });

    // --- 4. R4-17 (a): Legacy Goal at revision 19 (no `ownerSource`, no `ownerGrantRevision`) MUST NEVER pass authority via an old revision-17 receipt with different `supervisors` / `authEpoch` ---
    const r17H = await openBareHarness();
    await r17H.harness.commit(async (tx) => {
      const [hd, st, asst, cont] = await Promise.all([
        tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
      ]);
      await createGoalInTx(tx, {
        id: "G-r8-17-mismatch", topicId: "t-coder", conversationId: r17H.coderCid, owner: "kulo", supervisors: ["coder"],
        userWords: "旧回执修订号不符拦截", assistantDistillation: "旧回执修订号不符拦截",
        acceptanceCriteria: [{ id: "c-17", description: "完成", required: true }],
        stopCondition: "完成", deliveryTarget: "t-coder", now: now + 200,
      });
      const g = cont.goals["G-r8-17-mismatch"]!;
      const epochRev17 = computeWorkTargetAuthEpoch(st, asst, {
        targetKey: "goal:G-r8-17-mismatch", topicId: "t-coder", ownerId: "kulo", supervisors: [], generation: g.generation,
      });
      const epochRev19 = computeWorkTargetAuthEpoch(st, asst, {
        targetKey: "goal:G-r8-17-mismatch", topicId: "t-coder", ownerId: "kulo", supervisors: ["coder"], generation: g.generation,
      });
      expect(epochRev17).not.toBe(epochRev19);
      g.authEpoch = epochRev19;
      hd.grants["goal:G-r8-17-mismatch"] = {
        targetKey: "goal:G-r8-17-mismatch", kind: "goal", topicId: "t-coder", ownerId: "kulo", supervisors: ["coder"],
        generation: g.generation, revision: 19, ownerSource: "self", ownerGrantRevision: 19, ownerTransferred: true, authEpoch: epochRev19, updatedAt: now + 200,
      };
      await createGoalWavePlanInTx(tx, {
        goalId: "G-r8-17-mismatch", authorizedSources: ["docs:spec"], now: now + 200,
        waves: [{ id: "w1", title: "波次1", waveSteps: [{ id: "s1", title: "步骤1", primarySource: "docs:spec", requiredCriteriaIds: ["c-17"] }] }],
      });
      // Now simulate legacy Goal record (no `ownerSource`, no `ownerGrantRevision`) at revision 19 under topic transferred to `designer`, with ONLY a stale revision-17 receipt:
      delete hd.grants["goal:G-r8-17-mismatch"]!.ownerSource;
      delete hd.grants["goal:G-r8-17-mismatch"]!.ownerGrantRevision;
      hd.grants["topic:t-coder"] = {
        targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder", ownerId: "designer", supervisors: [],
        generation: 2, revision: 18, ownerTransferred: true, ownerSource: "self", updatedAt: now + 201,
        authEpoch: computeWorkTargetAuthEpoch(st, asst, { targetKey: "topic:t-coder", topicId: "t-coder", ownerId: "designer", supervisors: [], generation: 2 }),
      };
      hd.transferReceipts = {
        "17": {
          entryId: 17, targetKind: "goal", normalizedTargetKey: "goal:G-r8-17-mismatch", mode: "owner", targetAgentId: "kulo", at: now + 199,
          grant: {
            targetKey: "goal:G-r8-17-mismatch", kind: "goal", topicId: "t-coder", ownerId: "kulo", supervisors: [],
            generation: g.generation, revision: 17, ownerTransferred: true, authEpoch: epochRev17, updatedAt: now + 199,
          },
        },
      };
      expect(hasDirectOwnerTransferReceipt(hd, hd.grants["goal:G-r8-17-mismatch"]!)).toBe(false);
      expect(isWorkGrantLiveInDocs(hd, st, asst, hd.grants["goal:G-r8-17-mismatch"])).toBe(false);
      expect(isGoalWorkAuthorityLiveInDocs(hd, st, asst, g)).toBe(false);
    }, BG);
    await expect(
      r17H.harness.commit((tx) => reserveGoalWaveStepInTx(tx, { goalId: "G-r8-17-mismatch", waveId: "w1", stepId: "s1", now: now + 205 }), BG),
    ).rejects.toMatchObject({ status: 403 });

    // --- 5. R4-17 (b): Valid legacy Goal (`goal:SHARED-256`, no `ownerSource`) survives >256 ticket transfers (including same-ID `ticket:SHARED-256`) and remains reservable ---
    await r17H.harness.commit(async (tx) => {
      const [hd, st, asst, cont] = await Promise.all([
        tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
      ]);
      await createGoalInTx(tx, {
        id: "SHARED-256", topicId: "t-coder", conversationId: r17H.coderCid, owner: "kulo",
        userWords: "防 256 回执裁剪逐出有效历史 Goal", assistantDistillation: "防 256 回执裁剪逐出有效历史 Goal",
        acceptanceCriteria: [{ id: "c-pin", description: "完成", required: true }],
        stopCondition: "完成", deliveryTarget: "t-coder", now: now + 210,
      });
      const g = cont.goals["SHARED-256"]!;
      const validEpoch = computeWorkTargetAuthEpoch(st, asst, {
        targetKey: "goal:SHARED-256", topicId: "t-coder", ownerId: "kulo", supervisors: [], generation: g.generation,
      });
      g.authEpoch = validEpoch;
      hd.grants["goal:SHARED-256"] = {
        targetKey: "goal:SHARED-256", kind: "goal", topicId: "t-coder", ownerId: "kulo", supervisors: [],
        generation: g.generation, revision: 17, ownerTransferred: true, authEpoch: validEpoch, updatedAt: now + 210,
      };
      hd.transferReceipts!["1700"] = {
        entryId: 1700, targetKind: "goal", normalizedTargetKey: "goal:SHARED-256", mode: "owner", targetAgentId: "kulo", at: now + 210,
        grant: {
          targetKey: "goal:SHARED-256", kind: "goal", topicId: "t-coder", ownerId: "kulo", supervisors: [],
          generation: g.generation, revision: 17, ownerTransferred: true, authEpoch: validEpoch, updatedAt: now + 210,
        },
      };
      await createGoalWavePlanInTx(tx, {
        goalId: "SHARED-256", authorizedSources: ["docs:spec"], now: now + 210,
        waves: [
          { id: "w1", title: "波次1", waveSteps: [{ id: "s1", title: "裁剪前预留", primarySource: "docs:spec", requiredCriteriaIds: ["c-pin"] }, { id: "s2", title: "裁剪后预留", primarySource: "docs:spec", requiredCriteriaIds: ["c-pin"] }] },
        ],
      });
      st.tickets["SHARED-256"] = {
        id: "SHARED-256", commandId: "cmd-shared-256", title: "同 ID 工单", goal: "测试", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 993, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: r17H.coderCid, createdAt: now + 211, updatedAt: now + 211,
      };
      for (let i = 0; i < 260; i++) {
        const tid = `T-evict-${i}`;
        st.tickets[tid] = {
          id: tid, commandId: `cmd-evict-${i}`, title: `批量工单${i}`, goal: "裁剪测试", scope: "read", role: "coder",
          status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 1100 + i, runEpoch: 1,
          originTopicId: "t-coder", originConversationId: r17H.coderCid, createdAt: now + 220 + i, updatedAt: now + 220 + i,
        };
      }
    }, BG);

    // Pre-eviction reservation succeeds:
    await r17H.harness.commit((tx) => reserveGoalWaveStepInTx(tx, { goalId: "SHARED-256", waveId: "w1", stepId: "s1", now: now + 215 }), BG);

    const r17RootCaller = resolveScheduleCallerFromState((await r17H.harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: r17H.rootCid, topicId: "root", isAutomaticTurn: false,
    });
    const sameIdTkEid = await appendRealUserEntry(r17H.rootConv, "请 Kulo 接手工单 ticket:SHARED-256", "r8-17-sameid-tk", now + 500);
    await transferWorkAuthority(r17H.harness, {
      caller: r17RootCaller, targetKey: "ticket:SHARED-256", kind: "ticket", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: sameIdTkEid, now: now + 500,
    }, BG);
    const bulkEids: number[] = [];
    for (let i = 0; i < 260; i++) {
      bulkEids.push(await appendRealUserEntry(r17H.rootConv, `请 Kulo 接手工单 ticket:T-evict-${i}`, `r8-17-bulk-${i}`, now + 510 + i));
    }
    await r17H.harness.commit(async (tx) => {
      for (let i = 0; i < 260; i++) {
        await transferWorkAuthorityInTx(tx, {
          caller: r17RootCaller, targetKey: `ticket:T-evict-${i}`, kind: "ticket", topicId: "t-coder",
          mode: "owner", targetAgentId: "kulo", grantedByEntryId: bulkEids[i]!, now: now + 510 + i,
        });
      }
    }, BG);

    const [hdAfter260, stAfter260, asstAfter260, contAfter260] = await Promise.all([
      r17H.harness.snapshot(WorkHandoffDoc, BG), r17H.harness.snapshot(KuloStateDoc, BG),
      r17H.harness.snapshot(AssistantDoc, BG), r17H.harness.snapshot(WorkContinuityDoc, BG),
    ]);
    expect(Object.keys(hdAfter260!.transferReceipts ?? {}).length).toBeLessThanOrEqual(256);
    expect(hdAfter260!.grants["goal:SHARED-256"]?.ownerSource).toBe("self");
    expect(hasDirectOwnerTransferReceipt(hdAfter260!, hdAfter260!.grants["goal:SHARED-256"]!)).toBe(true);
    expect(isGoalWorkAuthorityLiveInDocs(hdAfter260!, stAfter260!, asstAfter260, contAfter260!.goals["SHARED-256"])).toBe(true);
    // Post-eviction reservation on unchanged Goal `SHARED-256` MUST STILL succeed (never 403!):
    const postEvictReserved = await r17H.harness.commit(
      (tx) => reserveGoalWaveStepInTx(tx, { goalId: "SHARED-256", waveId: "w1", stepId: "s2", now: now + 900 }),
      BG,
    );
    expect(postEvictReserved.goalId).toBe("SHARED-256");
    void coderConv; void coderCid; void designerCid;
  });

  it("21. Gate 2-4 R9 (#383 Astra R8 counterexamples: R4-07 silent_decided critical alert guard, R4-09 161-record pruning + shared obligationId isolation, R4-16 inline backtick `海报设计` & CJK compound seam `数据中心建设计划` vs `设计工作`, R4-17 legacy owner rev2 -> supervisor rev3 chain & rev19 highwater)", async () => {
    const { harness, rootConv, rootCid } = await openBareHarness();
    const now = 1_900_000_000_000;

    // --- 1. R4-07 (`settleProactiveDeliveryInTx`): offline unconfirmed `isCritical: true` alert settled as `silent_decided` (`[COORDINATOR_OK]`) MUST preserve `notificationPending: true` ---
    let critKey = "";
    await harness.commit(async (tx) => {
      const rec = await admitProactiveDeliveryInTx(tx, {
        wakeId: "w-r9-07-smoke", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-r9-07", situationKey: "sit:r9-07", sourceApp: "home-assistant", sourceLabel: "HA",
        title: "厨房烟雾告警", summary: "检测到烟雾浓度超标", isCritical: true,
        notificationPending: true, notificationId: "notif-r9-07-smoke",
        ruleIds: ["rule-smoke"], requestId: "req-r9-07-smoke", createdAt: now, updatedAt: now,
      });
      critKey = rec.key;
      await settleProactiveDeliveryInTx(tx, critKey, {
        reviewOutcome: "silent_decided", disposition: "record", outcomeReason: "coordinator_ok", now: now + 5,
      });
    }, BG);
    const critAfterSilent = (await harness.snapshot(ProactiveDeliveryDoc, BG))!.records[critKey]!;
    expect(critAfterSilent.reviewOutcome).toBe("silent_decided");
    expect(critAfterSilent.notificationPending).toBe(true);
    expect(critAfterSilent.notifiedAt).toBeUndefined();
    expect(listRecoverableProactiveDeliveries(await harness.snapshot(ProactiveDeliveryDoc, BG)).some((r) => r.key === critKey)).toBe(true);

    // Reconnect confirms leased notification once, clearing `notificationPending`:
    await harness.commit(async (tx) => {
      const cur = (await tx.doc(ProactiveDeliveryDoc)).records[critKey]!;
      cur.activeSendToken = "tok-r9-07"; cur.sendingLeaseUntil = now + 30_000;
      expect(await confirmProactiveNotificationInTx(tx, critKey, now + 10, {
        expectedSendToken: "tok-r9-07", expectedNotificationId: "notif-r9-07-smoke",
      })).toBe(true);
    }, BG);
    const critAfterConfirm = (await harness.snapshot(ProactiveDeliveryDoc, BG))!.records[critKey]!;
    expect(critAfterConfirm.notificationPending).toBeUndefined();
    expect(critAfterConfirm.notifiedAt).toBe(now + 10);

    // Explicit `notificationPending: false` (e.g. forgotten-term / explicit backstage suppression) still clears `notificationPending`:
    await harness.commit(async (tx) => {
      const rec2 = await admitProactiveDeliveryInTx(tx, {
        wakeId: "w-r9-07-explicit-off", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-r9-07-b", situationKey: "sit:r9-07-b", sourceApp: "home-assistant", sourceLabel: "HA",
        title: "已撤销紧急告警", summary: "撤销", isCritical: true, notificationPending: true,
        ruleIds: [], requestId: "req-r9-07-b", createdAt: now + 11, updatedAt: now + 11,
      });
      await settleProactiveDeliveryInTx(tx, rec2.key, {
        reviewOutcome: "silent_decided", notificationPending: false, outcomeReason: "suppressed", now: now + 12,
      });
      expect((await tx.doc(ProactiveDeliveryDoc)).records[rec2.key]?.notificationPending).toBeUndefined();
    }, BG);

    // --- 2. R4-09: `w1` fails, `w2` retries same event & rebinds `c1`, 159 unrelated settled records prune `w1` (161 -> 160), old shared-`obligationId` publication MUST NOT settle `w2`! ---
    const r09H = await openBareHarness();
    let r9w1Key = "", r9w2Key = "", r9SharedObl = "";
    await r09H.harness.commit(async (tx) => {
      const w1 = await admitProactiveDeliveryInTx(tx, {
        wakeId: "w1-r9-09", target: "root", conversationId: r09H.rootCid, generation: 1, track: "requested",
        situationId: "sit-r9-09", situationKey: "sit:r9-09", sourceApp: "lark", sourceLabel: "飞书",
        title: "裁剪归属隔离", summary: "w1 首次处理", ruleIds: ["rule-r9-09"], sourceEventIds: ["ev-r9-09"],
        requestId: "req-w1-r9-09", createdAt: now + 20, updatedAt: now + 20,
      });
      r9w1Key = w1.key;
      r9SharedObl = w1.obligationId!;
      expect(w1.hadPriorDelivery).toBeUndefined();
      await recordWorkCommitmentInTx(tx, {
        id: "c1-r9-09", topicId: "root", conversationId: r09H.rootCid, actor: "kulo",
        summary: "w1 被 160 上限裁剪后仍禁止共享 obligationId 旧条目伪核销 w2", epistemic: "confirmed",
        evidenceRefs: ["ev-r9-09"], recordedAt: now + 20, status: "owed", deliveryRecordKey: w1.key, now: now + 20,
      });
      await settleProactiveDeliveryInTx(tx, w1.key, { reviewOutcome: "failed", outcomeReason: "timeout", now: now + 21 });

      const w2 = await admitProactiveDeliveryInTx(tx, {
        wakeId: "w2-r9-09", target: "root", conversationId: r09H.rootCid, generation: 1, track: "requested",
        situationId: "sit-r9-09", situationKey: "sit:r9-09", sourceApp: "lark", sourceLabel: "飞书",
        title: "裁剪归属隔离", summary: "w2 重试同一事件", ruleIds: ["rule-r9-09"], sourceEventIds: ["ev-r9-09"],
        requestId: "req-w2-r9-09", createdAt: now + 25, updatedAt: now + 25,
      });
      r9w2Key = w2.key;
      expect(w2.hadPriorDelivery).toBe(true);

      // Add 159 unrelated settled records (total 161 > MAX_RECORDS=160) so `w1` is pruned!
      for (let i = 0; i < 159; i++) {
        const filler = await admitProactiveDeliveryInTx(tx, {
          wakeId: `filler-r9-09-${i}`, target: "root", conversationId: r09H.rootCid, generation: 1, track: "unrequested",
          situationId: `sit-filler-${i}`, situationKey: `sit:filler:${i}`, sourceApp: "lark", sourceLabel: "飞书",
          title: `无关记录${i}`, summary: "已结算", ruleIds: [], sourceEventIds: [`ev-filler-${i}`],
          requestId: `req-filler-${i}`, reviewOutcome: "silent_decided", disposition: "record", deliveryStatus: "none",
          createdAt: now + 30 + i, updatedAt: now + 30 + i,
        });
        expect(filler.deliveryStatus).toBe("none");
      }
    }, BG);

    const prunedSnap = (await r09H.harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(Object.keys(prunedSnap.records).length).toBe(160);
    expect(prunedSnap.records[r9w1Key]).toBeUndefined();
    expect(prunedSnap.records[r9w2Key]?.deliveryStatus).toBe("owed");
    expect(prunedSnap.records[r9w2Key]?.hadPriorDelivery).toBe(true);
    expect(prunedSnap.priorObligationHighwater?.[r9SharedObl]).toBeGreaterThanOrEqual(2);
    expect((await r09H.harness.snapshot(WorkContinuityDoc, BG))?.commitments["c1-r9-09"]?.deliveryRecordKey).toBe(r9w2Key);

    // Submit old publication entry carrying ONLY shared `obligationId`:
    const oldSharedPubEid = await appendRealPublicationEntry(r09H.rootConv, "裁剪后迟到仅含共享 obligationId 的旧公开条目", "r9-09-old-obl", now + 220, {
      obligationId: r9SharedObl,
    });
    const r9Rejected = await executeWorkHandoff(r09H.harness, {
      disposition: "deliver", key: "w2-r9-09", wakeId: "w2-r9-09", target: "root", deliveryKey: r9w2Key,
      commitmentId: "c1-r9-09", obligationId: r9SharedObl, deliveryStatus: "published",
      publicationRef: publicationRef(r09H.rootCid, oldSharedPubEid), summary: "迟到旧公开条目重放", now: now + 225,
    }, BG);
    expect(r9Rejected.deliveryRecord?.deliveryStatus).toBe("owed");
    expect(r9Rejected.deliveryRecord?.publicationRef).toBeUndefined();
    expect((await r09H.harness.snapshot(WorkContinuityDoc, BG))?.commitments["c1-r9-09"]?.status).toBe("owed");

    // Genuine `w2` publication carrying `deliveryKey: r9w2Key` settles `w2` & `c1`:
    const realR9W2Eid = await appendRealPublicationEntry(r09H.rootConv, "w2 真实专属公开条目", "r9-09-real-w2", now + 230, {
      deliveryKey: r9w2Key, obligationId: r9SharedObl,
    });
    const r9Accepted = await executeWorkHandoff(r09H.harness, {
      disposition: "deliver", key: "w2-r9-09", wakeId: "w2-r9-09", target: "root", deliveryKey: r9w2Key,
      commitmentId: "c1-r9-09", obligationId: r9SharedObl, deliveryStatus: "published",
      publicationRef: publicationRef(r09H.rootCid, realR9W2Eid), summary: "w2 正式核销", now: now + 231,
    }, BG);
    expect(r9Accepted.deliveryRecord?.deliveryStatus).toBe("published");
    expect((await r09H.harness.snapshot(WorkContinuityDoc, BG))?.commitments["c1-r9-09"]?.status).toBe("fulfilled");

    // --- 3. R4-16: Inline backticked qualifier (`请 Designer 接手这个话题的 \`海报设计\``) & CJK compound seam (`数据中心建设计划` vs `请 Designer 接手这个设计工作`) ---
    const r16H = await openBareHarness();
    await r16H.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-r9-16-dc"] = {
        id: "T-r9-16-dc", commandId: "cmd-r9-16-dc", title: "数据中心建设计划", goal: "推进机房基础建设规划", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 1201, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: r16H.coderCid, createdAt: now + 300, updatedAt: now + 300,
      };
    }, BG);
    const r16Caller = resolveScheduleCallerFromState((await r16H.harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: r16H.coderCid, topicId: "t-coder", isAutomaticTurn: false,
    });

    // Both counterexamples MUST fail closed with 409 (and 403 on `topic:t-coder`) when only `"数据中心建设计划"` exists:
    for (const [idx, utterance] of [
      "请 Designer 接手这个话题的 `海报设计`",
      "请 Designer 接手这个设计工作",
      "请 Designer 接手这个话题的 ```海报设计```",
      "请 Designer 接手这个话题的",
    ].entries()) {
      const eid = await appendRealUserEntry(r16H.coderConv, utterance, `r9-16-neg-${idx}`, now + 310 + idx);
      const entries = (await r16H.coderConv.entries({ minEntryId: eid as EntryId, maxEntryId: eid as EntryId }, 1, undefined, BG)).items;
      await expect(
        r16H.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, entries, now + 320 + idx), BG),
      ).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
      await expect(transferWorkAuthority(r16H.harness, {
        caller: r16Caller, targetKey: "ticket:T-r9-16-dc", kind: "ticket", topicId: "t-coder",
        mode: "owner", targetAgentId: "designer", grantedByEntryId: eid, now: now + 330 + idx,
      }, BG)).rejects.toMatchObject({ status: 409, code: "unmatched_transfer_target" });
      await expect(transferWorkAuthority(r16H.harness, {
        caller: r16Caller, targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder",
        mode: "owner", targetAgentId: "designer", grantedByEntryId: eid, now: now + 340 + idx,
      }, BG)).rejects.toMatchObject({ status: 403, code: "workspace_scope_denied" });
    }
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["topic:t-coder"]).toBeUndefined();
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["ticket:T-r9-16-dc"]).toBeUndefined();

    // Now add `"海报设计"` alongside `"数据中心建设计划"`: inline backtick `海报设计` AND `"这个设计工作"` BOTH resolve uniquely to `"海报设计"`, NEVER whole-topic or `"数据中心建设计划"`!
    await r16H.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets["T-r9-16-poster"] = {
        id: "T-r9-16-poster", commandId: "cmd-r9-16-poster", title: "海报设计", goal: "主视觉海报", scope: "read", role: "coder",
        status: "running", envId: "local", workspaceDir: "/tmp", workerConversationId: 1202, runEpoch: 1,
        originTopicId: "t-coder", originConversationId: r16H.coderCid, createdAt: now + 350, updatedAt: now + 350,
      };
    }, BG);
    const backtickPosterEid = await appendRealUserEntry(r16H.coderConv, "请 Designer 接手这个话题的 `海报设计`", "r9-16-bt-poster", now + 351);
    const backtickPosterEntries = (await r16H.coderConv.entries({ minEntryId: backtickPosterEid as EntryId, maxEntryId: backtickPosterEid as EntryId }, 1, undefined, BG)).items;
    const btGrant = await r16H.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, backtickPosterEntries, now + 352), BG);
    expect(btGrant).toMatchObject({ targetKey: "ticket:T-r9-16-poster", kind: "ticket", ownerId: "designer" });
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["topic:t-coder"]).toBeUndefined();
    expect((await r16H.harness.snapshot(WorkHandoffDoc, BG))?.grants["ticket:T-r9-16-dc"]).toBeUndefined();

    const designCoreEid = await appendRealUserEntry(r16H.coderConv, "请 Kulo 接手这个设计工作", "r9-16-design-core", now + 353);
    const designCoreEntries = (await r16H.coderConv.entries({ minEntryId: designCoreEid as EntryId, maxEntryId: designCoreEid as EntryId }, 1, undefined, BG)).items;
    const designGrant = await r16H.harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, r16H.coderCid, designCoreEntries, now + 354), BG);
    expect(designGrant).toMatchObject({ targetKey: "ticket:T-r9-16-poster", kind: "ticket", ownerId: "kulo" });

    // --- 4. R4-17: Real transfers producing `owner rev2` + `supervisor rev3` on sub-Goal stripped to legacy format (`no ownerSource/ownerGrantRevision`) succeed, while `rev19` highwater rejects stale `rev17` sub-grant & receipt ---
    const r17H = await openBareHarness();
    const r17CoderCaller = resolveScheduleCallerFromState((await r17H.harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: r17H.coderCid, topicId: "t-coder", isAutomaticTurn: false,
    });
    const r17RootCaller = resolveScheduleCallerFromState((await r17H.harness.snapshot(KuloStateDoc, BG))!, {
      conversationId: r17H.rootCid, topicId: "root", isAutomaticTurn: false,
    });
    await r17H.harness.commit(async (tx) => {
      await createGoalInTx(tx, {
        id: "G-r9-17-chain", topicId: "t-coder", conversationId: r17H.coderCid, owner: "coder",
        userWords: "历史回执链回溯测试", assistantDistillation: "历史回执链回溯测试",
        acceptanceCriteria: [{ id: "c-17-chain", description: "完成", required: true }],
        stopCondition: "完成", deliveryTarget: "t-coder", now: now + 400,
      });
      await createGoalWavePlanInTx(tx, {
        goalId: "G-r9-17-chain", authorizedSources: ["docs:spec"], now: now + 400,
        waves: [{ id: "w1", title: "波次1", waveSteps: [{ id: "s1", title: "历史格式预留", primarySource: "docs:spec", requiredCriteriaIds: ["c-17-chain"] }] }],
      });
    }, BG);

    // 1) Topic `t-coder` transferred to `designer` (`rev1`), 2) Sub-Goal transferred `owner` to `kulo` (`rev2`), 3) Sub-Goal adds `supervisor` `coder` (`rev3`):
    const eTopic1 = await appendRealUserEntry(r17H.coderConv, "请 Designer 接手整个话题", "r9-17-tp-rev1", now + 401);
    await transferWorkAuthority(r17H.harness, {
      caller: r17CoderCaller, targetKey: "topic:t-coder", kind: "topic", topicId: "t-coder",
      mode: "owner", targetAgentId: "designer", grantedByEntryId: eTopic1, now: now + 401,
    }, BG);
    const eGoalOwner2 = await appendRealUserEntry(r17H.rootConv, "请 Kulo 接手目标 goal:G-r9-17-chain", "r9-17-g-rev2", now + 402);
    const gOwnerGrant = await transferWorkAuthority(r17H.harness, {
      caller: r17RootCaller, targetKey: "goal:G-r9-17-chain", kind: "goal", topicId: "t-coder",
      mode: "owner", targetAgentId: "kulo", grantedByEntryId: eGoalOwner2, now: now + 402,
    }, BG);
    expect(gOwnerGrant.revision).toBe(2);
    const eGoalSup3 = await appendRealUserEntry(r17H.rootConv, "请 Coder 帮我盯着目标 goal:G-r9-17-chain", "r9-17-g-rev3", now + 403);
    const gSupGrant = await transferWorkAuthority(r17H.harness, {
      caller: r17RootCaller, targetKey: "goal:G-r9-17-chain", kind: "goal", topicId: "t-coder",
      mode: "supervisor", targetAgentId: "coder", grantedByEntryId: eGoalSup3, now: now + 403,
    }, BG);
    expect(gSupGrant.revision).toBe(3);

    // Strip `ownerSource` & `ownerGrantRevision` from current grant (and even from the rev3 receipt!) to reproduce historical legacy format:
    await r17H.harness.commit(async (tx) => {
      const hd = await tx.doc(WorkHandoffDoc);
      const curG = hd.grants["goal:G-r9-17-chain"]!;
      delete curG.ownerSource;
      delete curG.ownerGrantRevision;
      for (const r of Object.values(hd.transferReceipts ?? {})) {
        if (r?.normalizedTargetKey === "goal:G-r9-17-chain") {
          delete r.grant.ownerSource;
          delete r.grant.ownerGrantRevision;
        }
      }
    }, BG);

    const [hdLegacy, stLegacy, asstLegacy, contLegacy] = await Promise.all([
      r17H.harness.snapshot(WorkHandoffDoc, BG), r17H.harness.snapshot(KuloStateDoc, BG),
      r17H.harness.snapshot(AssistantDoc, BG), r17H.harness.snapshot(WorkContinuityDoc, BG),
    ]);
    expect(hasDirectOwnerTransferReceipt(hdLegacy!, hdLegacy!.grants["goal:G-r9-17-chain"]!)).toBe(true);
    expect(isWorkGrantLiveInDocs(hdLegacy!, stLegacy!, asstLegacy, hdLegacy!.grants["goal:G-r9-17-chain"])).toBe(true);
    expect(isGoalWorkAuthorityLiveInDocs(hdLegacy!, stLegacy!, asstLegacy, contLegacy!.goals["G-r9-17-chain"], contLegacy)).toBe(true);
    const reservedChain = await r17H.harness.commit(
      (tx) => reserveGoalWaveStepInTx(tx, { goalId: "G-r9-17-chain", waveId: "w1", stepId: "s1", now: now + 410 }),
      BG,
    );
    expect(reservedChain.goalId).toBe("G-r9-17-chain");

    // Bug 2: When Goal grant revision highwater advances to `rev19` while sub-grant & receipt remain at stale `rev17` (same generation & authEpoch), `isGoalWorkAuthorityLiveInDocs` returns `false`:
    await r17H.harness.commit(async (tx) => {
      const [hd, st, asst, cont] = await Promise.all([
        tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
      ]);
      const g = cont.goals["G-r9-17-chain"]!;
      hd.grants["goal:G-r9-17-chain"]!.revision = 17;
      for (const r of Object.values(hd.transferReceipts ?? {})) {
        if (r?.normalizedTargetKey === "goal:G-r9-17-chain" && r.mode === "supervisor") r.grant.revision = 17;
      }
      cont.goalGrantRevisionHighWater![g.id] = 19;
      expect(isGoalWorkAuthorityLiveInDocs(hd, st, asst, g, cont)).toBe(false);
      g.lastGrantRevision = 19;
      expect(isGoalWorkAuthorityLiveInDocs(hd, st, asst, g)).toBe(false);
    }, BG);
    void rootConv;
  });

  it("22. Gate 2-4 R10 (#398 Astra R9 P2-03 #3.1 & #3.2: ProactiveDeliveryRecord durable deferredDraftText/deferredDisposition metadata & project-topic personal forgottenTerms union on attach_next)", async () => {
    const { harness, rootCid } = await openBareHarness();
    const projConv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const projCid = Number(projConv.id);
    const now = 1_950_000_000_000;

    // --- 1. P2-03 #3.1: Durable deferred draft & evidence metadata on ProactiveDeliveryRecord + supplementary event deletion scrubbing ---
    let defKeyA = "", defKeyB = "";
    await harness.commit(async (tx) => {
      const recA = await admitProactiveDeliveryInTx(tx, {
        wakeId: "w-r10-def-a", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit-r10-def-a", situationKey: "sit:r10-def-a", sourceApp: "lark:ops", sourceLabel: "飞书",
        title: "静默期暂存草稿", summary: "原始事项", ruleIds: ["rule-r10-1"], sourceEventIds: ["ev-r10-prim-a"],
        requestId: "req-r10-def-a", deliveryStatus: "deferred", outcomeReason: "quiet_hours_deferred",
        deferredDraftText: "经核实飞书与 Spark 补证后的正式草稿全文",
        deferredDisposition: "deliver",
        deferredUsedEvidenceSources: [{ sourceApp: "spark", authEpoch: "root:1:p1:h0", observedEpoch: "p1:o1" }],
        deferredSupplementaryEventIds: ["ev-r10-supp-a"],
        createdAt: now, updatedAt: now,
      });
      defKeyA = recA.key;
      const recB = await admitProactiveDeliveryInTx(tx, {
        wakeId: "w-r10-def-b", target: "root", conversationId: rootCid, generation: 1, track: "unrequested",
        situationId: "sit-r10-def-b", situationKey: "sit:r10-def-b", sourceApp: "lark:ops", sourceLabel: "飞书",
        title: "静默期暂存顺带提醒", summary: "原始事项 B", ruleIds: [], sourceEventIds: ["ev-r10-prim-b"],
        requestId: "req-r10-def-b", deliveryStatus: "deferred", outcomeReason: "quiet_hours_deferred",
        deferredDraftText: "跨静默期保留的 attach_next 草稿",
        deferredDisposition: "attach_next",
        deferredSupplementaryEventIds: ["ev-r10-supp-delete"],
        createdAt: now + 1, updatedAt: now + 1,
      });
      defKeyB = recB.key;
    }, BG);

    const defSnap1 = (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(defSnap1.records[defKeyA]).toMatchObject({
      deliveryStatus: "deferred",
      deferredDraftText: "经核实飞书与 Spark 补证后的正式草稿全文",
      deferredDisposition: "deliver",
      deferredUsedEvidenceSources: [{ sourceApp: "spark", authEpoch: "root:1:p1:h0", observedEpoch: "p1:o1" }],
      deferredSupplementaryEventIds: ["ev-r10-supp-a"],
    });
    expect(defSnap1.records[defKeyB]).toMatchObject({
      deliveryStatus: "deferred",
      deferredDraftText: "跨静默期保留的 attach_next 草稿",
      deferredDisposition: "attach_next",
      deferredSupplementaryEventIds: ["ev-r10-supp-delete"],
    });

    // Settling `recA` clears deferred draft fields; deleting supplementary event `ev-r10-supp-delete` cancels & scrubs `recB`:
    await harness.commit(async (tx) => {
      await settleProactiveDeliveryInTx(tx, defKeyA, {
        reviewOutcome: "prepared", disposition: "attach_next", deliveryStatus: "none", outcomeReason: "attach_next_enqueued", now: now + 10,
      });
      await cancelProactiveDeliveriesForDeletedEventsInTx(tx, { eventIds: ["ev-r10-supp-delete"], now: now + 11 });
    }, BG);
    const defSnap2 = (await harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(defSnap2.records[defKeyA]?.deferredDraftText).toBeUndefined();
    expect(defSnap2.records[defKeyA]?.deferredDisposition).toBeUndefined();
    expect(defSnap2.records[defKeyB]?.reviewOutcome).toBe("cancelled");
    expect(defSnap2.records[defKeyB]?.deferredDraftText).toBeUndefined();
    expect(defSnap2.records[defKeyB]?.deferredSupplementaryEventIds).toBeUndefined();

    // --- 2. P2-03 #3.2: Project topic (`projectId !== null`) MUST revoke `attach_next` items matching personal (`projectId = null`) `forgottenPreferences` across `summary` AND `why`! ---
    await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const projDoc = await tx.doc(KuloProjectsDoc);
      const asst = await tx.doc(AssistantDoc);
      asst.enabled = true;
      asst.lark = { enabled: true, selectedProfiles: ["ops"] } as never;
      projDoc.projects["proj-r10-dolphin"] = {
        id: "proj-r10-dolphin", name: "海豚网关项目", deviceId: "local", workspaceDir: "/proj-dolphin", directoryId: "dir-dolphin",
        revision: 1, grantRevision: 1, notes: "", createdAt: now, updatedAt: now,
      };
      st.topics!["t-proj-r10"] = {
        id: "t-proj-r10", title: "海豚项目会话", conversationId: projCid, projectId: "proj-r10-dolphin",
        createdAt: now, updatedAt: now,
      };
      st.conversationToTopic![String(projCid)] = "t-proj-r10";
    }, BG);

    await enqueuePrivateAttachNext(harness, {
      id: "att-r10-proj-summary", conversationId: projCid, topicId: "t-proj-r10", projectScope: "proj:proj-r10-dolphin",
      summary: "顺带提醒：已按你的通知偏好蓝色海豚整理完部署清单", why: "项目状态同步",
      sourceApp: "lark:ops", createdAt: now + 20,
    }, BG);
    await enqueuePrivateAttachNext(harness, {
      id: "att-r10-proj-why", conversationId: projCid, topicId: "t-proj-r10", projectScope: "proj:proj-r10-dolphin",
      summary: "顺带提醒：阶段构建产物已归档", why: "命中个人协作偏好：通知偏好蓝色海豚",
      sourceApp: "lark:ops", createdAt: now + 21,
    }, BG);
    await enqueuePrivateAttachNext(harness, {
      id: "att-r10-proj-clean", conversationId: projCid, topicId: "t-proj-r10", projectScope: "proj:proj-r10-dolphin",
      summary: "顺带提醒：普通压测报告已归档", why: "常规巡检同步",
      sourceApp: "lark:ops", createdAt: now + 22,
    }, BG);

    const [stBeforeForget, asstSnap, pBeforeForget] = await Promise.all([
      harness.snapshot(KuloStateDoc, BG), harness.snapshot(AssistantDoc, BG), harness.snapshot(PersonalityDoc, BG),
    ]);
    const selBeforeForget = selectPendingAttachNext(
      await harness.snapshot(ProactiveDeliveryDoc, BG), projCid, "proj:proj-r10-dolphin", idFn, stBeforeForget, undefined,
      { assistantDoc: asstSnap, personalityDoc: pBeforeForget, projectId: "proj-r10-dolphin" },
    );
    expect(selBeforeForget.ids).toEqual(["att-r10-proj-summary", "att-r10-proj-why", "att-r10-proj-clean"]);

    // Delete personal preference -> writes `forgottenPreferences` with `projectId: null` (while `forgottenTerms` is empty and project `proj-r10-dolphin` has no project-scoped forgotten preference):
    await harness.commit(async (tx) => {
      const pDoc = await tx.doc(PersonalityDoc);
      pDoc.forgottenTerms = [];
      pDoc.forgottenPreferences = [{
        term: "通知偏好蓝色海豚", normalized: "通知偏好蓝色海豚", projectId: null, addedAt: now + 30,
      }];
    }, BG);

    const pAfterForget = await harness.snapshot(PersonalityDoc, BG);
    const selAfterForget = selectPendingAttachNext(
      await harness.snapshot(ProactiveDeliveryDoc, BG), projCid, "proj:proj-r10-dolphin", idFn, stBeforeForget, undefined,
      { assistantDoc: asstSnap, personalityDoc: pAfterForget, projectId: "proj-r10-dolphin" },
    );
    expect(selAfterForget.ids).toEqual(["att-r10-proj-clean"]);
    expect(selAfterForget.block).not.toContain("通知偏好蓝色海豚");

    // `consumePrivateAttachNext` purges the two revoked items (counting ONLY `att-r10-proj-clean` as consumed = 1!):
    const consumedCount = await consumePrivateAttachNext(harness, projCid, selBeforeForget.tokens, BG);
    expect(consumedCount).toBe(1);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext[String(projCid)]).toBeUndefined();

    // Subsequent `enqueuePrivateAttachNext` on project topic with personal forgotten term `"通知偏好蓝色海豚"` is blocked immediately at enqueue:
    await enqueuePrivateAttachNext(harness, {
      id: "att-r10-proj-post-forget", conversationId: projCid, topicId: "t-proj-r10", projectScope: "proj:proj-r10-dolphin",
      summary: "再次尝试入队通知偏好蓝色海豚", sourceApp: "lark:ops", createdAt: now + 40,
    }, BG);
    expect((await harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext[String(projCid)]).toBeUndefined();
  });
});
