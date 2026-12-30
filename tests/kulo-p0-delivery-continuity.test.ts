import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  createRegistry, Harness, MemoryStorage,
  type Conversation, type ConversationId, type EntryId, type JsonObject,
} from "@earendil-works/pi-durable";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import * as P from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { admitEventReceipts, commitProactiveWakeFailureOrCompensation } from "../packages/hub/src/assistant-delivery.js";
import { AssistantCoordinator, AssistantSorter, situationIdFromKey } from "../packages/hub/src/assistant-engine.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { canCoordinatorOperateOnItem } from "../packages/hub/src/assistant-matter.js";
import { AssistantProactiveWakeService } from "../packages/hub/src/assistant-proactive.js";
import {
  AssistantDoc, buildAssistantMatterIdentity, classifyOutgoingReplyIntent,
  createWatchRuleInDoc, deleteWatchRuleInDoc, deriveMatterSituationKey,
  ensureAssistantState, pruneExpiredAssistantItemsInDoc, setQuietHoursInDoc, upsertAssistantCardInDoc,
} from "../packages/hub/src/assistant-state.js";
import { clientDeliveryIntent, DeliveryReceiptDoc } from "../packages/hub/src/delivery-receipts.js";
import { computeNextConsumedPublications, computeNextSyncedEntryId, scanMainBrainDeltaEntries } from "../packages/hub/src/main-brain-acp-helpers.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { buildMainBrainDeltaContext } from "../packages/hub/src/main-brain-delta-sync.js";
import { entryProjectScope } from "../packages/hub/src/main-brain-relay.js";
import { extractEntryTextAndRole } from "../packages/hub/src/memory-flush.js";
import { memoryScopedHistory, publicationMemoryScopeInTx } from "../packages/hub/src/native-memory-scope.js";
import {
  admitProactiveDeliveryInTx, consumePrivateAttachNext, enqueuePrivateAttachNext, findSafeTurnUserInsertionIndex,
  inspectWakeTurnOutcome, listRecoverableProactiveDeliveries, ProactiveDeliveryDoc,
  proactiveDeliveryKey, publicationRef, selectPendingAttachNext, settleProactiveDeliveryInTx,
  wakeConsumptionRef,
} from "../packages/hub/src/proactive-delivery.js";
import { TurnContextDoc } from "../packages/hub/src/turn-context.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, ensureDefaultRootTopic, KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "../packages/hub/src/ui-cards.js";
import { createFakeAcpPipe, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { makeAssistantEvent, makeConnectorBatch, makeConnectorEvent, makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { configureFauxBackground, createHubFixture, sendAndWait, textTurn as txt, toolTurn } from "./helpers/hub-harness.js";
import { createDeferred, registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const idFn = (t: string) => t;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reg = <T extends { close: () => unknown }>(x: T): T => (registerCleanup(() => x.close()), x);

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_ENV_TOKENS: "" });
});
afterEach(() => vi.restoreAllMocks());

function imEvent(id: string, chatId: string, title: string, body: string, at: number, extra: Partial<P.ConnectorEvent> = {}): P.ConnectorEvent {
  return makeConnectorEvent({
    nativeEventId: `lark:im:${id}`, eventVersion: `v:0:${id}`, appId: "lark:default", appLabel: "飞书",
    threadHint: chatId, sender: "同事", title, body, occurredAt: at, fidelity: "structured", direction: "incoming", ...extra,
  });
}

const ingestLark = (ledger: AssistantLedger, batchId: string, events: P.ConnectorEvent[], now: number, streamId = "hub:local:lark:default") =>
  ledger.ingestBatch("local", makeConnectorBatch({ batchId, driverId: "lark-cli", streamId, cursorAfter: batchId, events }), idFn, now);

async function appendPublication(conv: Conversation, text: string, partId: string, at = Date.now()): Promise<number> {
  const prevMax = Number((await conv.entries({ order: "descending" }, 1, undefined, BG)).items[0]?.id ?? 0);
  await (await conv.submit({
    type: "write", requestId: `pub:${partId}`,
    entry: {
      kind: ContentPublicationEntry.kind,
      data: { parts: [{ type: "markdown", partId, text }], fallbackText: text, createdAt: at } as unknown as ContentPublicationData & JsonObject,
    } as never,
  }, BG)).wait(BG);
  const items = (await conv.entries({ minEntryId: (prevMax + 1) as EntryId }, 20, undefined, BG)).items;
  const hit = items.find((e) => ContentPublicationEntry.is(e) && Number(e.id) > prevMax);
  if (!hit) throw new Error("Expected ContentPublicationEntry");
  return Number(hit.id);
}

async function appendQueuedUserEntry(conv: Conversation, text: string, requestId: string, at = Date.now()): Promise<number> {
  const prevMax = Number((await conv.entries({ order: "descending" }, 1, undefined, BG)).items[0]?.id ?? 0);
  await (await conv.submit({
    type: "write", requestId,
    entry: {
      kind: KuloUserEntry.kind,
      data: { kuloContentVersion: 1, text, attachments: [], requestId, createdAt: at },
      model: [{ role: "user", content: text, timestamp: at }],
    } as never,
  }, BG)).wait(BG);
  const items = (await conv.entries({ minEntryId: (prevMax + 1) as EntryId }, 20, undefined, BG)).items;
  const hit = items.find((e) => KuloUserEntry.is(e) && Number(e.id) > prevMax);
  if (!hit) throw new Error("Expected KuloUserEntry");
  return Number(hit.id);
}

const ORIG_SET_MB_HANDLER = EnvManager.prototype.setMainBrainToolHandler;

