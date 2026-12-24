import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  createRegistry, Harness, MemoryStorage,
  type Conversation, type ConversationId, type EntryId, type JsonObject,
} from "@earendil-works/pi-durable";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import * as P from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { admitEventReceipts } from "../packages/hub/src/assistant-delivery.js";
import { AssistantCoordinator, AssistantSorter, situationIdFromKey } from "../packages/hub/src/assistant-engine.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import {
  AssistantDoc, buildAssistantMatterIdentity, computePendingActionPayloadHash,
  ensureAssistantState, pruneExpiredAssistantItemsInDoc, upsertAssistantCardInDoc,
} from "../packages/hub/src/assistant-state.js";
import { DeliveryReceiptDoc } from "../packages/hub/src/delivery-receipts.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { extractEntryTextAndRole } from "../packages/hub/src/memory-flush.js";
import {
  ProactiveDeliveryDoc, admitProactiveDeliveryInTx, enqueuePrivateAttachNext,
  proactiveDeliveryKey, publicationRef,
} from "../packages/hub/src/proactive-delivery.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "../packages/hub/src/ui-cards.js";
import { createFakeAcpPipe, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { makeAssistantEvent, makeConnectorBatch, makeConnectorEvent, makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { configureFauxBackground, createHubFixture, textTurn as txt } from "./helpers/hub-harness.js";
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
  const externalClients: Record<string, P.ExternalClientConnection> = {
    "antigravity:local": {
      id: "antigravity:local", kind: "antigravity", envId: "local", label: "Antigravity @ Local",
      executable: process.execPath, verifiedAt: Date.now(), updatedAt: Date.now(), models,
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
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req, sig) => {
    if (req.operation === "probe" && req.binding.kind === "antigravity") {
      return {
        type: "detection",
        detection: {
          kind: "antigravity", installed: true, authenticated: true, executable: process.execPath,
          capabilities: { models: true, permissions: true, collaboration: true, resume: true, cancel: true, terminalEvidence: "native" },
          models,
        },
      };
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

    // In-flight settlement race: V2 executes while concurrent state replaces card with V3 (actionRevision=3).
    pauseNextExec = true;
    const inflightConfirm = coord.performItemAction({
      itemId: card2.id, expectedRevision: card2.revision, action: "confirm_action",
    });
    await execStarted.promise;

    const bodyV3 = "紧急撤回重拟 V3：暂缓发送，等待董事会终审";
    let card3Id = "";
    await harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      doc.items = doc.items.filter((i) => i.id !== card2.id);
      const nextAct: P.AssistantPendingAction = {
        actionId: "act-aba-v3", kind: "lark_send_reply", label: "确认发送", targetLabel: "法务群",
        previewText: bodyV3, fullBody: bodyV3, driverId: "lark-cli", operation: "im.messages.send",
        params: { profile: "default", chatId: "oc_aba", text: bodyV3 },
      };
      nextAct.payloadHash = computePendingActionPayloadHash(nextAct);
      card3Id = upsertAssistantCardInDoc(doc, {
        situationId: card2.situationId, situationKey: "lark:default:oc_aba", kind: "decision",
        sourceApp: "lark:default", sourceLabel: "飞书", title: "长正文确认卡 V3", summary: "V3 最新版",
        pendingAction: nextAct, now: Date.now(),
      }).id;
    }, BG);

    releaseExec.resolve();
    await inflightConfirm;

    const remaining = (await harness.snapshot(AssistantDoc, BG))!.items;
    expect(remaining.map((i) => i.id)).toEqual([card3Id]);
    expect([remaining[0]!.pendingAction?.fullBody, remaining[0]!.pendingAction?.actionRevision]).toEqual([bodyV3, 3]);
    expect((await harness.snapshot(AssistantDoc, BG))!.situations[card2.situationId]?.status).toBe("open");
  });

  it("Counterexamples #4 & #9 (B4): maps [COORDINATOR_OK] to silent_decided with zero fallback noise, splits Requested vs Unrequested failures, and recovers pre-publish crashes idempotently", async () => {
    const modelQueue: Array<() => ReturnType<typeof txt>> = [];
    const faux = fauxProvider({ provider: "openai", models: [{ id: "faux-b4" }] });
    faux.setResponses(Array.from({ length: 16 }, () => () => (modelQueue.shift() ?? (() => txt("[COORDINATOR_OK]")))()));
    const models = createModels();
    models.setProvider(faux.provider);

    const { hub } = await createHubFixture({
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
        } else if (turn.promptText.includes("刚才你说的第二条")) {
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
});
