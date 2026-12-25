import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  AssistantEntry, createRegistry, Harness, MemoryStorage,
  type EntryId,
} from "@earendil-works/pi-durable";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import * as P from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { AssistantDoc, ensureAssistantState } from "../packages/hub/src/assistant-state.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { extractEntryTextAndRole } from "../packages/hub/src/memory-flush.js";
import { PersonalityDoc } from "../packages/hub/src/personality-doc.js";
import {
  admitProactiveDeliveryInTx, findSafeTurnUserInsertionIndex, ProactiveDeliveryDoc, proactiveDeliveryKey,
} from "../packages/hub/src/proactive-delivery.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import {
  evaluateCrossAgentWorkAuthority, resolveScheduleCallerFromState, validateExplicitWorkTransfer,
  type CrossAgentWorkCaller,
} from "../packages/hub/src/schedule-authority.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, ensureDefaultRootTopic, KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import {
  consumeDeferredMailboxInTx, executeWorkHandoff, executeWorkHandoffInTx,
  getWorkAuthorityGrantInTx, isMaintenanceRecordDigested, selectPendingDeferredMailbox,
  transferWorkAuthority, transferWorkAuthorityInTx, WorkHandoffDoc,
} from "../packages/hub/src/work-handoff.js";
import { memberWorkStatus } from "../packages/hub/src/workspace-work-status.js";
import { createFakeAcpPipe, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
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
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req, sig) => {
    if (req.operation === "run" && req.mainBrain) {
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
    await hub.updateSettingsBlock("model", block.revision, {
      ...block.value,
      mainBrain: provider
        ? {
            provider,
            modelId: provider === "acp:pi" ? "anthropic/claude-sonnet-4" : "gemini-4-neon",
            thinkingLevel: "medium",
          }
        : undefined,
    }, BG);
  };
  return { fx, hub, acp, seenApiRequests, seenMainBrainPayloads, setBrainProvider };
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

    // Explicitly grant Kulo `supervisor` ("帮我盯") on `ticket:T-coder-1` in a live user turn.
    const supGrant = await transferWorkAuthority(harness, {
      caller: liveRootCaller, targetKey: "ticket:T-coder-1", kind: "ticket", topicId: "t-coder",
      initialOwnerId: "coder", mode: "supervisor", targetAgentId: "kulo",
      userText: "@Kulo 这个迁移任务帮我盯一下", now: now + 800,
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
    await transferWorkAuthority(hub.harness, {
      caller: liveKuloCaller, targetKey: "ticket:coder-task", kind: "ticket", topicId: coder.topicId,
      initialOwnerId: coder.id, mode: "supervisor", targetAgentId: "kulo",
      userText: "帮我盯着 Coder 的任务",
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

      const caller = resolveScheduleCallerFromState(st, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller, targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
        initialOwnerId: "designer", mode: "supervisor", targetAgentId: "kulo",
        userText: "@Kulo 帮我盯着新版图标设计", now: now + 35,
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
    const ownerGrant = await transferWorkAuthority(harness, {
      caller: liveKulo, targetKey: "ticket:T-sup-des", kind: "ticket", topicId: "t-designer",
      mode: "owner", targetAgentId: "kulo", userText: "@Kulo 这个图标任务接下来你来接手负责", now: now + 500,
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

      const rootCaller = resolveScheduleCallerFromState(st, { conversationId: rootCid, topicId: "root", isAutomaticTurn: false });
      await transferWorkAuthorityInTx(tx, {
        caller: rootCaller, targetKey: "ticket:T-des-named", kind: "ticket", topicId: "t-designer",
        initialOwnerId: "designer", mode: "supervisor", targetAgentId: "kulo",
        userText: "@Kulo 帮我盯一下品牌海报排版", now: now + 15,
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
});