async function openDualBrainHub(opts: {
  enableMainBrain?: boolean;
  onApiTurn?: (req: TranscriptContext, callIndex: number) => ReturnType<typeof txt>;
  onAcpTurn: (turn: FakeAcpTurnContext, turnIndex: number) => void | Promise<void>;
}) {
  let apiCalls = 0, acpTurns = 0, mbHandler: MainBrainToolHandler | undefined;
  vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler").mockImplementation(function (this: EnvManager, h) {
    mbHandler = h;
    ORIG_SET_MB_HANDLER.call(this, h);
  });
  const seenApiRequests: TranscriptContext[] = [];
  const models = [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"], effortCapability: "supported" as const, isDefault: true }];
  const piModels = [{ id: "anthropic/claude-sonnet-4", name: "Pi Sonnet 4", efforts: ["low", "medium", "high"], effortCapability: "supported" as const, isDefault: true }];
  const externalClients: Record<string, P.ExternalClientConnection> = {
    "antigravity:local": {
      id: "antigravity:local", kind: "antigravity", envId: "local", label: "Antigravity @ Local",
      executable: process.execPath, verifiedAt: Date.now(), updatedAt: Date.now(), models,
    },
    "pi:local": {
      id: "pi:local", kind: "pi", envId: "local", label: "Pi @ Local",
      executable: process.execPath, verifiedAt: Date.now(), updatedAt: Date.now(), models: piModels,
    },
  };
  const fx = await createHubFixture({
    prefix: "kulo-p0c-brain-", provider: "openai", modelId: "hub-model", config: { model: { apiKey: "" } },
    respond: (req) => (seenApiRequests.push(req), opts.onApiTurn ? opts.onApiTurn(req, ++apiCalls) : txt(`api-reply-${++apiCalls}`)),
  });
  const { hub, localEnvRoot } = fx;
  await hub.harness.commit(async (tx) => {
    (await tx.doc(KuloSettingsDoc)).externalClients = structuredClone(externalClients);
    const asst = await tx.doc(AssistantDoc);
    ensureAssistantState(asst);
    asst.enabled = true;
    asst.lark = { enabled: true, selectedProfiles: ["default"] };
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
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req, sig) => {
    if (req.operation === "probe" && (req.binding.kind === "antigravity" || req.binding.kind === "pi")) {
      return {
        type: "detection",
        detection: {
          kind: req.binding.kind, installed: true, authenticated: true, executable: process.execPath,
          capabilities: { models: true, permissions: true, collaboration: true, resume: true, cancel: true, mainBrain: true, terminalEvidence: "native" },
          models: req.binding.kind === "pi" ? piModels : models,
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
        id: req.requestId,
        sessionId,
        promptText,
        promptBlocks: [{ type: "text", text: promptText }],
        isSteer: false,
        emitThought: () => {},
        emitText: (t) => { chunks.push(t); },
        emitTool: () => {},
        emitUpdate: () => {},
        finish: (r) => { if (r) stopReason = r; },
        onCancel: () => {},
      }, ++acpTurns);
      const text = chunks.join("");
      const snap: P.ExternalAgentRunSnapshot = {
        id: req.requestId,
        taskId: req.taskId,
        runEpoch: req.runEpoch,
        kind: "pi",
        state: stopReason === "cancelled" ? "cancelled" : "completed",
        text,
        events: text ? [{ sequence: 1, at: Date.now(), type: "message", text }] : [],
        permissions: [],
        nextSequence: text ? 2 : 1,
        sessionId,
      };
      piRuns.set(req.requestId, snap);
      return { type: "run", run: snap };
    }
    if (req.operation === "inspect" && piRuns.has(req.runId)) {
      return { type: "run", run: piRuns.get(req.runId)! };
    }
    return extSvc.request(req, sig);
  });

  const setAcpEnabled = async (enabled: boolean) => {
    const block = hub.getSettingsView().blocks.model;
    await hub.updateSettingsBlock("model", block.revision, {
      ...block.value,
      mainBrain: enabled ? { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" } : undefined,
    }, BG);
  };
  await setAcpEnabled(opts.enableMainBrain ?? false);

  const waitReply = (substr: string, topicId = "root") =>
    waitFor(async () => {
      const v = await hub.getTopicView(topicId, BG);
      return !v.live.busy && v.messages.some((m) => m.role === "assistant" && m.text.includes(substr)) ? v : undefined;
    }, 6_000);

  return { hub, acp, seenApiRequests, setAcpEnabled, waitReply };
}

describe("P0-C Delivery Continuity, Precise Matter Resolution, Anti-Replay & Tri-Engine Publication Sync", () => {
  it("Counterexamples #1 & #2 (B1): runs Coordinator context reasoning, isolates dual matters in one group, and enforces 3-stage outgoing reply recheck", async () => {
    const ledger = reg(new AssistantLedger({ stateDir: useTempDir("kulo-p0c-b1-") }));
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
    registerCleanup(() => harness.close(BG));
    await harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.enabled = true;
      doc.lark = { enabled: true, selectedProfiles: ["default", "enterprise"] };
    }, BG);

    const llmPrompts: Array<{ systemPrompt: string; userContent: string }> = [];
    const midFlightGate = createDeferred(), midFlightStarted = createDeferred();
    let executedPendingActions = 0;

    const ambientModel = {
      completeZeroToolJson: vi.fn(async (req: { systemPrompt: string; userContent: string }) => {
        llmPrompts.push({ systemPrompt: req.systemPrompt, userContent: req.userContent });
        if (!req.systemPrompt.includes("Kulo coordinator")) {
          const title = req.userContent.includes("合同") ? "合同盖章确认" : req.userContent.includes("中期") ? "中期评审提问" : "客户报价询问";
          return JSON.stringify({
            digest: title, category: "work", disposition: "notify_brain", urgency: "high",
            situationKey: "coarse-model-key-ignored", title, suggested: "remind",
          });
        }
        if (req.userContent.includes("中期评审提问")) {
          midFlightStarted.resolve();
          await midFlightGate.promise;
        }
        const title = req.userContent.includes("合同") ? "合同盖章待办" : "中期评审待办";
        return JSON.stringify({ action: "upsert_card", kind: "alert", title, summary: `${title}（经Coordinator审议）` });
      }),
    };

    const coord = reg(new AssistantCoordinator({
      harness, ledger, ambientModel: ambientModel as never, agentName: () => "Kulo", envDisplayName: () => "MacBook",
      isForegroundBusy: () => false, canMutateState: () => true, redact: idFn,
      executePendingAction: async () => ((executedPendingActions += 1), { ok: true }),
      createDetachedOrchestratorConversation: async () => ({ id: 900 as ConversationId }),
      onItemsChanged: () => {}, onTopicsChanged: () => {},
    }));
    const sorter = reg(new AssistantSorter({
      ledger, ambientModel: ambientModel as never, redact: idFn, coalesceWindowMs: 5, maxCoalesceMs: 15,
      onNotifyBrain: (esc) => coord.enqueueEscalation(esc),
    }));

    // Stage 1 (pre-classification) + Same-group dual-matter isolation:
    // Matter A ("报价", t_quote) gets mobile fast reply in the same coalesce window; Matter B ("合同", t_contract) remains open.
    const now = Date.now();
    const grpBatch = await ingestLark(ledger, "b-grp-dual", [
      imEvent("om_quote", "oc_grp", "项目群", "李总：Q4报价单今天能发吗？", now - 4_000, {
        sender: "李总", messageMeta: { chatId: "oc_grp", chatType: "group", messageId: "om_quote", threadId: "t_quote" },
      }),
      imEvent("om_contract", "oc_grp", "项目群", "法务：年度合同请确认违约条款", now - 3_000, {
        sender: "法务", messageMeta: { chatId: "oc_grp", chatType: "group", messageId: "om_contract", threadId: "t_contract" },
      }),
      imEvent("om_reply_quote", "oc_grp", "项目群", "已经发到您邮箱了，请查收。", now - 2_000, {
        sender: "本人", direction: "outgoing",
        messageMeta: { chatId: "oc_grp", chatType: "group", messageId: "om_reply_quote", replyToMessageId: "om_quote", threadId: "t_quote" },
      }),
    ], now);
    sorter.enqueue(grpBatch.inserted);
    await sleep(30);
    await sorter.flushAll();
    await coord.waitIdle();

    expect(llmPrompts).toHaveLength(2);
    expect(llmPrompts[0]!.systemPrompt).not.toContain("Kulo coordinator");
    expect(llmPrompts[1]!.systemPrompt).toContain("Kulo coordinator");
    expect(llmPrompts[1]!.userContent).toContain("<untrusted_recent_digests");
    const itemsAfterDual = (await harness.snapshot(AssistantDoc, BG))!.items;
    expect(itemsAfterDual.map((i) => i.title)).toEqual(["合同盖章待办"]);
    expect(itemsAfterDual[0]!.matterIdentity).toMatchObject({ accountKey: "lark:default", chatId: "oc_grp", threadId: "t_contract" });

    // Cross-account isolation: outgoing reply on `lark:enterprise` never resolves `lark:default`'s matter.
    const crossAccBatch = await ingestLark(ledger, "b-cross-acc", [
      imEvent("om_ent_out", "oc_grp", "项目群", "已确认完毕", now + 1_000, {
        appId: "lark:enterprise", direction: "outgoing",
        messageMeta: { chatId: "oc_grp", chatType: "group", messageId: "om_ent_out", replyToMessageId: "om_contract", threadId: "t_contract" },
      }),
    ], now + 1_000, "hub:local:lark:enterprise");
    expect(await coord.resolvePassiveCardsForOutgoingReply(crossAccBatch.inserted)).toBe(0);
    expect((await harness.snapshot(AssistantDoc, BG))!.items.map((i) => i.title)).toEqual(["合同盖章待办"]);

    // Stage 2 (pre-delivery mid-flight race): mobile outgoing reply arrives while Coordinator LLM is evaluating.
    const raceBatch = await ingestLark(ledger, "b-race-in", [
      imEvent("om_mid", "oc_p2p_mid", "王总监", "中期评审材料准备好了吗？", now + 5_000, {
        sender: "王总监", messageMeta: { chatId: "oc_p2p_mid", chatType: "p2p", messageId: "om_mid" },
      }),
    ], now + 5_000);
    sorter.enqueue(raceBatch.inserted);
    await midFlightStarted.promise;
    await ingestLark(ledger, "b-race-out", [
      imEvent("om_mid_reply", "oc_p2p_mid", "王总监", "已经上传到共享盘了。", now + 6_000, {
        sender: "本人", direction: "outgoing", messageMeta: { chatId: "oc_p2p_mid", chatType: "p2p", messageId: "om_mid_reply" },
      }),
    ], now + 6_000);
    midFlightGate.resolve();
    await sorter.flushAll();
    await coord.waitIdle();
    expect((await harness.snapshot(AssistantDoc, BG))!.items.some((i) => i.title.includes("中期评审"))).toBe(false);

    // Stage 3 (pre-confirmation execution check): mobile outgoing reply blocks duplicate L2 send with 409.
    const decCard = await coord.proposeDecisionCard({
      situationKey: "lark:default:oc_p2p_confirm", sourceApp: "lark:default", sourceLabel: "飞书",
      title: "回复张总", summary: "待确认发送回复",
      matterIdentity: { accountKey: "lark:default", chatId: "oc_p2p_confirm", messageId: "om_ask_1", matterKey: "lark:default:oc_p2p_confirm" },
      pendingAction: {
        actionId: "act-confirm-1", kind: "lark_send_reply", label: "发送回复", targetLabel: "张总",
        previewText: "收到，马上发给您", driverId: "lark-cli", operation: "im.messages.send",
        params: { profile: "default", chatId: "oc_p2p_confirm", text: "收到，马上发给您" },
      },
    });
    await ingestLark(ledger, "b-pre-confirm-out", [
      imEvent("om_already_sent", "oc_p2p_confirm", "张总", "手机上已经回过张总了", Date.now() + 2_000, {
        sender: "本人", direction: "outgoing", messageMeta: { chatId: "oc_p2p_confirm", chatType: "p2p", messageId: "om_already_sent" },
      }),
    ], Date.now() + 2_000);
    await expect(coord.performItemAction({
      itemId: decCard.id, expectedRevision: decCard.revision, action: "confirm_action",
    })).rejects.toMatchObject({ status: 409, code: "assistant_matter_already_replied" });
    expect(executedPendingActions).toBe(0);
  });

  it("Counterexample #3 (B1): keeps partial-completion promises open and never marks unfinished obligations resolved on TTL expiry or eviction", async () => {
    const ledger = reg(new AssistantLedger({ stateDir: useTempDir("kulo-p0c-b1-partial-") }));
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
    registerCleanup(() => harness.close(BG));
    await harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.enabled = true;
      doc.lark = { enabled: true, selectedProfiles: ["default"] };
    }, BG);

    const ambientModel = {
      completeZeroToolJson: vi.fn(async () => JSON.stringify({
        digest: "客户催报价与附件", category: "work", disposition: "notify_brain",
        urgency: "high", situationKey: "lark:default:oc_partial", title: "报价与附件交付", suggested: "remind",
      })),
    };
    const coord = reg(new AssistantCoordinator({
      harness, ledger, ambientModel: ambientModel as never, agentName: () => "Kulo", envDisplayName: () => "MacBook",
      isForegroundBusy: () => false, canMutateState: () => true, redact: idFn,
      createDetachedOrchestratorConversation: async () => ({ id: 901 as ConversationId }),
      onItemsChanged: () => {}, onTopicsChanged: () => {},
    }));
    const sorter = reg(new AssistantSorter({
      ledger, ambientModel: ambientModel as never, redact: idFn, coalesceWindowMs: 5, maxCoalesceMs: 15,
      onNotifyBrain: (esc) => coord.enqueueEscalation(esc),
    }));

    const now = Date.now();
    const partialBatch = await ingestLark(ledger, "b-partial", [
      imEvent("om_c1", "oc_partial", "陈总", "请今天把报价单和资质附件一起发我", now - 3_000, {
        sender: "陈总", messageMeta: { chatId: "oc_partial", chatType: "p2p", messageId: "om_c1" },
      }),
      imEvent("om_c2_out", "oc_partial", "陈总", "报价刚发了，附件明天补", now - 1_500, {
        sender: "本人", direction: "outgoing", messageMeta: { chatId: "oc_partial", chatType: "p2p", messageId: "om_c2_out" },
      }),
    ], now);

    const check = await ledger.inspectOutgoingResolution({
      events: [partialBatch.inserted[0]!], situationKey: "lark:default:oc_partial",
      matter: buildAssistantMatterIdentity([partialBatch.inserted[0]!]),
    });
    expect([check.replied, check.settled, check.promiseEvent?.body]).toEqual([true, false, "报价刚发了，附件明天补"]);

    sorter.enqueue(partialBatch.inserted);
    await sleep(30);
    await sorter.flushAll();
    await coord.waitIdle();

    const sitId = situationIdFromKey("lark:default:oc_partial");
    const snap1 = (await harness.snapshot(AssistantDoc, BG))!;
    expect(snap1.situations[sitId]).toMatchObject({ status: "open", repliedAt: now - 1_500, promisedAt: now - 1_500 });
    expect(snap1.items.find((i) => i.situationId === sitId)?.summary).toContain("仍需跟进");

    // Verify TTL expiry, MAX_FYI/MAX_ITEMS capacity eviction, and 260-situation pruning NEVER mark open/promised obligations resolved!
    await harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      const future = Date.now() + P.ASSISTANT_HA_ALERT_TTL_MS + 60_000;
      expect(pruneExpiredAssistantItemsInDoc(doc, future)).toBeGreaterThan(0);
      expect(doc.situations[sitId]?.status).toBe("open");

      for (let i = 1; i <= 260; i += 1) {
        const k = `resolved-noise-${i}`;
        upsertAssistantCardInDoc(doc, {
          situationId: k, situationKey: k, kind: "fyi", sourceApp: "com.apple.mail",
          sourceLabel: "邮件", title: `Noise ${i}`, summary: "noise", now: future + i,
        });
        doc.situations[k]!.status = "resolved";
        doc.situations[k]!.completedAt = future + i;
      }
      for (let i = 1; i <= 15; i += 1) {
        upsertAssistantCardInDoc(doc, {
          situationId: `crowd-alert-${i}`, situationKey: `crowd-alert-${i}`, kind: "alert",
          sourceApp: "lark:default", sourceLabel: "飞书", title: `Alert ${i}`, summary: "alert", now: future + 1_000 + i,
        });
      }
      expect(doc.situations[sitId]).toMatchObject({ status: "open", promisedAt: now - 1_500 });
      expect(doc.situations["crowd-alert-1"]?.status).toBe("open");
    }, BG);
  });

  it("Counterexamples #4 & #7 (B2): preserves >400-char fullBody without truncation and blocks stale/ABA confirmation replay at claim & settlement", async () => {
    const ledger = reg(new AssistantLedger({ stateDir: useTempDir("kulo-p0c-b2-") }));
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
    registerCleanup(() => harness.close(BG));
    await harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.enabled = true;
    }, BG);

    const execStarted = createDeferred(), releaseExec = createDeferred();
    const executedTexts: string[] = [];
    let pauseNextExec = false;

    const coord = reg(new AssistantCoordinator({
      harness, ledger, ambientModel: { completeZeroToolJson: vi.fn() } as never,
      agentName: () => "Kulo", envDisplayName: () => "MacBook", isForegroundBusy: () => false, canMutateState: () => true, redact: idFn,
      executePendingAction: async (act) => {
        executedTexts.push(String(act.params.text ?? act.fullBody ?? ""));
        if (pauseNextExec) { execStarted.resolve(); await releaseExec.promise; }
        return { ok: true };
      },
      createDetachedOrchestratorConversation: async () => ({ id: 902 as ConversationId }),
      onItemsChanged: () => {}, onTopicsChanged: () => {},
    }));

    const longBody = Array.from({ length: 60 }, (_, idx) => `第${idx + 1}条正式回复条款：违约金比例上限调整为合同总额5%，附件清单详见下表。`).join("\n");
    expect(longBody.length).toBeGreaterThan(1_800);

    const card1 = await coord.proposeDecisionCard({
      situationKey: "lark:default:oc_aba", sourceApp: "lark:default", sourceLabel: "飞书",
      title: "长正文确认卡 V1", summary: "包含完整条款正文",
      pendingAction: {
        actionId: "act-aba-v1", kind: "lark_send_reply", label: "确认发送", targetLabel: "法务群",
        previewText: longBody, fullBody: longBody, driverId: "lark-cli", operation: "im.messages.send",
        params: { profile: "default", chatId: "oc_aba", text: longBody },
      },
    });
    expect([card1.pendingAction?.fullBody, card1.pendingAction?.previewText, card1.pendingAction?.actionRevision]).toEqual([longBody, longBody, 1]);
    expect(card1.pendingAction?.payloadHash).toBeTruthy();

    await coord.performItemAction({ itemId: card1.id, expectedRevision: card1.revision, action: "acknowledge" });

    const bodyV2 = "新版正文 V2：改为下周三签约";
    const card2 = await coord.proposeDecisionCard({
      situationKey: "lark:default:oc_aba", sourceApp: "lark:default", sourceLabel: "飞书",
      title: "长正文确认卡 V2", summary: "更新后条款",
      pendingAction: {
        actionId: "act-aba-v2", kind: "lark_send_reply", label: "确认发送", targetLabel: "法务群",
        previewText: bodyV2, fullBody: bodyV2, driverId: "lark-cli", operation: "im.messages.send",
        params: { profile: "default", chatId: "oc_aba", text: bodyV2 },
      },
    });
    expect(card2.id).not.toBe(card1.id);
    expect(card2.pendingAction?.actionRevision).toBe(2);
    expect(card2.pendingAction?.payloadHash).not.toBe(card1.pendingAction?.payloadHash);

    await expect(coord.performItemAction({
      itemId: card1.id, expectedRevision: card1.revision, action: "confirm_action",
    })).rejects.toMatchObject({ status: 404 });
    expect(executedTexts).toEqual([]);

    // 1) Real concurrent re-proposal race (MF-03): V2 is in flight (`dispatched`) while `proposeDecisionCard` proposes V3 on the SAME situationKey!
    pauseNextExec = true;
    const inflightConfirm = coord.performItemAction({
      itemId: card2.id, expectedRevision: card2.revision, action: "confirm_action",
    });
    await execStarted.promise;

    const bodyV3 = "紧急撤回重拟 V3：暂缓发送，等待董事会终审";
    const card3 = await coord.proposeDecisionCard({
      situationKey: "lark:default:oc_aba", sourceApp: "lark:default", sourceLabel: "飞书",
      title: "长正文确认卡 V3", summary: "V3 最新版",
      pendingAction: {
        actionId: "act-aba-v3", kind: "lark_send_reply", label: "确认发送", targetLabel: "法务群",
        previewText: bodyV3, fullBody: bodyV3, driverId: "lark-cli", operation: "im.messages.send",
        params: { profile: "default", chatId: "oc_aba", text: bodyV3 },
      },
    });
    expect(card3.id).not.toBe(card2.id);

    // While V2 is still dispatched, V2's title, revision, and fullBody MUST remain untouched alongside independent card3!
    const midSnap = (await harness.snapshot(AssistantDoc, BG))!;
    const liveCard2 = midSnap.items.find((i) => i.id === card2.id);
    const liveCard3 = midSnap.items.find((i) => i.id === card3.id);
    expect(liveCard2).toMatchObject({
      title: "长正文确认卡 V2",
      pendingAction: { fullBody: bodyV2, executionState: "dispatched", actionRevision: 2 },
    });
    expect(liveCard3).toMatchObject({
      title: "长正文确认卡 V3",
      pendingAction: { fullBody: bodyV3, actionRevision: 3 },
    });

    releaseExec.resolve();
    await inflightConfirm;

    const remaining = (await harness.snapshot(AssistantDoc, BG))!.items;
    expect(remaining.map((i) => i.id)).toEqual([card3.id]);
    expect([remaining[0]!.pendingAction?.fullBody, remaining[0]!.pendingAction?.actionRevision]).toEqual([bodyV3, 3]);
    expect((await harness.snapshot(AssistantDoc, BG))!.situations[card2.situationId]?.status).toBe("open");

    // 2) Explicit settlement CAS conflict reconciliation branch (MF-03): tampering with an in-flight card forces `unknown` + 409 reconcile error.
    const execStarted2 = createDeferred(), releaseExec2 = createDeferred();
    let pauseSecond = true;
    const coordConflict = reg(new AssistantCoordinator({
      harness, ledger, ambientModel: { completeZeroToolJson: vi.fn() } as never,
      agentName: () => "Kulo", envDisplayName: () => "MacBook", isForegroundBusy: () => false, canMutateState: () => true, redact: idFn,
      executePendingAction: async () => {
        if (pauseSecond) { pauseSecond = false; execStarted2.resolve(); await releaseExec2.promise; }
        return { ok: true };
      },
      createDetachedOrchestratorConversation: async () => ({ id: 903 as ConversationId }),
      onItemsChanged: () => {}, onTopicsChanged: () => {},
    }));
    const intent = clientDeliveryIntent({
      type: "assistant.item_action", commandId: "cmd-cas-conflict-v3",
      itemId: card3.id, expectedRevision: card3.revision, action: "confirm_action",
    });
    const conflictConfirm = coordConflict.performItemAction({
      itemId: card3.id, expectedRevision: card3.revision, action: "confirm_action", intent,
    });
    await execStarted2.promise;
    await harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      const target = doc.items.find((i) => i.id === card3.id)!;
      target.revision += 5;
    }, BG);
    releaseExec2.resolve();
    await expect(conflictConfirm).rejects.toMatchObject({ status: 409, code: "assistant_action_reconcile_required" });
    const postConflictItem = (await harness.snapshot(AssistantDoc, BG))!.items.find((i) => i.id === card3.id);
    expect(postConflictItem?.pendingAction?.executionState).toBe("unknown");
    expect(postConflictItem?.pendingAction?.lastError).toContain("核对目标应用");
    expect((await harness.snapshot(DeliveryReceiptDoc, intent!.key, BG))?.continuation).toMatchObject({ outcome: "reconcile_required", executed: true });
  });

  it("Counterexamples #4 & #9 (B4): maps [COORDINATOR_OK] to silent_decided with zero fallback noise, splits Requested vs Unrequested failures, and recovers pre-publish crashes idempotently", async () => {
    const modelQueue: Array<() => ReturnType<typeof txt>> = [];
    const faux = fauxProvider({ provider: "openai", models: [{ id: "faux-b4" }] });
    faux.setResponses(Array.from({ length: 16 }, () => () => (modelQueue.shift() ?? (() => txt("[COORDINATOR_OK]")))()));
    const models = createModels();
    models.setProvider(faux.provider);

    const { hub } = await createHubFixture({
      quietHours: false,
      prefix: "kulo-p0c-b4-", models, modelId: "faux-b4",
      config: { model: { defaultProvider: "openai", defaultModel: "faux-b4", baseUrl: "http://127.0.0.1:9/v1" } },
    });
    await hub.configureAssistantNotifications({ enabled: true });
    await configureFauxBackground(hub, "openai", "faux-b4");
    const reqRule: P.AssistantWatchRule = {
      id: "wr_b4_boss", label: "老板重要提醒", status: "active", mode: "continuous",
      apps: ["lark"], createdAt: 1_000, updatedAt: 1_000, triggerCount: 0,
    };
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.lark = { enabled: true, selectedProfiles: ["default"] };
      doc.watchRules = [structuredClone(reqRule)];
    }, BG);

    const notifications: P.MainSessionNotificationEvent[] = [];
    registerCleanup(hub.subscribe({ onNotification: (n) => notifications.push(n) }));
    const now = Date.now();
    const makeWake = (n: number, sitId: string, sender: string, title: string, summary: string, matchedRules: P.AssistantWatchRule[], receiptKeys?: string[]) => ({
      situationId: sitId, situationKey: `lark:default:${sitId}`, title, summary, matchedRules,
      requested: matchedRules.length > 0 || undefined, receiptKeys, isCritical: false, priorUpdatedAt: 0,
      digest: {
        id: n, createdAt: now + n * 1_000, appId: "lark:default", appLabel: "飞书",
        category: "work" as const, disposition: "notify_brain" as const, urgency: "high" as const,
        digest: summary, eventIds: [n], situationKey: `lark:default:${sitId}`,
      },
      events: [makeAssistantEvent({ appId: "lark:default", appLabel: "飞书", sender, title: sender, body: summary, occurredAt: now + n * 1_000 })],
    });

    // 1) [COORDINATOR_OK] on a Requested wake -> silent_decided, 0 fallback noise notifications!
    modelQueue.push(() => txt("[COORDINATOR_OK]"));
    const w1 = await hub.assistantProactiveWake.executeWake(makeWake(1, "sit_silent", "王总", "周会纪要", "周会纪要已归档", [reqRule], ["rcpt-silent-1"]));
    expect(w1.status).toBe("woken");
    const wakeId1 = (w1 as { wakeId: string }).wakeId;
    await waitFor(async () => {
      const rec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records?.[proactiveDeliveryKey(wakeId1, "root", 1)];
      return rec?.reviewOutcome === "silent_decided" ? rec : undefined;
    }, 5_000);
    await sleep(80);
    expect(notifications).toHaveLength(0);
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-silent-1", BG))?.phase).toBe("complete");

    // 2) Unrequested wake empty output -> reviewOutcome="failed", deliveryStatus="failed", 0 blind fallback noise!
    modelQueue.push(() => txt("   "));
    const w2 = await hub.assistantProactiveWake.executeWake(makeWake(2, "sit_unreq_fail", "小李", "团建投票", "周五聚餐选餐厅", []));
    expect(w2.status).toBe("woken");
    const wakeId2 = (w2 as { wakeId: string }).wakeId;
    const rec2 = await waitFor(async () => {
      const rec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records?.[proactiveDeliveryKey(wakeId2, "root", 1)];
      return rec?.reviewOutcome === "failed" ? rec : undefined;
    }, 5_000);
    expect(rec2).toMatchObject({ track: "unrequested", reviewOutcome: "failed", deliveryStatus: "failed", outcomeReason: "empty_output" });
    expect(notifications).toHaveLength(0);

    // 3) Requested wake empty output -> controlled deterministic compensation fires, never swallowing user-requested reminder!
    modelQueue.push(() => txt(""));
    const w3 = await hub.assistantProactiveWake.executeWake(makeWake(3, "sit_req_fail", "法务总监", "融资协议终审", "请今晚前确认签字页", [reqRule], ["rcpt-req-fail-3"]));
    expect(w3.status).toBe("woken");
    const wakeId3 = (w3 as { wakeId: string }).wakeId;
    const rec3 = await waitFor(async () => {
      const rec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records?.[proactiveDeliveryKey(wakeId3, "root", 1)];
      return rec?.deliveryStatus === "published" ? rec : undefined;
    }, 5_000);
    expect(rec3).toMatchObject({ track: "requested", reviewOutcome: "failed", deliveryStatus: "published", outcomeReason: "empty_output" });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ kind: "assistant_alert", topicId: "root" });
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-req-fail-3", BG))?.phase).toBe("complete");

    // 4) Pre-publish crash simulation (`phase: "admitted"`, `deliveryStatus: "owed"`) -> reconcile recovers ONCE, replay is idempotent!
    notifications.length = 0;
    const crashWakeId = "wake-crash-recover-1", rootConvId = Number(hub.rootConversation.id);
    await hub.harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
      expect(await admitEventReceipts(tx, ["rcpt-crash-1"], now + 10_000, {
        wakeId: crashWakeId, target: "root", generation: 1, ruleIds: [reqRule.id],
      })).toBe(true);
      await admitProactiveDeliveryInTx(tx, {
        wakeId: crashWakeId, target: "root", conversationId: rootConvId, generation: 1, track: "requested",
        situationId: "sit_crash_req", situationKey: "lark:default:sit_crash_req", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "崩溃恢复提醒", summary: "重启前未完成交付的必达提醒", ruleIds: [reqRule.id], receiptKeys: ["rcpt-crash-1"],
        requestId: `kulo:assistant-wake:${crashWakeId}`, createdAt: now + 10_000, updatedAt: now + 10_000,
      });
    }, BG);
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-crash-1", BG))?.phase).toBe("admitted");

    expect(await hub.assistantProactiveWake.reconcilePendingDeliveries(BG)).toBe(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.summary).toContain("崩溃恢复提醒");
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-crash-1", BG))?.phase).toBe("complete");
    expect((await hub.harness.snapshot(AssistantDoc, BG))?.items.some((i) => i.situationId === "sit_crash_req")).toBe(true);

    expect(await hub.assistantProactiveWake.reconcilePendingDeliveries(BG)).toBe(0);
    expect(notifications).toHaveLength(1);
  });

  it("Counterexample #10 (B5): recalls published items across Built-in API, External ACP/Pi, and Engine Handover without skipping concurrent user input or leaking private attach_next", async () => {
    const fx = await openDualBrainHub({
      enableMainBrain: false,
      onApiTurn: (req, idx) => {
        const serialized = JSON.stringify(req.messages);
        if (serialized.includes("交接前第二条：核心数据库主从切换窗口定于周日凌晨2点")) {
          return txt(`api-handover-recalled-${idx}: 核心数据库主从切换窗口定于周日凌晨2点`);
        }
        if (serialized.includes("法务合同第7条违约金上限需改回5%")) {
          return txt(`api-recalled-item2-${idx}: 法务合同第7条违约金上限需改回5%`);
        }
        return txt(`api-ok-${idx}`);
      },
      onAcpTurn: (turn) => {
        if (turn.promptText.includes("[KULO_ASSISTANT_WAKE]")) {
          turn.emitText("[COORDINATOR_OK]");
        } else if (turn.promptText.trimEnd().split("\n").at(-1)?.includes("刚才你说的第二条")) {
          turn.emitText(
            turn.promptText.includes("晨报第二条：服务器证书将在3天后到期")
              ? "acp-recalled-item2: 服务器证书将在3天后到期"
              : turn.promptText.includes("法务合同第7条违约金上限需改回5%")
                ? "acp-handover-recalled: 法务合同第7条违约金上限需改回5%"
                : "acp-missed",
          );
        } else {
          turn.emitText("acp-normal-ok");
        }
        turn.finish("end_turn");
      },
    });
    const { hub, acp, seenApiRequests, setAcpEnabled, waitReply } = fx;
    const rootConv = hub.rootConversation, rootCid = Number(rootConv.id);

    // --- Path A: Built-in `pi-durable` API Main Brain + Private `attach_next` isolation ---
    await enqueuePrivateAttachNext(hub.harness, {
      id: "attnext-api-1", conversationId: rootCid, topicId: "root", projectScope: null,
      summary: "顺带跟进：昨天张总提到的发票抬头已核对无误", createdAt: Date.now(),
    }, BG);

    const preEntries = (await rootConv.entries({ order: "ascending" }, 50, undefined, BG)).items;
    expect(preEntries.some((e) => ContentPublicationEntry.is(e))).toBe(false);
    expect((await hub.getTopicView("root", BG)).messages).toHaveLength(0);
    expect(preEntries.map((e) => extractEntryTextAndRole(e)).filter(Boolean)).toEqual([]);

    await appendQueuedUserEntry(rootConv, "顺便帮我记一下周五下午三点架构评审", "req-api-user-41");
    await appendPublication(rootConv, "【早间交付简报】\n1. 预算审批已通过\n2. 法务合同第7条违约金上限需改回5%\n3. 下周二前完成盖章", "pub-api-42");

    await hub.sendUserMessage("刚才你说的第二条具体是什么？", { requestId: "req-api-ask-item2" }, BG);
    await waitReply("api-recalled-item2-1");
    const apiReq1 = JSON.stringify(seenApiRequests.at(-1)!.messages);
    expect(apiReq1).toContain("顺便帮我记一下周五下午三点架构评审");
    expect(apiReq1).toContain("<kulo_delivered_publications>");
    expect(apiReq1).toContain("2. 法务合同第7条违约金上限需改回5%");
    expect(apiReq1).toContain("<kulo_attached_notes>");
    expect(apiReq1).toContain("昨天张总提到的发票抬头已核对无误");
    const projection = await hub.harness.snapshot(TurnContextDoc, rootConv.id, BG);
    expect(JSON.stringify(projection)).not.toContain("昨天张总提到的发票抬头已核对无误");

    await hub.sendUserMessage("好的收到", { requestId: "req-api-next" }, BG);
    await waitReply("api-recalled-item2-2");
    expect(JSON.stringify(seenApiRequests.at(-1)!.messages)).not.toContain("昨天张总提到的发票抬头已核对无误");

    // --- Path C1: Built-in API -> External ACP Handover ---
    await setAcpEnabled(true);
    const rootBeforeAcp = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics.root!;
    await hub.patchTopic("root", {
      assistant: {
        mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", clientId: "antigravity:local", thinkingLevel: "medium" },
        defaultModel: "", thinkingLevel: "medium",
      },
      expectedConversationId: rootCid, expectedAssistantRevision: rootBeforeAcp.assistantRevision ?? 0,
    }, BG);
    await hub.sendUserMessage("刚才你说的第二条在切到外置主脑后还记得吗？", { requestId: "req-handover-to-acp" }, BG);
    await waitReply("acp-handover-recalled");
    expect(acp.seenPrompts[0]).toContain("[Kulo（已交付）]");
    expect(acp.seenPrompts[0]).toContain("2. 法务合同第7条违约金上限需改回5%");

    // --- Path B: External `agy acp` / `pi` Main Brain + Strict Foreground Cursor vs Publication Separation ---
    const baselineSyncedCursor = (await hub.harness.snapshot(MainBrainStateDoc, BG))!.sessions![String(rootCid)]!.syncedThroughEntryId!;
    const user41Id = await appendQueuedUserEntry(rootConv, "未消费用户消息41：帮我查下明天去上海的高铁", "req-acp-user-41");
    expect(user41Id).toBeGreaterThan(baselineSyncedCursor);

    const wakeOut = await hub.assistantProactiveWake.executeWake({
      situationId: "sit_b5_wake", situationKey: "lark:default:sit_b5_wake", title: "后台唤醒检查",
      summary: "测试唤醒不推高前台用户游标", matchedRules: [], isCritical: false, priorUpdatedAt: 0,
      digest: {
        id: 501, createdAt: Date.now(), appId: "lark:default", appLabel: "飞书",
        category: "work", disposition: "notify_brain", urgency: "high",
        digest: "测试唤醒不推高前台用户游标", eventIds: [501], situationKey: "lark:default:sit_b5_wake",
      },
      events: [makeAssistantEvent({ appId: "lark:default", appLabel: "飞书", sender: "系统", title: "系统", body: "ping", occurredAt: Date.now() })],
    });
    expect(wakeOut.status).toBe("woken");
    await waitFor(async () => (acp.seenPrompts.length >= 2 ? true : undefined), 5_000);
    await sleep(60);

    const pub42Id = await appendPublication(
      rootConv,
      "【运维巡检交付】\n1. 晨报第一条：备份正常\n2. 晨报第二条：服务器证书将在3天后到期\n3. 晨报第三条：磁盘余量充足",
      "pub-acp-42",
    );
    await enqueuePrivateAttachNext(hub.harness, {
      id: "attnext-acp-1", conversationId: rootCid, topicId: "root", projectScope: null,
      summary: "顺带提示：下午三点运维窗口已锁定", createdAt: Date.now(),
    }, BG);

    const bindAfterWake = (await hub.harness.snapshot(MainBrainStateDoc, BG))?.sessions?.[String(rootCid)];
    expect(bindAfterWake?.syncedThroughEntryId).toBe(baselineSyncedCursor);
    expect(bindAfterWake?.syncedThroughEntryId).toBeLessThan(user41Id);

    await hub.sendUserMessage("刚才你说的第二条怎么处理？", { requestId: "req-acp-ask-item2" }, BG);
    await waitReply("acp-recalled-item2");
    const askPrompt = acp.seenPrompts.at(-1)!;
    expect(askPrompt).toContain("未消费用户消息41：帮我查下明天去上海的高铁");
    expect(askPrompt).toContain("2. 晨报第二条：服务器证书将在3天后到期");
    expect(askPrompt).toContain("下午三点运维窗口已锁定");

    const bindAfterForeground = (await hub.harness.snapshot(MainBrainStateDoc, BG))?.sessions?.[String(rootCid)];
    expect(bindAfterForeground?.syncedThroughEntryId).toBeGreaterThan(pub42Id);
    expect(bindAfterForeground?.consumedPublicationRefs).toContain(publicationRef(rootCid, pub42Id));

    await hub.sendUserMessage("继续下一步", { requestId: "req-acp-after-sync" }, BG);
    await waitReply("acp-normal-ok");
    const nextPrompt = acp.seenPrompts.at(-1)!;
    expect(nextPrompt).not.toContain("未消费用户消息41：帮我查下明天去上海的高铁");
    expect(nextPrompt).not.toContain("2. 晨报第二条：服务器证书将在3天后到期");
    expect(nextPrompt).not.toContain("下午三点运维窗口已锁定");

    // --- Path C2: External ACP -> Built-in API Handover (`topic-api-handover.ts` writes `kulo.topic.handover`) ---
    await appendPublication(
      rootConv,
      "【迁移交接清单】\n1. 交接前第一条：配置冻结\n2. 交接前第二条：核心数据库主从切换窗口定于周日凌晨2点\n3. 交接前第三条：灰度验证",
      "pub-root-handover",
    );
    await setAcpEnabled(false);
    const rootBeforeApiSwitch = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics.root!;
    await hub.patchTopic("root", {
      assistant: { defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "medium" },
      expectedConversationId: rootCid, expectedAssistantRevision: rootBeforeApiSwitch.assistantRevision ?? 0,
    }, BG);

    await hub.sendUserMessage("切回内置模型后，刚才你说的第二条是什么时间？", { requestId: "req-root-api-after-handover" }, BG);
    await waitReply("api-handover-recalled");
    const handoverApiMessages = JSON.stringify(seenApiRequests.at(-1)!.messages);
    expect(handoverApiMessages).toContain("<kulo_conversation_sync>");
    expect(handoverApiMessages).toContain("2. 交接前第二条：核心数据库主从切换窗口定于周日凌晨2点");
  });

  it("Gate 1 MF-04, MF-05 & #56 B1/B4: filters 250 cross-chat outgoing messages in SQL, handles negation & A->reply->B per-message, prevents group fragmentation, rechecks wake_chat, and blocks Coordinator rule/account escalation", async () => {
    const ledger = reg(new AssistantLedger({ stateDir: useTempDir("kulo-gate1-mf04-") }));
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
    registerCleanup(() => harness.close(BG));

    let ruleGrpA!: P.AssistantWatchRule;
    let detRule!: P.AssistantWatchRule;
    await harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.enabled = true;
      doc.lark = { enabled: true, selectedProfiles: ["default", "enterprise"] };
      ruleGrpA = createWatchRuleInDoc(doc, {
        label: "A群专属一次性规则", mode: "once", apps: ["lark:default"],
        chatIds: ["oc_grp_a"], condition: "涉及排期变更时提醒",
      }, 1_000);
      detRule = createWatchRuleInDoc(doc, {
        label: "停机关键词必达", mode: "continuous", apps: ["lark:default"],
        keywords: ["紧急停机演练"],
      }, 1_000);
      setQuietHoursInDoc(doc, { enabled: true, start: "00:00", end: "23:59", timezone: "UTC", mode: "strict", revision: 1 });
    }, BG);

    // 1) Negation & unfinished expressions MUST return `settled: false` ("报价没完成，附件明天补" / "材料未完成" / "尚未核实")
    expect(classifyOutgoingReplyIntent("报价没完成，附件明天补")).toBe("promise");
    expect(classifyOutgoingReplyIntent("报价还没完成")).toBe("promise");
    expect(classifyOutgoingReplyIntent("数据尚未核实")).toBe("promise");
    expect(classifyOutgoingReplyIntent("附件未完成")).toBe("promise");

    const baseTs = Date.now();
    // 2) 250 cross-chat outgoing messages MUST NOT drown out the target chat's outgoing reply!
    const ask250 = await ingestLark(ledger, "b-250-in", [
      imEvent("om_250_ask", "oc_target_250", "赵总", "合同终稿发了吗？", baseTs, {
        sender: "赵总", messageMeta: { chatId: "oc_target_250", chatType: "p2p", messageId: "om_250_ask" },
      }),
    ], baseTs);
    const noise250 = Array.from({ length: 250 }, (_, idx) =>
      imEvent(`om_noise_${idx}`, `oc_other_${idx}`, `同事${idx}`, `其他群外发回复 ${idx}`, baseTs + 10 + idx, {
        direction: "outgoing",
        messageMeta: { chatId: `oc_other_${idx}`, chatType: "p2p", messageId: `om_noise_${idx}` },
      }));
    await ingestLark(ledger, "b-250-noise", noise250, baseTs + 500);
    await ingestLark(ledger, "b-250-neg", [
      imEvent("om_250_neg_out", "oc_target_250", "赵总", "报价没完成，附件明天补", baseTs + 600, {
        direction: "outgoing",
        messageMeta: { chatId: "oc_target_250", chatType: "p2p", messageId: "om_250_neg_out" },
      }),
    ], baseTs + 600);
    const negRes = await ledger.inspectOutgoingResolution({ events: ask250.inserted });
    expect([negRes.replied, negRes.settled]).toEqual([true, false]);

    await ingestLark(ledger, "b-250-done", [
      imEvent("om_250_done_out", "oc_target_250", "赵总", "已经发了", baseTs + 800, {
        direction: "outgoing",
        messageMeta: { chatId: "oc_target_250", chatType: "p2p", messageId: "om_250_done_out" },
      }),
    ], baseTs + 800);
    const doneRes = await ledger.inspectOutgoingResolution({ events: ask250.inserted });
    expect([doneRes.replied, doneRes.settled]).toEqual([true, true]);

    // 3) Same coalesce window "来问 A -> 本人回 A -> 再来问 B" MUST NOT mark B as settled!
    const arbBatch = await ingestLark(ledger, "b-arb", [
      imEvent("om_ask_a", "oc_p2p_arb", "孙经理", "A问题：接口文档在哪？", baseTs + 1_000, {
        sender: "孙经理", messageMeta: { chatId: "oc_p2p_arb", chatType: "p2p", messageId: "om_ask_a", messagePosition: "10" },
      }),
      imEvent("om_rep_a", "oc_p2p_arb", "孙经理", "已经发了", baseTs + 1_200, {
        direction: "outgoing", messageMeta: { chatId: "oc_p2p_arb", chatType: "p2p", messageId: "om_rep_a", messagePosition: "11" },
      }),
      imEvent("om_ask_b", "oc_p2p_arb", "孙经理", "B问题：那压测报告今天能出吗？", baseTs + 1_400, {
        sender: "孙经理", messageMeta: { chatId: "oc_p2p_arb", chatType: "p2p", messageId: "om_ask_b", messagePosition: "12" },
      }),
    ], baseTs + 1_500);
    const arbCheck = await ledger.inspectOutgoingResolution({
      events: arbBatch.inserted.filter((e) => e.direction !== "outgoing"),
    });
    expect([arbCheck.replied, arbCheck.settled]).toEqual([false, false]);

    // 4) `#56` B1: Plain group messages without threadId/replyToMessageId keep a conversation-level situationKey (no fragmentation)
    const plain1 = makeAssistantEvent({
      appId: "lark:default", appLabel: "飞书", title: "研发大群", body: "第一条群消息",
      messageMeta: { chatId: "oc_plain_grp", chatType: "group", messageId: "om_pg_1" },
    });
    const plain2 = makeAssistantEvent({
      appId: "lark:default", appLabel: "飞书", title: "研发大群", body: "第二条群消息",
      messageMeta: { chatId: "oc_plain_grp", chatType: "group", messageId: "om_pg_2" },
    });
    expect(deriveMatterSituationKey(plain1, [plain1])).toBe("lark:default:oc_plain_grp");
    expect(deriveMatterSituationKey(plain2, [plain2])).toBe("lark:default:oc_plain_grp");
    expect(buildAssistantMatterIdentity([plain1])?.messageId).toBe("om_pg_1");

    // 5) MF-05 + wake_chat pre-wake outgoing recheck + `#56` B4 mandatory rule exemption
    const wakeCalls: string[] = [];
    const wakeMidGate = createDeferred(), wakeMidStarted = createDeferred();
    let entCardId = "";
    await harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      entCardId = upsertAssistantCardInDoc(doc, {
        situationId: situationIdFromKey("lark:enterprise:oc_ent_1"),
        situationKey: "lark:enterprise:oc_ent_1", kind: "alert",
        sourceApp: "lark:enterprise", sourceLabel: "飞书企业号",
        matterIdentity: { accountKey: "lark:enterprise", chatId: "oc_ent_1" },
        title: "企业号独立提醒", summary: "跨账号受保护提醒", now: baseTs,
      }).id;
    }, BG);

    let coordActionMode: "hijack_rule" | "cross_account_resolve" | "slow_wake" = "hijack_rule";
    const ambientModel = {
      completeZeroToolJson: vi.fn(async (req: { systemPrompt: string; userContent: string }) => {
        if (!req.systemPrompt.includes("Kulo coordinator")) {
          return JSON.stringify({
            digest: "普通群消息", category: "work", disposition: "notify_brain",
            urgency: "high", situationKey: "lark:default:oc_grp_b", title: "普通群消息", suggested: "verify",
          });
        }
        if (coordActionMode === "hijack_rule") {
          return JSON.stringify({
            action: "wake_chat", kind: "alert", title: "越权唤醒尝试",
            summary: "试图盗用A群规则穿透免打扰", matchedRuleIds: [ruleGrpA.id],
          });
        }
        if (coordActionMode === "cross_account_resolve") {
          return JSON.stringify({ action: "resolve_item", itemId: entCardId });
        }
        wakeMidStarted.resolve();
        await wakeMidGate.promise;
        return JSON.stringify({ action: "wake_chat", kind: "alert", title: "慢推理唤醒", summary: "慢推理唤醒" });
      }),
    };

    const coord = reg(new AssistantCoordinator({
      harness, ledger, ambientModel: ambientModel as never, agentName: () => "Kulo", envDisplayName: () => "MacBook",
      isForegroundBusy: () => false, canMutateState: () => true, redact: idFn,
      executeProactiveWake: async (i) => {
        wakeCalls.push(i.title);
        return { status: "woken", topicId: "root", wakeId: `w-${wakeCalls.length}` };
      },
      createDetachedOrchestratorConversation: async () => ({ id: 905 as ConversationId }),
      onItemsChanged: () => {}, onTopicsChanged: () => {},
    }));
    const sorter = reg(new AssistantSorter({
      ledger, ambientModel: ambientModel as never, redact: idFn, coalesceWindowMs: 5, maxCoalesceMs: 15,
      getWatchConfig: async () => {
        const s = await harness.snapshot(AssistantDoc, BG);
        return { rules: s?.watchRules ?? [], quietHours: s?.quietHours };
      },
      onNotifyBrain: (esc) => coord.enqueueEscalation(esc),
    }));

    // Direct escalation on Group B where Coordinator tries to hijack Group A's once-rule `ruleGrpA`:
    // Strict hours apply to every watch rule, including a real authorized match.
    const grpBEv = (await ingestLark(ledger, "b-grpb-hijack", [
      imEvent("om_grpb_1", "oc_grp_b", "B群", "晚上一起吃饭", baseTs + 2_000, {
        sender: "小张", messageMeta: { chatId: "oc_grp_b", chatType: "group", messageId: "om_grpb_1" },
      }),
    ], baseTs + 2_000)).inserted;
    coord.enqueueEscalation({
      digest: {
        id: "dig-grpb", createdAt: baseTs + 2_000, appId: "lark:default", appLabel: "飞书",
        category: "message", disposition: "notify_brain", urgency: "high",
        digest: "晚上一起吃饭", eventIds: grpBEv.map((e) => e.id), situationKey: "lark:default:oc_grp_b",
      },
      events: grpBEv,
    });
    await coord.waitIdle();
    expect(wakeCalls).toEqual([]);
    const ruleAfterHijack = (await harness.snapshot(AssistantDoc, BG))!.watchRules!.find((r) => r.id === ruleGrpA.id)!;
    expect([ruleAfterHijack.status, ruleAfterHijack.triggerCount ?? 0]).toEqual(["active", 0]);

    // Cross-account resolve_item attempt (`lark:default` trying to resolve `lark:enterprise` card) MUST be blocked!
    coordActionMode = "cross_account_resolve";
    coord.enqueueEscalation({
      digest: {
        id: "dig-xacc-res", createdAt: baseTs + 2_500, appId: "lark:default", appLabel: "飞书",
        category: "work", disposition: "notify_brain", urgency: "high",
        digest: "跨账号核销尝试", eventIds: grpBEv.map((e) => e.id), situationKey: "lark:default:oc_grp_b",
      },
      events: grpBEv,
    });
    await coord.waitIdle();
    expect((await harness.snapshot(AssistantDoc, BG))!.items.some((i) => i.id === entCardId)).toBe(true);

    // `#56` B4: Deterministic mandatory watch rule (`紧急停机演练`) MUST NOT be swallowed by `suppressSettledReply`!
    const detBatch = await ingestLark(ledger, "b-det-exempt", [
      imEvent("om_det_in", "oc_det_p2p", "运维长", "今晚执行紧急停机演练", baseTs + 3_000, {
        sender: "运维长", messageMeta: { chatId: "oc_det_p2p", chatType: "p2p", messageId: "om_det_in" },
      }),
      imEvent("om_det_out", "oc_det_p2p", "运维长", "收到", baseTs + 3_100, {
        direction: "outgoing", messageMeta: { chatId: "oc_det_p2p", chatType: "p2p", messageId: "om_det_out" },
      }),
    ], baseTs + 3_200);
    sorter.enqueue(detBatch.inserted);
    await sleep(30);
    await sorter.flushAll();
    await coord.waitIdle();
    expect((await harness.snapshot(AssistantDoc, BG))!.items.some((i) => i.situationId === situationIdFromKey("lark:default:oc_det_p2p"))).toBe(true);
    expect(detRule.id).toBeTruthy();

    // Disable quiet hours and verify `wake_chat` branch performs pre-wake live outgoing reply recheck after slow Coordinator inference!
    await harness.commit(async (tx) => {
      setQuietHoursInDoc(await tx.doc(AssistantDoc), { enabled: false });
    }, BG);
    coordActionMode = "slow_wake";
    const slowWakeIn = (await ingestLark(ledger, "b-slow-wake-in", [
      imEvent("om_sw_1", "oc_slow_wake", "刘总", "预算批复了吗？", baseTs + 4_000, {
        sender: "刘总", messageMeta: { chatId: "oc_slow_wake", chatType: "p2p", messageId: "om_sw_1" },
      }),
    ], baseTs + 4_000)).inserted;
    coord.enqueueEscalation({
      digest: {
        id: "dig-slow-wake", createdAt: baseTs + 4_000, appId: "lark:default", appLabel: "飞书",
        category: "work", disposition: "notify_brain", urgency: "high",
        digest: "预算批复了吗？", eventIds: slowWakeIn.map((e) => e.id), situationKey: "lark:default:oc_slow_wake",
      },
      events: slowWakeIn,
    });
    await wakeMidStarted.promise;
    await ingestLark(ledger, "b-slow-wake-out", [
      imEvent("om_sw_out", "oc_slow_wake", "刘总", "已经批复完毕了", baseTs + 4_200, {
        direction: "outgoing", messageMeta: { chatId: "oc_slow_wake", chatType: "p2p", messageId: "om_sw_out" },
      }),
    ], baseTs + 4_200);
    wakeMidGate.resolve();
    await coord.waitIdle();
    expect(wakeCalls).toEqual([]);
  });

  it("Gate 1 MF-09, MF-10 & #56 B2/B3/B5: enforces strict wake attribution, revokes deleted rules/rotated sessions on recovery, settles receipts, runs 2-phase notifications, and avoids in-flight duplicate alerts", async () => {
    let delayNextMs = 0;
    const modelQueue: Array<() => ReturnType<typeof txt>> = [];
    const faux = fauxProvider({ provider: "openai", models: [{ id: "faux-g1-wake" }] });
    faux.setResponses(Array.from({ length: 16 }, () => async () => {
      if (delayNextMs > 0) {
        const ms = delayNextMs;
        delayNextMs = 0;
        await sleep(ms);
      }
      return (modelQueue.shift() ?? (() => txt("[COORDINATOR_OK]")))();
    }));
    const models = createModels();
    models.setProvider(faux.provider);

    const { hub } = await createHubFixture({
      quietHours: false,
      prefix: "kulo-gate1-mf09-", models, modelId: "faux-g1-wake",
      config: { model: { defaultProvider: "openai", defaultModel: "faux-g1-wake", baseUrl: "http://127.0.0.1:9/v1" } },
    });
    await hub.configureAssistantNotifications({ enabled: true });
    await configureFauxBackground(hub, "openai", "faux-g1-wake");

    let liveRule!: P.AssistantWatchRule;
    let delRule!: P.AssistantWatchRule;
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.lark = { enabled: true, selectedProfiles: ["default"] };
      liveRule = createWatchRuleInDoc(doc, { label: "核心告警规则", mode: "continuous", apps: ["lark:default"], keywords: ["核心"] }, 1_000);
      delRule = createWatchRuleInDoc(doc, { label: "待删除规则", mode: "continuous", apps: ["lark:default"], keywords: ["临时"] }, 1_000);
    }, BG);

    const rootConv = hub.rootConversation, rootCid = Number(rootConv.id), now = Date.now();

    // 1) MF-09: Unattributed concurrent scheduled report (`ContentPublicationEntry` #42) MUST NOT be misclaimed as wake #41's outcome!
    const fakeWakeReqId = "kulo:assistant-wake:wake-unanswered-41";
    const wakeSub = await rootConv.submit({
      type: "write", requestId: fakeWakeReqId,
      entry: {
        kind: CoordinatorEventEntry.kind,
        data: { eventKind: "assistant_proactive_wake", wakeId: "wake-unanswered-41", situationId: "sit-41", createdAt: now },
        model: [{ role: "user", content: "[KULO_ASSISTANT_WAKE] test", timestamp: now }],
      } as never,
    }, BG);
    const wakeSettled = await wakeSub.wait(BG);
    const wake41EntryId = Number(wakeSettled.entry!);
    await appendPublication(rootConv, "【独立定时日报】并非本次 wake 产生的回复", "sched-unrelated-42", now + 10);

    const outcome41 = await inspectWakeTurnOutcome(hub.harness, {
      wakeId: "wake-unanswered-41", conversationId: rootCid, wakeEntryId: wake41EntryId,
      requestId: fakeWakeReqId, contextOnly: false,
    }, { timedOut: true });
    expect(outcome41.kind).toBe("uncertain");
    expect(outcome41.kind).not.toBe("published");

    // 2) `#56` B2: `preExistingOwed` + `silent_decided` / `wake_owner` MUST NOT leak in `listRecoverableProactiveDeliveries`!
    await hub.harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-pre-owed-silent", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_pre_owed", situationKey: "lark:default:sit_pre_owed", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "带既有承诺的唤醒", summary: "审议后静默", preExistingOwed: true, ruleIds: [liveRule.id],
        requestId: "kulo:assistant-wake:wake-pre-owed-silent", createdAt: now, updatedAt: now,
      });
      await settleProactiveDeliveryInTx(tx, proactiveDeliveryKey("wake-pre-owed-silent", "root", 1), {
        reviewOutcome: "silent_decided", now: now + 50,
      });
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-owner-handoff", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_wake_owner", situationKey: "lark:default:sit_wake_owner", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "转交负责人", summary: "转交后结清本轮审议", preExistingOwed: true, ruleIds: [liveRule.id],
        requestId: "kulo:assistant-wake:wake-owner-handoff", createdAt: now, updatedAt: now,
      });
      await settleProactiveDeliveryInTx(tx, proactiveDeliveryKey("wake-owner-handoff", "root", 1), {
        reviewOutcome: "prepared", disposition: "wake_owner", now: now + 60,
      });
    }, BG);
    const pdSnapB2 = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(pdSnapB2.records[proactiveDeliveryKey("wake-pre-owed-silent", "root", 1)]).toMatchObject({
      reviewOutcome: "silent_decided", deliveryStatus: "none", matterObligationPreserved: true,
    });
    expect(listRecoverableProactiveDeliveries(pdSnapB2)).toEqual([]);

    // 3) MF-10 & `#56` B3: Deleted rule OR rotated conversationId revokes boot recovery AND settles `admitted` receipts!
    const notifications: P.MainSessionNotificationEvent[] = [];
    let failNextEmit = false;
    const customWakeSvc = reg(new AssistantProactiveWakeService({
      harness: hub.harness, redact: idFn, agentName: () => "Kulo",
      canMutateState: () => true, isVoiceCallActive: () => false,
      queueChat: (_t, fn) => fn(),
      resolveWatchedTopic: async (topicId) => ({ topicId, conversation: rootConv }),
      resumeIfNotRecovering: () => hub.harness.resume(),
      onItemsChanged: () => {}, onTopicsChanged: () => {},
      emitNotification: (ev) => {
        if (failNextEmit) {
          failNextEmit = false;
          throw new Error("simulated_crash_before_notification_delivery");
        }
        notifications.push(ev);
      },
      fallbackTimeoutMs: 35,
    }));

    await hub.harness.commit(async (tx) => {
      expect(await admitEventReceipts(tx, ["rcpt-del-rule"], now + 100, {
        wakeId: "wake-del-rule", target: "root", generation: 1, ruleIds: [delRule.id],
      })).toBe(true);
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-del-rule", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_del_rule", situationKey: "lark:default:sit_del_rule", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "已删规则提醒", summary: "重启前规则已删除", ruleIds: [delRule.id], receiptKeys: ["rcpt-del-rule"],
        requestId: "kulo:assistant-wake:wake-del-rule", createdAt: now + 100, updatedAt: now + 100,
      });
      // Delete rule BEFORE crash recovery runs!
      expect(deleteWatchRuleInDoc(await tx.doc(AssistantDoc), delRule.id)).toBe(true);

      // Also admit a record bound to a stale conversationId (simulating root rotation 2 -> 7 before recovery)
      expect(await admitEventReceipts(tx, ["rcpt-rot-conv"], now + 110, {
        wakeId: "wake-rot-conv", target: "root", generation: 1, ruleIds: [liveRule.id],
      })).toBe(true);
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-rot-conv", target: "root", conversationId: rootCid + 999, generation: 1, track: "requested",
        situationId: "sit_rot_conv", situationKey: "lark:default:sit_rot_conv", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "旧会话提醒", summary: "会话已轮换", ruleIds: [liveRule.id], receiptKeys: ["rcpt-rot-conv"],
        requestId: "kulo:assistant-wake:wake-rot-conv", createdAt: now + 110, updatedAt: now + 110,
      });
    }, BG);

    expect(await customWakeSvc.reconcilePendingDeliveries(BG)).toBe(2);
    expect(notifications).toHaveLength(0);
    const pdAfterRevoke = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(pdAfterRevoke.records[proactiveDeliveryKey("wake-del-rule", "root", 1)]).toMatchObject({
      reviewOutcome: "cancelled", deliveryStatus: "none", outcomeReason: "compensation_revoked",
    });
    expect(pdAfterRevoke.records[proactiveDeliveryKey("wake-rot-conv", "root", 1)]).toMatchObject({
      reviewOutcome: "cancelled", deliveryStatus: "none", outcomeReason: "target_or_source_inactive",
    });
    // Both receipts MUST be settled to `complete` (`#56` B3)!
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-del-rule", BG))?.phase).toBe("complete");
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-rot-conv", BG))?.phase).toBe("complete");
    expect((await hub.harness.snapshot(AssistantDoc, BG))?.items.some((i) => i.situationId === "sit_del_rule" || i.situationId === "sit_rot_conv")).toBe(false);

    // 4) MF-10 Two-phase idempotent notification (crash after Phase 1 commit before notification send, with `skipAssistantCard: true`)!
    await hub.harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-2phase-crash", target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_2phase", situationKey: "lark:default:sit_2phase", sourceApp: "lark:default", sourceLabel: "飞书",
        title: "两阶段幂等补发", summary: "提交后崩溃不丢通知", skipAssistantCard: true, ruleIds: [liveRule.id],
        requestId: "kulo:assistant-wake:wake-2phase-crash", createdAt: now + 200, updatedAt: now + 200,
      });
    }, BG);
    failNextEmit = true;
    expect(await customWakeSvc.reconcilePendingDeliveries(BG)).toBe(0);
    expect(failNextEmit).toBe(false);
    expect(notifications).toHaveLength(0);
    const midCrashSnap = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(midCrashSnap.records[proactiveDeliveryKey("wake-2phase-crash", "root", 1)]).toMatchObject({
      deliveryStatus: "owed", notificationPending: true,
    });
    expect(listRecoverableProactiveDeliveries(midCrashSnap).map((r) => r.wakeId)).toEqual(["wake-2phase-crash"]);

    expect(await customWakeSvc.reconcilePendingDeliveries(BG)).toBe(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.id).toBe("asst-wake-comp:wake-2phase-crash:1");
    const postRecoverSnap = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!;
    expect(postRecoverSnap.records[proactiveDeliveryKey("wake-2phase-crash", "root", 1)]).toMatchObject({
      deliveryStatus: "published",
    });
    expect(listRecoverableProactiveDeliveries(postRecoverSnap)).toEqual([]);

    // 5) `#56` B5: Slow `in_flight` Requested wake exceeding `fallbackTimeoutMs` (35ms) does NOT prematurely fire fallback compensation!
    notifications.length = 0;
    delayNextMs = 95;
    modelQueue.push(() => txt("慢回合正常提醒：请尽快批复核心工单"));
    const slowWake = await customWakeSvc.executeWake({
      situationId: "sit_slow_inflight", situationKey: "lark:default:sit_slow_inflight",
      title: "核心慢回合", summary: "核心慢回合摘要", matchedRules: [liveRule], requested: true,
      isCritical: false, priorUpdatedAt: 0,
      digest: {
        id: "dig-slow-if", createdAt: now + 500, appId: "lark:default", appLabel: "飞书",
        category: "work", disposition: "notify_brain", urgency: "high",
        digest: "核心慢回合摘要", eventIds: ["ev-slow-if"], situationKey: "lark:default:sit_slow_inflight",
      },
      events: [makeAssistantEvent({ appId: "lark:default", appLabel: "飞书", sender: "总监", title: "总监", body: "核心告警", occurredAt: now + 500 })],
    });
    expect(slowWake.status).toBe("woken");
    const slowWakeId = (slowWake as { wakeId: string }).wakeId;
    await sleep(50);
    // At 50ms (> fallbackTimeoutMs=35ms), turn is still `placed` in flight -> 0 premature compensation notifications!
    expect(notifications).toHaveLength(0);
    await waitFor(async () => {
      const rec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records?.[proactiveDeliveryKey(slowWakeId, "root", 1)];
      return rec?.deliveryStatus === "published" && rec?.outcomeReason === "assistant_replied" ? rec : undefined;
    }, 5_000);
    expect(notifications).toHaveLength(0);
  });

  it("Gate 1 MF-11, MF-12, #56 N1 & Section 3.2: keeps toolCall/toolResult adjacent in multi-step tool loops, isolates post-clear memory-scoped publications, scopes attachNext, and prevents ACP/Pi cursor holes on 25 long pubs & concurrent steer", async () => {
    // 1) Unit guard on `findSafeTurnUserInsertionIndex` (`#56` N1) + `computeNextSyncedEntryId` / `computeNextConsumedPublications` (MF-11)
    expect(findSafeTurnUserInsertionIndex([
      { role: "user", content: "step1" },
      { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "kulo_status", arguments: {} }] },
      { role: "toolResult" },
    ])).toBe(0);
    expect(findSafeTurnUserInsertionIndex([
      { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "kulo_status", arguments: {} }] },
      { role: "toolResult" },
    ])).toBeNull();
    expect(computeNextSyncedEntryId({
      sameClient: true, prevSyncedThroughEntryId: 40, inputEntryIds: [67],
      fallbackInputEntryId: 41, highestReplayedEntryId: undefined, firstSkippedUserId: 41,
    })).toBe(40);
    expect(computeNextConsumedPublications({
      sameClient: true, conversationId: 1, inputEntryIds: [67],
      prevThroughEntryId: 40, replayedRefs: ["pub:1:42", "pub:1:43"],
      scannedThroughEntryId: 67, firstSkippedPublicationId: 44, wakeRefFn: wakeConsumptionRef,
    }).consumedPublicationThroughEntryId).toBe(43);

    // 2) Section 3.2 `selectPendingAttachNext`: unscoped note (`projectScope: undefined`) MUST NOT wildcard-inject into project-bound conversation!
    const unscopedDoc = {
      records: {},
      attachNext: {
        "1": [{ id: "att-unscoped", conversationId: 1, topicId: "root", summary: "全局无项目便签", createdAt: Date.now() }],
      },
    };
    expect(selectPendingAttachNext(unscopedDoc, 1, "proj-bound:grant-1", idFn).ids).toEqual([]);
    expect(selectPendingAttachNext(unscopedDoc, 1, null, idFn).ids).toEqual(["att-unscoped"]);

    // 3) End-to-end dual-brain verification:
    //    - Built-in multi-step parallel tool loop (`toolCall` + `toolResult` adjacency on Step 2, `#56` N1)
    //    - Aborted turn retains `attachNext` (Section 3.2)
    //    - Memory clear isolates pre-clear publications while allowing post-clear `publicationMemoryScopeInTx` publications (MF-12)
    //    - ACP/Pi 25 long publications never skip `#41` and replay remaining trimmed publications on next turn (MF-11)
    //    - ACP/Pi `#41` running while `#42` publication written + `#43` steer absorbed still replays `#42` on next turn (MF-11)
    const steerTurnStarted = createDeferred();
    let holdNextAcpTurn = false;
    let toolLoopStep = 0;
    let failNextApiForAbort = false;

    const fx = await openDualBrainHub({
      enableMainBrain: false,
      onApiTurn: (req, idx) => {
        if (failNextApiForAbort) {
          failNextApiForAbort = false;
          return txt("", { stopReason: "aborted", errorMessage: "simulated_mid_turn_abort" });
        }
        const lastMsg = req.messages.at(-1);
        if (toolLoopStep === 0 && JSON.stringify(req.messages).includes("请调用工具检查状态并顺带汇报")) {
          toolLoopStep = 1;
          return fauxAssistantMessage([
            fauxToolCall("kulo_status", {}, { id: "tc-par-1" }),
            fauxToolCall("kulo_status", {}, { id: "tc-par-2" }),
          ], { stopReason: "toolUse" });
        }
        if (toolLoopStep === 1 && lastMsg?.role === "toolResult") {
          toolLoopStep = 2;
          return txt("tool-loop-completed-cleanly");
        }
        const serialized = JSON.stringify(req.messages);
        if (serialized.includes("清理后新简报：新备份窗口改到周六")) {
          const leakedOld = serialized.includes("清理前旧简报：旧备份窗口定于周三");
          return txt(`post-clear-scope-ok:new=true:old=${String(leakedOld)}`);
        }
        return txt(`api-generic-${idx}`);
      },
      onAcpTurn: async (turn) => {
        if (holdNextAcpTurn && !turn.isSteer) {
          holdNextAcpTurn = false;
          steerTurnStarted.resolve();
          // Keep activePromptId open until the incoming ACP steer preempts it (`isSteer === true`).
          return;
        }
        if (turn.isSteer) {
          turn.emitText("acp-steered-41-43-done");
          turn.finish("end_turn");
          return;
        }
        turn.emitText(`acp-ok:${turn.promptText.includes("未消费41号消息") ? "has41" : "no41"}:${turn.promptText.includes("并发发布42：网关限流800QPS") ? "has42" : "no42"}`);
        turn.finish("end_turn");
      },
    });
    const { hub, acp, seenApiRequests, setAcpEnabled, waitReply } = fx;
    const rootConv = hub.rootConversation, rootCid = Number(rootConv.id);

    // 3A) Aborted/failed built-in API turn MUST NOT consume `attachNext` before a clean final answer commits!
    await enqueuePrivateAttachNext(hub.harness, {
      id: "att-survive-abort", conversationId: rootCid, topicId: "root", projectScope: null,
      summary: "中途取消不丢失的待办便签", createdAt: Date.now(),
    }, BG);
    await appendPublication(rootConv, "【工具循环前正式简报】集群健康度100%", "pub-before-tool-loop");

    failNextApiForAbort = true;
    await hub.sendUserMessage("先发一条中途失败中止的请求", { requestId: "req-abort-keep-attach" }, BG).catch(() => {});
    await waitFor(async () => (!(await hub.getTopicView("root", BG)).live.busy ? true : undefined), 5_000);
    const afterAbortAttach = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? [];
    expect(afterAbortAttach.map((x) => x.id)).toContain("att-survive-abort");

    // 3B) Multi-step parallel tool loop (`#56` N1): Step 2 request MUST keep `assistant(toolCall)` immediately adjacent to `toolResult`s!
    await hub.sendUserMessage("请调用工具检查状态并顺带汇报", { requestId: "req-tool-loop-n1" }, BG);
    await waitReply("tool-loop-completed-cleanly");
    const step2Messages = seenApiRequests.at(-1)!.messages;
    const tcAsstIdx = step2Messages.findIndex((m) =>
      m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => b.type === "toolCall" && b.id === "tc-par-1"));
    expect(tcAsstIdx).toBeGreaterThan(0);
    expect(step2Messages[tcAsstIdx + 1]?.role).toBe("toolResult");
    expect(step2Messages[tcAsstIdx + 2]?.role).toBe("toolResult");
    expect(JSON.stringify(step2Messages.slice(0, tcAsstIdx))).toContain("<kulo_delivered_publications>");
    expect(JSON.stringify(step2Messages.slice(0, tcAsstIdx))).toContain("中途取消不丢失的待办便签");
    // Now that Step 2's final answer committed to disk, `attachNext` IS consumed!
    expect((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? []).toEqual([]);

    // 3C) MF-12: Clear memory (`clearTargetEpoch` bump) -> pre-clear publication isolated, post-clear `publicationMemoryScopeInTx` publication recalled!
    await appendPublication(rootConv, "清理前旧简报：旧备份窗口定于周三", "pub-pre-clear");
    await hub.harness.commit(async (tx) => {
      const mem = await tx.doc(BuiltinMemoryDoc);
      mem.clearTargetEpoch = (mem.clearTargetEpoch ?? 0) + 1;
      mem.clearedAt = Date.now();
    }, BG);
    await hub.harness.commit(async (tx) => {
      const memScope = await publicationMemoryScopeInTx(tx);
      expect(typeof memScope).toBe("string");
      await tx.appendEntry(ContentPublicationEntry, rootConv.id, {
        data: {
          parts: [{ type: "markdown", partId: "pub-post-clear", text: "清理后新简报：新备份窗口改到周六" }],
          fallbackText: "清理后新简报：新备份窗口改到周六",
          createdAt: Date.now(),
          projectScope: null,
          memoryScope: memScope,
        } as unknown as ContentPublicationData & JsonObject,
      });
    }, BG);
    await hub.sendUserMessage("汇报一下最新备份窗口安排", { requestId: "req-post-clear-pub" }, BG);
    await waitReply("post-clear-scope-ok:new=true:old=false");

    // 3D) MF-11 Scenario 1: Switch to ACP, establish baseline cursor, write unconsumed `#41` + 25 long publications (`>24,000` chars) + `#67`!
    await setAcpEnabled(true);
    const rootBeforeAcp = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics.root!;
    await hub.patchTopic("root", {
      assistant: {
        mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", clientId: "antigravity:local", thinkingLevel: "medium" },
        defaultModel: "", thinkingLevel: "medium",
      },
      expectedConversationId: rootCid, expectedAssistantRevision: rootBeforeAcp.assistantRevision ?? 0,
    }, BG);
    await hub.sendUserMessage("建立外置会话基线游标", { requestId: "req-acp-base-40" }, BG);
    await waitReply("acp-ok:");

    const baseCursor = (await hub.harness.snapshot(MainBrainStateDoc, BG))!.sessions![String(rootCid)]!.syncedThroughEntryId!;
    const u41Id = await appendQueuedUserEntry(rootConv, "未消费41号消息：请务必保留这条关键用户指令", "req-u41-gap");
    expect(u41Id).toBeGreaterThan(baseCursor);

    const longPubIds: number[] = [];
    for (let i = 1; i <= 25; i++) {
      const longText = `【长简报#${String(i).padStart(2, "0")}】${"关键交付内容摘录与指标审计明细。".repeat(95)}`;
      longPubIds.push(await appendPublication(rootConv, longText, `pub-long-${i}`));
    }
    const lastLongPubId = longPubIds.at(-1)!;

    await hub.sendUserMessage("发送67号消息检查41号是否被挤掉", { requestId: "req-u67-after-25pubs" }, BG);
    await waitReply("acp-ok:has41:");
    const turn67Prompt = acp.seenPrompts.at(-1)!;
    expect(turn67Prompt).toContain("未消费41号消息：请务必保留这条关键用户指令");
    expect(turn67Prompt).toContain("【长简报#01】");
    expect(turn67Prompt).not.toContain("【长简报#25】");

    const bindAfter67 = (await hub.harness.snapshot(MainBrainStateDoc, BG))!.sessions![String(rootCid)]!;
    expect(bindAfter67.consumedPublicationThroughEntryId!).toBeLessThan(lastLongPubId);

    // Next foreground turn catches up the remaining trimmed publications (`..#25`) and advances publication cursor past `lastLongPubId`!
    await hub.sendUserMessage("继续同步剩余长简报", { requestId: "req-u68-catchup-pubs" }, BG);
    await waitFor(async () => (acp.seenPrompts.at(-1)?.includes("【长简报#25】") ? true : undefined), 6_000);
    await waitFor(async () => (!(await hub.getTopicView("root", BG)).live.busy ? true : undefined), 6_000);
    const bindAfter68 = (await hub.harness.snapshot(MainBrainStateDoc, BG))!.sessions![String(rootCid)]!;
    expect(bindAfter68.consumedPublicationThroughEntryId!).toBeGreaterThanOrEqual(lastLongPubId);

    // 3E) MF-11 Scenario 2: While `#41` is actively running, write publication `#42` and absorb steer `#43` (`syncedThroughEntryId` -> 43);
    //     next turn `#44` MUST independently scan and replay `#42`!
    holdNextAcpTurn = true;
    const turn41Promise = hub.sendUserMessage("开始执行耗时回合41", { requestId: "req-concurrent-41" }, BG);
    await steerTurnStarted.promise;

    const concurrentPub42Id = await appendPublication(rootConv, "并发发布42：网关限流800QPS", "pub-concurrent-42");
    const steer43Promise = hub.sendUserMessage("运行中补充steer消息43", { requestId: "req-steer-43", whenBusy: "steer" }, BG);
    await Promise.all([turn41Promise, steer43Promise]);
    await waitReply("acp-steered-41-43-done");

    const bindAfterSteer = (await hub.harness.snapshot(MainBrainStateDoc, BG))!.sessions![String(rootCid)]!;
    expect(bindAfterSteer.syncedThroughEntryId!).toBeGreaterThan(concurrentPub42Id);
    expect(bindAfterSteer.consumedPublicationThroughEntryId!).toBeLessThan(concurrentPub42Id);

    await hub.sendUserMessage("下一轮44询问并发交付结果", { requestId: "req-after-steer-44" }, BG);
    await waitReply("acp-ok:no41:has42");
    expect(acp.seenPrompts.at(-1)).toContain("并发发布42：网关限流800QPS");
    const bindAfter44 = (await hub.harness.snapshot(MainBrainStateDoc, BG))!.sessions![String(rootCid)]!;
    expect(bindAfter44.consumedPublicationThroughEntryId!).toBeGreaterThanOrEqual(concurrentPub42Id);
  });

  it("Gate 1 closure (MF-04/05, MF-09, MF-10, MF-11, MF-12 & 雷点 2): per-anchor group settlement, intervening-user wake lookup, deleted-event cancellation, 256-pub scan, empty-memory projectScope & attachNext CAS", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: false, respond: () => txt("ok") });
    const rootCid = Number(hub.rootConversation.id);
    const now = Date.now();

    // 1. MF-04/05: Aggregated group card (Quote A + Contract B) -> replying to A leaves B open, and model resolve_item cannot wipe B!
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.lark = { enabled: true, selectedProfiles: ["work"] };
      upsertAssistantCardInDoc(doc, {
        situationId: "sit_grp_ab", situationKey: "lark:work:oc_grp_ab", kind: "alert",
        sourceApp: "lark:work", sourceLabel: "飞书", title: "群内两件事：报价与合同", summary: "报价 A + 合同 B",
        matterIdentity: { accountKey: "lark:work", chatId: "oc_grp_ab", messageId: "om_quote_A", matterKey: "oc_grp_ab:msg:om_quote_A", sourceVersion: "v1" },
        incomingMessageIds: ["om_quote_A", "om_contract_B"],
        now,
      });
    }, BG);
    const outReplyA = makeAssistantEvent({
      driverId: "lark-cli", appId: "lark:work", appLabel: "飞书", direction: "outgoing",
      title: "群聊", body: "报价 A 已发", occurredAt: now + 1_000,
      messageMeta: { chatId: "oc_grp_ab", chatType: "group", messageId: "om_out_A", replyToMessageId: "om_quote_A" },
    });
    await hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply([outReplyA], BG);
    const afterReplyA = (await hub.harness.snapshot(AssistantDoc, BG))!;
    expect(afterReplyA.items.some((i) => i.situationId === "sit_grp_ab")).toBe(true);
    expect(afterReplyA.situations.sit_grp_ab?.incomingMessageIds).toEqual(["om_contract_B"]);
    // Coordinator model cannot resolve a multi-matter card or mismatched anchor!
    expect(canCoordinatorOperateOnItem({
      mode: "resolve",
      item: afterReplyA.items.find((i) => i.situationId === "sit_grp_ab")!,
      itemSituation: { ...afterReplyA.situations.sit_grp_ab, incomingMessageIds: ["om_quote_A", "om_contract_B"] },
      incomingApp: "lark:work",
      incomingMatter: { accountKey: "lark:work", chatId: "oc_grp_ab", messageId: "om_quote_A" },
    })).toBe(false);
    expect(canCoordinatorOperateOnItem({
      mode: "resolve",
      item: afterReplyA.items.find((i) => i.situationId === "sit_grp_ab")!,
      itemSituation: afterReplyA.situations.sit_grp_ab,
      incomingApp: "lark:work",
      incomingMatter: { accountKey: "lark:work", chatId: "oc_grp_ab", messageId: "om_quote_A" },
    })).toBe(false);

    // 2. MF-09: External wake (`contextOnly: true`) + intervening user message + bound `[COORDINATOR_OK]` -> `silent_decided` (never `uncertain`)!
    const wakeReq = "kulo:assistant-wake:wake-mf09-intervening";
    const wakeEntryId = await hub.harness.commit(async (tx) => {
      const w = await tx.appendEntry(CoordinatorEventEntry, hub.rootConversation.id, {
        data: { eventKind: "assistant_proactive_wake", wakeId: "wake-mf09-intervening", requestId: wakeReq },
        model: [{ role: "user", content: "[KULO_ASSISTANT_WAKE] test", timestamp: now }],
      });
      await tx.appendEntry(KuloUserEntry, hub.rootConversation.id, {
        data: { kuloContentVersion: 1, text: "中途插话问个问题", attachments: [], createdAt: now + 10 },
        model: [{ role: "user", content: "中途插话问个问题", timestamp: now + 10 }],
      });
      await tx.appendEntry(hub.rootConversation.id, {
        kind: "pi.assistant",
        data: { wakeRequestId: wakeReq, relayRequestIds: [wakeReq] },
        model: [{ role: "assistant", content: [{ type: "text", text: "[COORDINATOR_OK]" }] }],
      } as never);
      return Number(w.id);
    }, BG);
    const mf09Outcome = await inspectWakeTurnOutcome(hub.harness, {
      wakeId: "wake-mf09-intervening", conversationId: rootCid, requestId: wakeReq,
      wakeEntryId, contextOnly: true,
    });
    expect(mf09Outcome).toMatchObject({ kind: "silent_decided", reason: "coordinator_ok" });

    // 3. MF-10: Deleting source event cancels & scrubs ProactiveDeliveryRecord, and unrequested track clears notificationPending!
    const ingestRes = await hub.assistantLedger.ingestBatch("hub", makeConnectorBatch({
      driverId: "lark-cli", streamId: "lark:work",
      events: [makeConnectorEvent({
        nativeEventId: "lark:im:om_del_1", eventVersion: "v:0:abc",
        appId: "lark:work", appLabel: "飞书", title: "敏感群", body: "涉密草稿需要撤回", occurredAt: now + 100,
      })],
    }), idFn);
    const evId = ingestRes.inserted[0]!.id;
    const delWakeId = "wake-mf10-deleted";
    await hub.harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: delWakeId, target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_mf10_del", situationKey: "lark:work:sit_mf10_del", sourceApp: "lark:work", sourceLabel: "飞书",
        title: "敏感摘要", summary: "涉密草稿需要撤回", ruleIds: [], sourceEventIds: [evId], sourceEventVersions: { [evId]: "v:0:abc" },
        requestId: `kulo:assistant-wake:${delWakeId}`, notificationPending: true, createdAt: now, updatedAt: now,
      });
      await admitProactiveDeliveryInTx(tx, {
        wakeId: "wake-mf10-unreq", target: "root", conversationId: rootCid, generation: 1, track: "unrequested",
        situationId: "sit_mf10_unreq", situationKey: "lark:work:sit_mf10_unreq", sourceApp: "lark:work", sourceLabel: "飞书",
        title: "非必达提醒", summary: "普通通知", ruleIds: [],
        requestId: "kulo:assistant-wake:wake-mf10-unreq", notificationPending: true, createdAt: now, updatedAt: now,
      });
    }, BG);
    await hub.assistantLedger.deleteEvents([evId]);
    await hub.assistantCoordinator.forgetEvents([evId]);
    const afterForget = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records![proactiveDeliveryKey(delWakeId, "root", 1)]!;
    expect(afterForget).toMatchObject({ reviewOutcome: "cancelled", deliveryStatus: "none", outcomeReason: "source_event_deleted", summary: "" });
    expect(Boolean(afterForget.notificationPending)).toBe(false);

    await commitProactiveWakeFailureOrCompensation(hub.harness, {
      recKey: proactiveDeliveryKey("wake-mf10-unreq", "root", 1),
      wakeId: "wake-mf10-unreq", topicId: "root", track: "unrequested",
      situationId: "sit_mf10_unreq", title: "非必达提醒", summary: "普通通知",
      ruleIds: [], reviewOutcome: "failed", reason: "empty_output", now: () => now + 500,
    }, BG);
    const unreqRec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records![proactiveDeliveryKey("wake-mf10-unreq", "root", 1)]!;
    expect(Boolean(unreqRec.notificationPending)).toBe(false);
    expect(listRecoverableProactiveDeliveries((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!).some((r) => r.wakeId === "wake-mf10-unreq")).toBe(false);

    // 4. MF-11: Rebuild (`resetSession: true`) keeps unread `#41` behind 25 long pubs AND 270 consecutive pubs advance foreground scan in 1 pass!
    const syntheticEntries: import("@earendil-works/pi-durable").EntryRecord[] = [
      {
        id: 41 as EntryId, conversationId: rootCid as ConversationId, kind: KuloUserEntry.kind,
        data: { kuloContentVersion: 1, text: "未读关键指令#41", attachments: [], createdAt: now },
        model: [{ role: "user", content: "未读关键指令#41", timestamp: now }],
      },
      ...Array.from({ length: 25 }, (_, i) => ({
        id: (42 + i) as EntryId, conversationId: rootCid as ConversationId, kind: ContentPublicationEntry.kind,
        data: { parts: [{ type: "markdown", partId: `p-${i}`, text: `长后台发布#${i + 1}：${"内容".repeat(300)}` }], fallbackText: `长后台发布#${i + 1}`, createdAt: now + i, projectScope: null },
      })),
    ];
    const rebuildDelta = buildMainBrainDeltaContext({
      conversationId: rootCid, orderedEntries: syntheticEntries, excludeEntryIds: new Set([67]),
      queuedInputEntryIds: new Set(), prevSyncedThroughEntryId: 40, resetSession: true,
      envs: [], redact: idFn, projectScope: null,
    });
    expect(rebuildDelta.deltaPrefix).toContain("未读关键指令#41");
    expect(computeNextSyncedEntryId({
      sameClient: false, prevSyncedThroughEntryId: 40, inputEntryIds: [67],
      fallbackInputEntryId: 41, highestReplayedEntryId: 41, firstSkippedUserId: 41,
    })).toBe(40);

    // 270 consecutive publications in a real conversation MUST advance `verifiedNoForegroundThroughId` past them in 1 turn!
    const bulkConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const baseEntryId = await hub.harness.commit(async (tx) => {
      const e = await tx.appendEntry(KuloUserEntry, bulkConv.id, {
        data: { kuloContentVersion: 1, text: "初始消息", attachments: [], createdAt: now },
        model: [{ role: "user", content: "初始消息", timestamp: now }],
      });
      return Number(e.id);
    }, BG);
    await hub.harness.commit(async (tx) => {
      for (let i = 0; i < 270; i++) {
        await tx.appendEntry(ContentPublicationEntry, bulkConv.id, {
          data: { parts: [{ type: "markdown", partId: `bulk-${i}`, text: `批量发布 ${i}` }], fallbackText: `批量发布 ${i}`, createdAt: now + i, projectScope: null } as unknown as ContentPublicationData & JsonObject,
        });
      }
    }, BG);
    const bulkScan = await scanMainBrainDeltaEntries({
      conv: bulkConv, cid: Number(bulkConv.id), tail: false, sameClient: true,
      prev: { clientId: "c", envId: "e", sessionId: "s", syncedThroughEntryId: baseEntryId, consumedPublicationThroughEntryId: baseEntryId, projectScope: undefined },
      projectScope: undefined, memoryScope: undefined, inputEntryIds: [], consumedPubRefsSet: new Set(),
      isPublicationEntry: (e) => ContentPublicationEntry.is(e), applyMemoryScope: memoryScopedHistory, ctx: BG,
    });
    expect(bulkScan.verifiedNoForegroundThroughId).toBeGreaterThanOrEqual(baseEntryId + 270);
    expect(bulkScan.unscannedPublicationMinId).toBeDefined();

    // 5. MF-12: `entryProjectScope` recognizes `ContentPublicationEntry` & `memoryScopedHistory` isolates rotated `projectScope` even when `memoryScope` is empty!
    const oldProjPub: import("@earendil-works/pi-durable").EntryRecord = {
      id: 100 as EntryId, conversationId: rootCid as ConversationId, kind: ContentPublicationEntry.kind,
      data: { parts: [{ type: "markdown", partId: "old", text: "旧项目报告" }], fallbackText: "旧项目报告", projectScope: "proj-1:rev1" },
    };
    const newProjPub: import("@earendil-works/pi-durable").EntryRecord = {
      id: 101 as EntryId, conversationId: rootCid as ConversationId, kind: ContentPublicationEntry.kind,
      data: { parts: [{ type: "markdown", partId: "new", text: "新项目报告" }], fallbackText: "新项目报告", projectScope: "proj-1:rev2" },
    };
    expect(entryProjectScope(oldProjPub)).toBe("proj-1:rev1");
    expect(memoryScopedHistory([oldProjPub, newProjPub], [], undefined, "proj-1:rev2").map((e) => Number(e.id))).toEqual([101]);

    // 6. 雷点 2: `attachNext` conditional CAS by immutable revision & projectScope never deletes a newer same-ID version!
    const v1 = await enqueuePrivateAttachNext(hub.harness, {
      id: "attach-cas-1", conversationId: rootCid, topicId: "root", summary: "旧版本顺带提醒", projectScope: null,
    }, BG);
    const sel1 = selectPendingAttachNext(await hub.harness.snapshot(ProactiveDeliveryDoc, BG), rootCid, null, idFn);
    expect(sel1.tokens).toEqual([{ id: "attach-cas-1", revision: v1.revision!, projectScope: null }]);
    // Newer revision overwrites same ID before old turn finishes!
    const v2 = await enqueuePrivateAttachNext(hub.harness, {
      id: "attach-cas-1", conversationId: rootCid, topicId: "root", summary: "新版本顺带提醒", projectScope: null,
    }, BG);
    expect(v2.revision!).toBeGreaterThan(v1.revision!);
    expect(await consumePrivateAttachNext(hub.harness, rootCid, sel1.tokens, BG)).toBe(0);
    const remaining = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(rootCid)] ?? [];
    expect(remaining.find((x) => x.id === "attach-cas-1")).toMatchObject({ revision: v2.revision, summary: "新版本顺带提醒" });
  });

  it("Astra #74 residual counterexamples (MF-04/05, MF-09, MF-10 TOCTOU & Apple Health source routing, MF-11 agy->Pi switch, separated watermark rebuild & 1025-pub single-turn advance)", async () => {
    const now = Date.now();
    const { hub } = await createHubFixture({ quietHours: false, enableLocalEnv: false, respond: () => txt("ok") });
    const rootConv = hub.rootConversation;
    const rootCid = Number(rootConv.id);

    // 1. MF-04/05 all 4 residual counterexamples:
    //    (a) Same-group pre-delivery recheck on already-replied B MUST NOT delete existing open card for unanswered A!
    const grpKey = "lark:work:oc_grp_keep_a";
    const grpSitId = situationIdFromKey(grpKey);
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.enabled = true;
      doc.lark = { enabled: true, selectedProfiles: ["work"] };
      upsertAssistantCardInDoc(doc, {
        situationId: grpSitId, situationKey: grpKey, kind: "alert",
        sourceApp: "lark:work", sourceLabel: "飞书", title: "未答问题 A", summary: "报价单请确认",
        matterIdentity: { accountKey: "lark:work", chatId: "oc_grp_keep_a", messageId: "om_open_A", matterKey: "oc_grp_keep_a:msg:om_open_A" },
        incomingMessageIds: ["om_open_A"],
        now,
      });
    }, BG);
    const ingGrpB = await hub.assistantLedger.ingestBatch("local", makeConnectorBatch({
      batchId: "b-grp-b-replied", driverId: "lark-cli", streamId: "hub:local:lark:work", cursorAfter: "1",
      events: [
        makeConnectorEvent({
          nativeEventId: "lark:im:om_new_B", eventVersion: "v:0:b", appId: "lark:work", appLabel: "飞书",
          threadHint: "oc_grp_keep_a", sender: "同事B", title: "评审群", body: "问题 B", occurredAt: now + 100,
          direction: "incoming", messageMeta: { chatId: "oc_grp_keep_a", chatType: "group", messageId: "om_new_B" },
        }),
        makeConnectorEvent({
          nativeEventId: "lark:im:om_out_B", eventVersion: "v:0:ob", appId: "lark:work", appLabel: "飞书",
          threadHint: "oc_grp_keep_a", sender: "我", title: "评审群", body: "问题 B 已回", occurredAt: now + 200,
          direction: "outgoing", messageMeta: { chatId: "oc_grp_keep_a", chatType: "group", messageId: "om_out_B", replyToMessageId: "om_new_B" },
        }),
      ],
    }), idFn, now + 200);
    const evBOnly = ingGrpB.inserted.filter((e) => e.direction !== "outgoing");
    hub.assistantCoordinator.enqueueEscalation({
      digest: {
        id: "dig-grp-b", createdAt: now + 210, appId: "lark:work", appLabel: "飞书",
        category: "work", disposition: "notify_brain", urgency: "high",
        digest: "问题 B 摘要", eventIds: evBOnly.map((e) => e.id), situationKey: grpKey,
      },
      events: evBOnly,
      matterIdentity: buildAssistantMatterIdentity(evBOnly),
      rulesOnly: true,
      decision: { startedAt: now + 210, suggested: "remind", title: "问题 B", policyVersion: "v1", candidateRules: [], rulesOnly: true },
    });
    await hub.assistantCoordinator.waitIdle();
    const afterBRecheck = (await hub.harness.snapshot(AssistantDoc, BG))!;
    expect(afterBRecheck.items.some((i) => i.situationId === grpSitId)).toBe(true);
    expect(afterBRecheck.situations[grpSitId]?.incomingMessageIds).toEqual(["om_open_A"]);

    //    (b) Private DM (`p2p`) batch `[A, B]` where user only explicitly replied to A (`replyToMessageId: "om_dm_A"`) MUST NOT archive the whole batch!
    const ingDmAB = await hub.assistantLedger.ingestBatch("local", makeConnectorBatch({
      batchId: "b-dm-ab", driverId: "lark-cli", streamId: "hub:local:lark:work", cursorAfter: "2",
      events: [
        makeConnectorEvent({
          nativeEventId: "lark:im:om_dm_A", eventVersion: "v:0:dma", appId: "lark:work", appLabel: "飞书",
          threadHint: "oc_dm_ab", sender: "客户", title: "客户", body: "私聊问题 A", occurredAt: now + 300,
          direction: "incoming", messageMeta: { chatId: "oc_dm_ab", chatType: "p2p", messageId: "om_dm_A" },
        }),
        makeConnectorEvent({
          nativeEventId: "lark:im:om_dm_B", eventVersion: "v:0:dmb", appId: "lark:work", appLabel: "飞书",
          threadHint: "oc_dm_ab", sender: "客户", title: "客户", body: "私聊问题 B 未回", occurredAt: now + 350,
          direction: "incoming", messageMeta: { chatId: "oc_dm_ab", chatType: "p2p", messageId: "om_dm_B" },
        }),
        makeConnectorEvent({
          nativeEventId: "lark:im:om_dm_reply_A", eventVersion: "v:0:dmra", appId: "lark:work", appLabel: "飞书",
          threadHint: "oc_dm_ab", sender: "我", title: "客户", body: "只回了 A", occurredAt: now + 400,
          direction: "outgoing", messageMeta: { chatId: "oc_dm_ab", chatType: "p2p", messageId: "om_dm_reply_A", replyToMessageId: "om_dm_A" },
        }),
      ],
    }), idFn, now + 400);
    const dmIncoming = ingDmAB.inserted.filter((e) => e.direction !== "outgoing");
    const dmRes = await hub.assistantLedger.inspectOutgoingResolution({
      events: dmIncoming, situationKey: "lark:work:oc_dm_ab", matter: buildAssistantMatterIdentity(dmIncoming),
    });
    expect(dmRes.settled).toBe(false);
    expect(dmRes.settledMessageIds).toEqual(["om_dm_A"]);
    expect(dmRes.unsettledEvents?.map((e) => e.messageMeta?.messageId)).toEqual(["om_dm_B"]);

    //    (c) Replying in an unrelated thread `omt_unrelated` MUST NEVER cross-resolve a card, AND replying to both A & B in ONE batch MUST cleanly remove the card without leaving an empty card!
    const batchSitKey = "lark:work:oc_grp_batch_ab";
    const batchSitId = situationIdFromKey(batchSitKey);
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      upsertAssistantCardInDoc(doc, {
        situationId: batchSitId, situationKey: batchSitKey, kind: "alert",
        sourceApp: "lark:work", sourceLabel: "飞书", title: "双事项卡", summary: "A + B",
        matterIdentity: { accountKey: "lark:work", chatId: "oc_grp_batch_ab", messageId: "om_ba_1", matterKey: "oc_grp_batch_ab:msg:om_ba_1" },
        incomingMessageIds: ["om_ba_1", "om_ba_2"],
        now: now + 500,
      });
    }, BG);
    const unrelatedThreadOut = makeAssistantEvent({
      driverId: "lark-cli", appId: "lark:work", appLabel: "飞书", direction: "outgoing",
      title: "群聊", body: "无关话题回复", occurredAt: now + 600,
      messageMeta: { chatId: "oc_grp_batch_ab", chatType: "p2p", messageId: "om_out_unrel_thr", threadId: "omt_unrelated" },
    });
    await hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply([unrelatedThreadOut], BG);
    expect((await hub.harness.snapshot(AssistantDoc, BG))!.items.some((i) => i.situationId === batchSitId)).toBe(true);
    expect(canCoordinatorOperateOnItem({
      mode: "resolve",
      item: (await hub.harness.snapshot(AssistantDoc, BG))!.items.find((i) => i.situationId === batchSitId)!,
      itemSituation: { incomingMessageIds: ["om_ba_1"] },
      incomingApp: "lark:work",
      incomingMatter: { accountKey: "lark:work", chatId: "oc_grp_batch_ab", threadId: "omt_unrelated", messageId: "om_ba_1" },
    })).toBe(false);

    // Same-batch reply to BOTH `om_ba_1` and `om_ba_2` -> card MUST be removed cleanly (no empty residual card)!
    const sameBatchOutA = makeAssistantEvent({
      driverId: "lark-cli", appId: "lark:work", appLabel: "飞书", direction: "outgoing",
      title: "群聊", body: "回完 A", occurredAt: now + 700,
      messageMeta: { chatId: "oc_grp_batch_ab", chatType: "group", messageId: "om_out_ba1", replyToMessageId: "om_ba_1" },
    });
    const sameBatchOutB = makeAssistantEvent({
      driverId: "lark-cli", appId: "lark:work", appLabel: "飞书", direction: "outgoing",
      title: "群聊", body: "回完 B", occurredAt: now + 710,
      messageMeta: { chatId: "oc_grp_batch_ab", chatType: "group", messageId: "om_out_ba2", replyToMessageId: "om_ba_2" },
    });
    await hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply([sameBatchOutA, sameBatchOutB], BG);
    const afterSameBatchBoth = (await hub.harness.snapshot(AssistantDoc, BG))!;
    expect(afterSameBatchBoth.items.some((i) => i.situationId === batchSitId)).toBe(false);
    expect(afterSameBatchBoth.situations[batchSitId]?.status).toBe("resolved");

    // 2. MF-09: `acp:<cid>:<wakeRequestId>` O(1) lookup (and paginated scan) finds `[COORDINATOR_OK]` even after 450+ intervening/subsequent entries!
    const deepWakeReq = "kulo:assistant-wake:wake-mf09-deep-450";
    const deepWakeEntryId = await hub.harness.commit(async (tx) => {
      const w = await tx.appendEntry(CoordinatorEventEntry, rootConv.id, {
        data: { eventKind: "assistant_proactive_wake", wakeId: "wake-mf09-deep-450", requestId: deepWakeReq },
        model: [{ role: "user", content: "[KULO_ASSISTANT_WAKE] deep", timestamp: now + 800 }],
      });
      for (let i = 0; i < 450; i++) {
        await tx.appendEntry(ContentPublicationEntry, rootConv.id, {
          data: { parts: [{ type: "markdown", partId: `pad-${i}`, text: `填充记录 ${i}` }], fallbackText: `填充记录 ${i}`, createdAt: now + 801 + i, projectScope: null } as unknown as ContentPublicationData & JsonObject,
        });
      }
      return Number(w.id);
    }, BG);
    await hub.harness.commit(async (tx) => {
      await rootConv.admit(tx, {
        type: "write",
        requestId: `acp:${rootCid}:${deepWakeReq}`,
        entry: {
          kind: "pi.assistant",
          data: { wakeRequestId: deepWakeReq, relayRequestIds: [deepWakeReq] },
          model: [{ role: "assistant", content: [{ type: "text", text: "[COORDINATOR_OK]" }] }],
        } as never,
      });
    }, BG);
    await hub.harness.commit(async (tx) => {
      for (let i = 0; i < 450; i++) {
        await tx.appendEntry(ContentPublicationEntry, rootConv.id, {
          data: { parts: [{ type: "markdown", partId: `post-pad-${i}`, text: `后续记录 ${i}` }], fallbackText: `后续记录 ${i}`, createdAt: now + 1300 + i, projectScope: null } as unknown as ContentPublicationData & JsonObject,
        });
      }
    }, BG);
    const deepOutcome = await inspectWakeTurnOutcome(hub.harness, {
      wakeId: "wake-mf09-deep-450", conversationId: rootCid, requestId: deepWakeReq,
      wakeEntryId: deepWakeEntryId, contextOnly: true,
    });
    expect(deepOutcome).toMatchObject({ kind: "silent_decided", reason: "coordinator_ok" });

    // 3. MF-10 TOCTOU deletion race & irreversible `cancelled` terminal state + receipt settlement:
    const raceRule = await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      return createWatchRuleInDoc(doc, { label: "竞态删除监控", mode: "continuous", apps: ["lark:work"], keywords: ["机密"] }, now + 1500);
    }, BG);
    const raceIng = await hub.assistantLedger.ingestBatch("hub", makeConnectorBatch({
      driverId: "lark-cli", streamId: "lark:work",
      events: [makeConnectorEvent({
        nativeEventId: "lark:im:om_toctou_1", eventVersion: "v:0:toc",
        appId: "lark:work", appLabel: "飞书", title: "机密群", body: "即将撤回的机密摘要", occurredAt: now + 1600,
      })],
    }), idFn);
    const raceEvId = raceIng.inserted[0]!.id;
    const raceWakeId = "wake-mf10-toctou";
    const raceRecKey = proactiveDeliveryKey(raceWakeId, "root", 1);
    await hub.harness.commit(async (tx) => {
      await admitEventReceipts(tx, ["rcpt-mf10-toctou"], now + 1610, {
        wakeId: raceWakeId, target: "root", generation: 1, ruleIds: [raceRule.id],
      });
      await admitProactiveDeliveryInTx(tx, {
        wakeId: raceWakeId, target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_mf10_toctou", situationKey: "lark:work:sit_mf10_toctou", sourceApp: "lark:work", sourceLabel: "飞书",
        title: "机密群", summary: "即将撤回的机密摘要", ruleIds: [raceRule.id],
        receiptKeys: ["rcpt-mf10-toctou"], sourceEventIds: [raceEvId], sourceEventVersions: { [raceEvId]: "v:0:toc" },
        requestId: `kulo:assistant-wake:${raceWakeId}`, createdAt: now + 1610, updatedAt: now + 1610,
      });
    }, BG);
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-mf10-toctou", BG))?.phase).toBe("admitted");

    // Simulate TOCTOU race: pre-tx `verifySourceEvents` call #1 returns `true`, then IMMEDIATELY deletes & forgets the event before write-tx commits!
    let verifyCalls = 0;
    const raceRes = await commitProactiveWakeFailureOrCompensation(hub.harness, {
      recKey: raceRecKey, wakeId: raceWakeId, topicId: "root", track: "requested",
      situationId: "sit_mf10_toctou", title: "机密群", summary: "即将撤回的机密摘要",
      receiptKeys: ["rcpt-mf10-toctou"], ruleIds: [raceRule.id],
      reviewOutcome: "failed", reason: "empty_output",
      verifySourceEvents: async (ids, versions) => {
        verifyCalls++;
        if (verifyCalls === 1) {
          const ok = await hub.assistantLedger.verifySourceEvents(ids, versions);
          // Delete event right AFTER pre-check returns true, BEFORE commit transaction!
          await hub.assistantLedger.deleteEvents([raceEvId]);
          await hub.assistantCoordinator.forgetEvents([raceEvId]);
          return ok;
        }
        return hub.assistantLedger.verifySourceEvents(ids, versions);
      },
      now: () => now + 1700,
    }, BG);
    expect(raceRes.shouldNotify).toBe(false);
    expect((await hub.harness.snapshot(DeliveryReceiptDoc, "rcpt-mf10-toctou", BG))?.phase).toBe("complete");
    expect((await hub.harness.snapshot(AssistantDoc, BG))!.items.some((i) => i.situationId === "sit_mf10_toctou")).toBe(false);
    // Irreversible `cancelled`: subsequent `settleProactiveDeliveryInTx` cannot resurrect `cancelled` back to `owed` or `published`!
    await hub.harness.commit(async (tx) => {
      await settleProactiveDeliveryInTx(tx, raceRecKey, { reviewOutcome: "failed", notificationPending: true, now: now + 1800 });
    }, BG);
    const raceFinalRec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records![raceRecKey]!;
    expect(raceFinalRec).toMatchObject({ reviewOutcome: "cancelled", deliveryStatus: "none", summary: "" });
    expect(Boolean(raceFinalRec.notificationPending)).toBe(false);

    // 3b. Published fast-path TOCTOU: stale pre-commit snapshot sees published + notificationPending=true,
    //     while concurrent tx cancels/supersedes before commit -> MUST return shouldNotify: false without writing notificationId!
    const pubRaceKey = "pub-fastpath-race:root";
    await hub.harness.commit(async (tx) => {
      const dd = await tx.doc(ProactiveDeliveryDoc);
      dd.records ??= {};
      dd.records[pubRaceKey] = {
        key: pubRaceKey, wakeId: "w-pub-race", target: "root", conversationId: rootCid, generation: 2,
        obligationId: "obl-pub-race", track: "requested", situationId: "sit_pub_race", situationKey: "lark:work:sit_pub_race",
        sourceApp: "lark:work", sourceLabel: "飞书", title: "已撤回发布", summary: "s", ruleIds: [],
        requestId: "req-pub-race", reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "published",
        publicationRef: "pub:race-1", supersededAt: now + 1810, notificationPending: true,
        createdAt: now + 1800, updatedAt: now + 1810,
      };
    }, BG);
    const origSnap = hub.harness.snapshot.bind(hub.harness);
    const snapSpy = vi.spyOn(hub.harness, "snapshot").mockImplementationOnce((async (...args: Parameters<typeof origSnap>) => {
      const res = await origSnap(...args);
      if (args[0] === ProactiveDeliveryDoc && res && typeof res === "object" && "records" in res) {
        const clone = structuredClone(res) as { records: Record<string, Record<string, unknown>> };
        clone.records[pubRaceKey] = {
          ...clone.records[pubRaceKey]!,
          reviewOutcome: "publish_requested", supersededAt: undefined, notificationPending: true, generation: 2,
        };
        return clone as never;
      }
      return res;
    }) as typeof origSnap);
    const pubRaceRes = await commitProactiveWakeFailureOrCompensation(hub.harness, {
      recKey: pubRaceKey, wakeId: "w-pub-race", topicId: "root", track: "requested",
      situationId: "sit_pub_race", title: "已撤回发布", summary: "s", ruleIds: [],
      reviewOutcome: "failed", reason: "timeout", now: () => now + 1820,
    }, BG);
    snapSpy.mockRestore();
    expect(pubRaceRes).toEqual({ shouldNotify: false });
    expect((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records![pubRaceKey]!.notificationId).toBeUndefined();

    // 4. MF-10 Apple Health `once` reminder recovery with non-empty ordinary `assistantLedger`:
    //    `assistantLedger` ALREADY has Feishu events from above (`hasAnyRow === true`)!
    //    Health synthetic event recovery MUST verify against Apple Health `health_event_log` & `clearEpoch` (NOT `assistantLedger`)!
    const healthNotifs: P.MainSessionNotificationEvent[] = [];
    hub.subscribe({ onNotification: (ev) => healthNotifs.push(ev) });
    const healthOnceRule = await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      doc.appleHealth = { enabled: true, aiAccessEnabled: true, retentionDays: 30, allowedCategories: [...P.APPLE_HEALTH_CATEGORIES] };
      return createWatchRuleInDoc(doc, { label: "今晚睡眠同步提醒", mode: "once", apps: ["apple-health"], keywords: ["sleep"] }, now + 2000);
    }, BG);
    const { createSqliteHealthEventLogPort } = await import("../packages/hub/src/connectors/health-watch-bridge.js");
    const curHealthEpoch = hub.appleHealth.getClearState().clearEpoch;
    hub.appleHealth.store.withWriteTransaction((db) => {
      createSqliteHealthEventLogPort(() => db).recordDelivered({
        eventKey: `health:sleep_synced:2026-12-24:day:${encodeURIComponent(healthOnceRule.id)}:ep:${curHealthEpoch}`,
        eventType: "sleep_synced", ruleId: healthOnceRule.id, topicId: "root",
        clearEpoch: curHealthEpoch, notifiedRevision: 1, triggeredAt: now + 2010,
      });
    });
    const healthWakeId = "wake-health-once-recover";
    await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      const r = doc.watchRules!.find((x) => x.id === healthOnceRule.id)!;
      r.status = "triggered";
      await admitProactiveDeliveryInTx(tx, {
        wakeId: healthWakeId, target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_health_once", situationKey: `health:sleep_synced:2026-12-24:day:root:ep:${curHealthEpoch}`,
        sourceApp: "apple-health", sourceLabel: "Apple Health",
        title: "Kulo", summary: P.NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH ?? "你有一条新的健康与训练更新",
        privateContext: true, skipAssistantCard: true,
        ruleIds: [healthOnceRule.id],
        sourceEventIds: ["health:sleep_synced:2026-12-24:day"],
        sourceEventVersions: { "health:sleep_synced:2026-12-24:day": "1" },
        sourceEpochs: { "health:sleep_synced:2026-12-24:day": String(curHealthEpoch) },
        requestId: `kulo:assistant-wake:${healthWakeId}`, createdAt: now + 2020, updatedAt: now + 2020,
      });
    }, BG);
    await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);
    const recoveredHealthRec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records![proactiveDeliveryKey(healthWakeId, "root", 1)]!;
    expect(recoveredHealthRec.reviewOutcome).not.toBe("cancelled");
    expect(recoveredHealthRec.deliveryStatus).toBe("published");
    expect(healthNotifs.some((n) => n.id === `asst-wake-comp:${healthWakeId}:1`)).toBe(true);

    // After clearing Apple Health data (`clearEpoch` increments), a stale epoch wake MUST be cancelled and NEVER compensated!
    const staleHealthWakeId = "wake-health-after-clear";
    const healthRule2 = await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      return createWatchRuleInDoc(doc, { label: "清除前锻炼提醒", mode: "continuous", apps: ["apple-health"], keywords: ["workout"] }, now + 2100);
    }, BG);
    await hub.harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId: staleHealthWakeId, target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_health_cleared", situationKey: `health:workout_synced:2026-12-24:w1:root:ep:${curHealthEpoch}`,
        sourceApp: "apple-health", sourceLabel: "Apple Health",
        title: "Kulo", summary: "你有一条新的健康与训练更新",
        privateContext: true, skipAssistantCard: true,
        ruleIds: [healthRule2.id],
        sourceEventIds: ["health:workout_synced:2026-12-24:w1"],
        sourceEventVersions: { "health:workout_synced:2026-12-24:w1": "1" },
        sourceEpochs: { "health:workout_synced:2026-12-24:w1": String(curHealthEpoch) },
        requestId: `kulo:assistant-wake:${staleHealthWakeId}`, createdAt: now + 2110, updatedAt: now + 2110,
      });
    }, BG);
    await hub.appleHealth.store.clearAll();
    expect(hub.appleHealth.getClearState().clearEpoch).toBeGreaterThan(curHealthEpoch);
    healthNotifs.length = 0;
    await hub.assistantProactiveWake.reconcilePendingDeliveries(BG);
    const clearedHealthRec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records![proactiveDeliveryKey(staleHealthWakeId, "root", 1)]!;
    expect(clearedHealthRec).toMatchObject({ reviewOutcome: "cancelled", outcomeReason: "source_event_deleted" });
    expect(healthNotifs).toHaveLength(0);

    // 5. MF-11 all 3 residual counterexamples:
    //    (a) First switch `agy -> Pi`: Pi has NO prior `byAssistant` binding, yet inherits conversation watermarks so unread `#41` is NEVER skipped!
    //    (b) Separated watermarks (`synced=80`, `pubThrough=73`) followed by session rebuild NEVER skips unconsumed publications `#74..#78`!
    //    (c) Old ACP answer `#41` + 1,025 consecutive publications `#42..#1066` advances `syncedThroughEntryId` past `#41..#1066` in ONE turn (never stalls at `#40`)!
    const dual = await openDualBrainHub({
      enableMainBrain: true,
      onAcpTurn: async (turn) => {
        turn.emitText(`mb-ok:${turn.promptText.includes("跨底座未读41") ? "u41" : "nou41"}:${turn.promptText.includes("分离未消费发布74") ? "p74" : "nop74"}`);
        turn.finish("end_turn");
      },
    });
    const dConv = dual.hub.rootConversation;
    const dCid = Number(dConv.id);
    const patchMain = async (provider: "acp:antigravity" | "acp:pi", clientId: string, modelId: string) => {
      const cur = (await dual.hub.harness.snapshot(KuloStateDoc, BG))!.topics.root!;
      await dual.hub.patchTopic("root", {
        assistant: { mainBrain: { provider, modelId, clientId, thinkingLevel: "medium" }, defaultModel: "", thinkingLevel: "medium" },
        expectedConversationId: dCid, expectedAssistantRevision: cur.assistantRevision ?? 0,
      }, BG);
    };
    await patchMain("acp:antigravity", "antigravity:local", "gemini-4-neon");
    await dual.hub.sendUserMessage("在 agy 建立基线水位", { requestId: "req-agy-base" }, BG);
    await dual.waitReply("mb-ok:");

    // Append unread `#41` + 25 long publications, then switch `agy -> Pi` for the VERY FIRST TIME!
    await appendQueuedUserEntry(dConv, "跨底座未读41：切换到Pi也绝不可跳过", "req-agy-to-pi-41");
    for (let i = 1; i <= 25; i++) {
      await appendPublication(dConv, `【跨底座长发布#${i}】${"内容摘录明细。".repeat(80)}`, `agy-pi-pub-${i}`);
    }
    await patchMain("acp:pi", "pi:local", "anthropic/claude-sonnet-4");
    await dual.hub.sendUserMessage("首次用 Pi 发送第67条消息", { requestId: "req-first-pi-67" }, BG);
    await dual.waitReply("mb-ok:u41:");
    expect(dual.acp.seenPrompts.at(-1)).toContain("跨底座未读41：切换到Pi也绝不可跳过");

    // (b) Separated watermarks (`syncedThroughEntryId` ahead of `consumedPublicationThroughEntryId`) + rebuild (`Pi -> agy` switch with >16 newer entries after `#74..#78`):
    const pub74Ids: number[] = [];
    for (let i = 74; i <= 78; i++) {
      pub74Ids.push(await appendPublication(dConv, i === 74 ? "分离未消费发布74：关键结论" : `分离未消费发布${i}`, `sep-pub-${i}`));
    }
    const preSepPubWatermark = pub74Ids[0]! - 1;
    let maxAfter80Id = pub74Ids.at(-1)!;
    await dual.hub.harness.commit(async (tx) => {
      for (let k = 0; k < 18; k++) {
        const e = await tx.appendEntry(dConv.id, {
          kind: "pi.assistant",
          data: { projectScope: null },
          model: [{
            role: "assistant",
            provider: "acp:pi",
            model: "anthropic/claude-sonnet-4",
            api: "openai-responses",
            stopReason: "stop",
            timestamp: now + 2000 + k,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            content: [{ type: "text", text: `已同步尾部对话 ${k}` }],
          }],
        } as never);
        maxAfter80Id = Number(e.id);
      }
      const mbDoc = await tx.doc(MainBrainStateDoc);
      const curPi = mbDoc.sessions[String(dCid)]!;
      curPi.syncedThroughEntryId = maxAfter80Id;
      curPi.consumedPublicationThroughEntryId = preSepPubWatermark;
      curPi.consumedPublicationRefs = [];
      mbDoc.watermarks ??= {};
      mbDoc.watermarks[String(dCid)] = {
        syncedThroughEntryId: maxAfter80Id,
        consumedPublicationThroughEntryId: preSepPubWatermark,
        ...(curPi.projectScope !== undefined ? { projectScope: curPi.projectScope } : {}),
        ...(curPi.memoryScope !== undefined ? { memoryScope: curPi.memoryScope } : {}),
      };
    }, BG);
    // Switch back to `agy` (triggers `tail: true` rebuild while `#74..#78` lie behind 18 newer entries AND `<= syncedThroughEntryId`)!
    await patchMain("acp:antigravity", "antigravity:local", "gemini-4-neon");
    await dual.hub.sendUserMessage("重建后检查74-78号分离发布是否保留", { requestId: "req-sep-rebuild" }, BG);
    await dual.waitReply("mb-ok:nou41:p74");
    expect(dual.acp.seenPrompts.at(-1)).toContain("分离未消费发布74：关键结论");
    expect(dual.acp.seenPrompts.at(-1)).toContain("分离未消费发布78");

    // (c) Old ACP answer (`#41`) + 1,025 consecutive publications (`#42..#1066`) + new user turn (`#1067`) MUST advance `syncedThroughEntryId` past `#40` in ONE turn!
    const cursorBefore1025 = (await dual.hub.harness.snapshot(MainBrainStateDoc, BG))!.sessions[String(dCid)]!.syncedThroughEntryId!;
    let last1025PubId = cursorBefore1025;
    await dual.hub.harness.commit(async (tx) => {
      for (let i = 0; i < 1_025; i++) {
        const p = await tx.appendEntry(ContentPublicationEntry, dConv.id, {
          data: { parts: [{ type: "markdown", partId: `m1025-${i}`, text: `海量后台发布 ${i}` }], fallbackText: `海量后台发布 ${i}`, createdAt: now + 3000 + i, projectScope: null } as unknown as ContentPublicationData & JsonObject,
        });
        last1025PubId = Number(p.id);
      }
    }, BG);
    await dual.hub.sendUserMessage("跨越1025条发布单轮推进前台游标", { requestId: "req-1025-single-pass" }, BG);
    await dual.waitReply("mb-ok:");
    const cursorAfter1025 = (await dual.hub.harness.snapshot(MainBrainStateDoc, BG))!.sessions[String(dCid)]!.syncedThroughEntryId!;
    expect(cursorAfter1025).toBeGreaterThanOrEqual(last1025PubId);
  }, 45_000);
});

it("keeps attach_next private across cancellation, tool rounds and concurrent arrivals, then settles the exact delivered note", async () => {
  const requests: string[] = [];
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { hub } = await createHubFixture({ orchestrator: async (req, call) => {
    requests.push(JSON.stringify(req.messages));
    if (requests.length === 1) {
      call.options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
      entered.resolve();
      await release.promise;
    }
    if (requests.length === 2) { await enqueue("NextSentinel"); return toolTurn("kulo_status"); }
    return txt("Done");
  } });
  const root = hub.rootConversation;
  const enqueue = (id: string) => enqueuePrivateAttachNext(hub.harness, {
    id, summary: "note-" + id, conversationId: Number(root.id), topicId: "root", projectScope: null, createdAt: Date.now(),
  }, BG);
  const pending = async () => (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext[root.id]?.map(x => x.id) ?? [];
  await enqueue("FirstSentinel");
  await hub.sendUserMessage("暂时取消");
  await entered.promise;
  try { await hub.abortForegroundTurn(); } finally { release.resolve(); }
  await root.waitForIdle(BG);
  expect(await pending()).toEqual(["FirstSentinel"]);
  expect((await sendAndWait(hub, "继续检查")).status).toBe("done");
  await root.waitForIdle(BG);
  expect(requests).toHaveLength(3);
  for (const request of requests) {
    expect(request).toContain("note-FirstSentinel");
    expect(request).not.toContain("note-NextSentinel");
  }
  expect(await pending()).toEqual(["NextSentinel"]);
  await sendAndWait(hub, "还有什么");
  await root.waitForIdle(BG);
  expect(requests.at(-1)).not.toContain("note-FirstSentinel");
  expect(requests.at(-1)).toContain("note-NextSentinel");
  expect(await pending()).toEqual([]);
  const projection = await hub.harness.snapshot(TurnContextDoc, root.id, BG);
  expect(JSON.stringify([projection, (await root.context(BG)).messages])).not.toMatch(/note-(First|Next)Sentinel/);
});
