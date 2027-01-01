import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, ToolResultEntry, type Conversation, type Cursor, type EntryId, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { situationIdFromKey } from "../packages/hub/src/assistant-engine.js";
import type { StoredAssistantEvent } from "../packages/hub/src/assistant-ledger.js";
import { doesOutgoingMatchMatter, evaluateOutgoingResolution } from "../packages/hub/src/assistant-matter.js";
import { AssistantProactiveWakeService } from "../packages/hub/src/assistant-proactive.js";
import {
  AssistantDoc, createWatchRuleInDoc, ensureAssistantState,
  mergeOutgoingResolutionIntoSituationInDoc, settleOutgoingBatchInDoc, upsertAssistantCardInDoc, type AssistantDurableState,
} from "../packages/hub/src/assistant-state.js";
import { AppleHealthService } from "../packages/hub/src/connectors/apple-health-service.js";
import { createSqliteHealthEventLogPort } from "../packages/hub/src/connectors/health-watch-bridge.js";
import { bindHubHealthWatchBridge } from "../packages/hub/src/health-wiring.js";
import { computeNextConsumedPublications, computeNextSyncedEntryId, scanMainBrainDeltaEntries } from "../packages/hub/src/main-brain-acp-helpers.js";
import { buildMainBrainDeltaContext } from "../packages/hub/src/main-brain-delta-sync.js";
import { projectScopeKey } from "../packages/hub/src/main-brain-scope.js";
import { memoryScopedHistory } from "../packages/hub/src/native-memory-scope.js";
import {
  admitProactiveDeliveryInTx, inspectWakeTurnOutcome, listRecoverableProactiveDeliveries,
  ProactiveDeliveryDoc, proactiveDeliveryKey, publicationRef, wakeConsumptionRef,
} from "../packages/hub/src/proactive-delivery.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { extractCombinedMemberReplySlice, workerRelayKey, workerRelayOwnerKey } from "../packages/hub/src/scheduler-relay.js";
import { CoordinatorEventEntry, KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "../packages/hub/src/ui-cards.js";
import {
  computeDeliverableRevision, doesReplyReferenceTicket, evaluateWorkVerification,
  freezeTicketAcceptance, matchesCurrentDeliverableContent, readTicketDeliveryReceipt,
} from "../packages/hub/src/work-verification.js";
import { settleConversationTicketDeliveries } from "../packages/hub/src/workspace-workflow.js";
import { saveClientMember } from "./helpers/fixture-member.js";
import { makeAssistantEvent } from "./helpers/domain-fixtures.js";
import { createHubFixture, textTurn as txt } from "./helpers/hub-harness.js";
import { restoreLegacyTicket } from "./helpers/legacy-ticket.js";
import { installMockExternalWorker, mockChatClient } from "./helpers/mock-external-worker.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const idFn = (t: string) => t;
const reg = <T extends { close: () => unknown }>(x: T): T => (registerCleanup(() => x.close()), x);
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const asstMsg = (text: string) => ({ role: "assistant" as const, stopReason: "stop" as const, usage: ZERO_USAGE, content: [{ type: "text" as const, text }] });

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_ENV_TOKENS: "" });
});
afterEach(() => vi.restoreAllMocks());

describe("Astra Gate 1 R3 (#81) — All 8 Residual Counterexamples", () => {
  it("Row 4 (MF-04/05): tracks promises & completions strictly per anchor — A promises '我明天补充', then A replies '收到' & B replies '已完成' NEVER archives the card until A completes", () => {
    const t0 = 1_700_000_000_000, chatId = "oc_row4_dual";
    const mkEv = (id: string, direction: "incoming" | "outgoing", body: string, occurredAt: number, meta: Partial<NonNullable<StoredAssistantEvent["messageMeta"]>>): StoredAssistantEvent =>
      makeAssistantEvent({
        id, driverId: "lark-cli", appId: "lark:work", appLabel: "飞书", nativeEventId: `lark:im:${id}`, eventVersion: `v:${id}`,
        threadHint: chatId, sender: direction === "incoming" ? "同事" : "我", title: "产研推进群", body, occurredAt, direction,
        fidelity: "structured", messageMeta: { chatId, chatType: "group", ...meta },
      });

    const incA = mkEv("inc-a", "incoming", "请把认证架构图发一下", t0 + 10, { messageId: "om_a", messagePosition: "1" });
    const incB = mkEv("inc-b", "incoming", "计费接口联调好了吗", t0 + 20, { messageId: "om_b", messagePosition: "2" });
    const outA1Promise = mkEv("out-a1", "outgoing", "我明天补充", t0 + 100, { messageId: "om_out_1", replyToMessageId: "om_a", messagePosition: "3" });
    const outA2Ack = mkEv("out-a2", "outgoing", "收到", t0 + 200, { messageId: "om_out_2", replyToMessageId: "om_a", messagePosition: "4" });
    const outBComplete = mkEv("out-b1", "outgoing", "已完成", t0 + 300, { messageId: "om_out_3", replyToMessageId: "om_b", messagePosition: "5" });

    const evalPartial = evaluateOutgoingResolution({
      inOnly: [incA, incB], outgoing: [outA1Promise, outA2Ack, outBComplete],
      sourceApp: "lark:work", situationKey: `lark:work:${chatId}`, title: "产研推进群",
    });
    expect(evalPartial.replied).toBe(true);
    expect(evalPartial.settled).toBe(false);
    expect(evalPartial.settledMessageIds).toEqual(["om_b"]);
    expect(evalPartial.unsettledEvents?.map((e) => e.id)).toEqual(["inc-a"]);

    for (const incremental of [false, true]) {
      const doc = {
        revision: 1, enabled: true, mutedApps: [], backgroundModel: { mode: "off", revision: 1 },
        assistantRevision: 1, situations: {}, items: [],
      } as unknown as AssistantDurableState;
      ensureAssistantState(doc);
      doc.enabled = true;
      doc.lark = { enabled: true, selectedProfiles: ["work"] };
      const sitKey = `lark:work:${chatId}`, sitId = situationIdFromKey(sitKey);
      const card = upsertAssistantCardInDoc(doc, {
        situationId: sitId, situationKey: sitKey, kind: "fyi", sourceApp: "lark:work", sourceLabel: "飞书",
        title: "产研推进群", summary: "两条待回复事项",
        matterIdentity: { accountKey: "lark:work", chatId, messageId: "om_a" },
        incomingMessageIds: ["om_a", "om_b"], now: t0 + 30,
      });
      const runBatch = (events: StoredAssistantEvent[], ts: number) =>
        settleOutgoingBatchInDoc(doc, {
          ids: new Set([card.id]), cardlessSitIds: new Set(), out: events, redactSummary: idFn, ts,
          matches: (item, sit, ev) => {
            const openIds = [
              ...(sit?.incomingMessageIds ?? []),
              ...Object.entries(sit?.anchorPromises ?? {}).filter(([k, p]) => k !== "__situation__" && (p.completedAt ?? 0) < p.promisedAt).map(([k]) => k),
            ];
            return doesOutgoingMatchMatter({
              sourceApp: item.sourceApp, situationKey: sit?.key, title: item.title, minOccurredAt: item.updatedAt,
              matter: item.matterIdentity ?? sit?.matterIdentity, incomingMessageIds: openIds.length ? new Set(openIds) : undefined,
            }, ev);
          },
        });

      if (incremental) {
        runBatch([outA1Promise], t0 + 110);
        runBatch([outA2Ack], t0 + 210);
        runBatch([outBComplete], t0 + 310);
      } else {
        runBatch([outA1Promise, outA2Ack, outBComplete], t0 + 310);
      }

      expect(doc.items.map((i) => i.id)).toEqual([card.id]);
      expect(doc.items[0]?.kind).toBe("alert");
      expect(doc.situations[sitId]?.status).toBe("open");
      expect(doc.situations[sitId]?.incomingMessageIds).toEqual(["om_a"]);
      expect(doc.situations[sitId]?.anchorPromises?.om_a?.promisedAt).toBe(t0 + 100);
      expect(doc.situations[sitId]?.anchorPromises?.om_a?.completedAt).toBeUndefined();

      const outAComplete = mkEv("out-a3", "outgoing", "我已完成", t0 + 400, { messageId: "om_out_4", replyToMessageId: "om_a", messagePosition: "6" });
      runBatch([outAComplete], t0 + 410);
      expect(doc.items).toHaveLength(0);
      expect(doc.situations[sitId]?.status).toBe("resolved");

      const evalDone = evaluateOutgoingResolution({
        inOnly: [incA, incB], outgoing: [outA1Promise, outA2Ack, outBComplete, outAComplete],
        sourceApp: "lark:work", situationKey: sitKey, title: "产研推进群",
      });
      expect(evalDone.settled).toBe(true);
      expect(evalDone.settledMessageIds?.sort()).toEqual(["om_a", "om_b"]);
    }
  });

  it("Row 5 (MF-06): rejects negated, unexecuted, zero-execution, and requirement-restatement text across test, build, and comparison domains", () => {
    const mkTicket = (text: string): P.TicketRecord => {
      const t = {
        id: "T-ROW5", commandId: "cmd-row5", title: "性能优化与回归验证", goal: "修复连接池泄漏", scope: "src/",
        acceptance: "必须通过测试、完成构建并提供修改前后对比", role: "coder", status: "ready" as const,
        envId: "local", workspaceDir: ".", workerConversationId: 21, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: text, deliverable: text, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    const exactNeg = evaluateWorkVerification({ ticket: mkTicket("测试未通过，构建未完成，前后对比未提供"), authorizationCurrent: true, now: 10 });
    expect(exactNeg.verdict).not.toBe("accepted");
    expect(exactNeg.criteria.find((c) => c.id === "acceptance:test_evidence")?.result).not.toBe("passed");
    expect(exactNeg.criteria.find((c) => c.id === "acceptance:build_evidence")?.result).not.toBe("passed");
    expect(exactNeg.criteria.find((c) => c.id === "acceptance:comparison_evidence")?.result).not.toBe("passed");

    const negTestOnly = evaluateWorkVerification({
      ticket: mkTicket("测试未通过；项目构建成功 (built in 1.2s)；前后对比：变更前 120ms vs 变更后 35ms"),
      authorizationCurrent: true, now: 11,
    });
    expect(negTestOnly.verdict).not.toBe("accepted");
    expect(negTestOnly.criteria.find((c) => c.id === "acceptance:test_evidence")?.result).toBe("failed");

    const negBuildOnly = evaluateWorkVerification({
      ticket: mkTicket("单元测试全部通过 (12 passed, 0 failed)；构建未完成；前后对比：变更前 120ms vs 变更后 35ms"),
      authorizationCurrent: true, now: 12,
    });
    expect(negBuildOnly.verdict).not.toBe("accepted");
    expect(negBuildOnly.criteria.find((c) => c.id === "acceptance:build_evidence")?.result).not.toBe("passed");

    const negCompOnly = evaluateWorkVerification({
      ticket: mkTicket("单元测试全部通过 (12 passed, 0 failed)；项目构建成功 (built in 1.2s)；前后对比未提供"),
      authorizationCurrent: true, now: 13,
    });
    expect(negCompOnly.verdict).not.toBe("accepted");
    expect(negCompOnly.criteria.find((c) => c.id === "acceptance:comparison_evidence")?.result).toBe("unverifiable");

    for (const bad of [
      "测试运行结束：0 passed, 0 failed；构建未执行；尚未提供对比",
      "零执行；尚未构建；对比报告：暂无",
      "验收要求：必须通过测试、完成构建并提供修改前后对比",
      "下一步需要通过全部单元测试并完成生产构建，同时输出前后对比数据",
    ]) {
      expect(evaluateWorkVerification({ ticket: mkTicket(bad), authorizationCurrent: true, now: 14 }).verdict).not.toBe("accepted");
    }
  });

  it("Row 6, Row 7 & Row 8 (MF-07 & MF-08b): eliminates 8-char sliding window false delivery, splits combined relay review/delivery per member, and allocates unique ticket IDs for concurrent sequential chain advances", async () => {
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: (_req, idx) => txt(`ok-${idx}`) });
    const mockCli = mockChatClient("opencode", "local");
    installMockExternalWorker(fx, {
      clients: [mockCli],
      onRun: ({ request }) => ({ text: `报告：已完成 ${request.taskId}，单元测试全部通过 (9 passed, 0 failed)` }),
    });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r3-proj", name: "Gate1R3Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r3-proj`, createDirectory: true,
    });

    // Row 6: Deferred Auth ticket MUST NOT be falsely marked delivered by Billing reply sharing 8 chars "模块核查完成全部"
    const pHash = await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkReadyTicket = async (id: string, title: string, roleName: string, summary: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "模块检查", scope: "src/", role: roleName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: roleName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 500 + Number(id.replace(/\D+/g, "")), runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, latestReport: { state: "ready" as const, summary, deliverable: summary, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const authTk = await mkReadyTicket("T-AUTH-01", "认证安全核查", "Alice", "认证模块核查完成，全部检查项均已就绪。");
      const billTk = await mkReadyTicket("T-BILL-02", "计费账单核查", "Bob", "计费模块核查完成，全部账单对账无误。");
      expect(matchesCurrentDeliverableContent("计费模块核查完成，全部账单对账无误。", authTk)).toBe(false);
      expect(doesReplyReferenceTicket("计费模块核查完成，全部账单对账无误。", authTk)).toBe(false);

      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind, data: { ticketId: authTk.id, runEpoch: 1, requestId: `kulo:relay:${authTk.id}:1`, relayKey: authTk.finalRelay!.key, at: now + 1 },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [`kulo:relay:${authTk.id}:1`] }, model: [asstMsg("稍后再看")],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind, data: { ticketId: billTk.id, runEpoch: 1, requestId: `kulo:relay:${billTk.id}:1`, relayKey: billTk.finalRelay!.key, at: now + 2 },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [`kulo:relay:${billTk.id}:1`] },
        model: [asstMsg("计费模块核查完成，全部账单对账无误。")],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg("日志模块核查完成，全部指标正常。")],
      } as never);
      return hash;
    }, BG);

    const r6Settled = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(r6Settled.deliveredTicketIds).toEqual(["T-BILL-02"]);
    expect(readTicketDeliveryReceipt((await fx.hub.harness.snapshot(KuloStateDoc, BG))!.tickets["T-AUTH-01"]!)).toBeUndefined();

    // Row 7(a) & Row 7(b): Combined relay per-member delivery & rejection attribution
    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const ownerKey = await workerRelayOwnerKey(tx, cid);
      const mkPair = async (id: string, title: string, memberName: string, summary: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "合并回传核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `m-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 600 + Number(id.slice(-1)), runEpoch: 1, createdAt: now + 10, updatedAt: now + 10,
          relayOwnerKey: ownerKey, latestReport: { state: "ready" as const, summary, deliverable: summary, at: now + 10 },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now: now + 10 });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };
      const c1 = await mkPair("T-R7A-1", "认证令牌轮换", "Alice", "JWT RS256 令牌轮换已上线。");
      const c2 = await mkPair("T-R7A-2", "计费发票导出", "Bob", "PDF 账单导出流水线已就绪。");
      const reqA = `kulo:relay:${c1.id}:1`;
      st.tickets[c1.id]!.finalRelay!.combined = [{ ticketId: c2.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(c2), key: c2.finalRelay!.key }];
      st.tickets[c2.id]!.finalRelay!.combinedPrimary = { ticketId: c1.id, runEpoch: 1, requestId: reqA };
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind,
        data: {
          ticketId: c1.id, runEpoch: 1, requestId: reqA, relayKey: c1.finalRelay!.key, deliverableRevision: computeDeliverableRevision(c1),
          combinedMembers: [c1, c2].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
          at: now + 11,
        },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: pHash, relayRequestIds: [reqA] },
        model: [asstMsg("第一单（Alice 负责的认证令牌轮换）已核对完成并正式交付：JWT RS256 令牌轮换已上线。")],
      } as never);

      const d1 = await mkPair("T-R7B-3", "缓存预热模块", "Carol", "Redis 预热通过全部单测 (6 passed, 0 failed)。");
      const d2 = await mkPair("T-R7B-4", "搜索索引模块", "Dave", "索引脚本已调整。");
      const reqB = `kulo:relay:${d1.id}:1`;
      st.tickets[d1.id]!.finalRelay!.combined = [{ ticketId: d2.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(d2), key: d2.finalRelay!.key }];
      st.tickets[d2.id]!.finalRelay!.combinedPrimary = { ticketId: d1.id, runEpoch: 1, requestId: reqB };
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind,
        data: {
          ticketId: d1.id, runEpoch: 1, requestId: reqB, relayKey: d1.finalRelay!.key, deliverableRevision: computeDeliverableRevision(d1),
          combinedMembers: [d1, d2].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
          at: now + 12,
        },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: pHash, relayRequestIds: [reqB] },
        model: [asstMsg("T-R7B-3（Carol）验证通过并交付；但 T-R7B-4（Dave）测试未通过，缺少测试证据，需要返工。")],
      } as never);
    }, BG);

    const r7Settled = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(r7Settled.deliveredTicketIds.sort()).toEqual(["T-R7A-1", "T-R7B-3"]);
    const stAfterR7 = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(stAfterR7.tickets["T-R7A-1"]!)).toBeDefined();
    expect(readTicketDeliveryReceipt(stAfterR7.tickets["T-R7A-2"]!)).toBeUndefined();
    expect(stAfterR7.tickets["T-R7A-2"]?.delegation?.review?.runEpoch).toBe(1);
    expect(stAfterR7.tickets["T-R7A-2"]?.verification?.verdict).toBe("accepted");
    expect(stAfterR7.tickets["T-R7B-3"]?.verification?.verdict).toBe("accepted");
    expect(readTicketDeliveryReceipt(stAfterR7.tickets["T-R7B-3"]!)).toBeDefined();
    expect(stAfterR7.tickets["T-R7B-4"]?.verification?.verdict).toBe("rework");
    expect(readTicketDeliveryReceipt(stAfterR7.tickets["T-R7B-4"]!)).toBeUndefined();

    // Row 8: Two independent sequential chains advancing in ONE settlement transaction MUST allocate unique IDs
    const memA1 = await saveClientMember(fx.hub, "Chain1Arch", mockCli);
    const memB1 = await saveClientMember(fx.hub, "Chain1Build", mockCli);
    const memA2 = await saveClientMember(fx.hub, "Chain2Arch", mockCli);
    const memB2 = await saveClientMember(fx.hub, "Chain2Build", mockCli);

    const { src1Id, src2Id } = await fx.hub.harness.commit(async (tx) => {
      const s1 = await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: "kulo.user",
        data: {
          kuloContentVersion: 1, text: "链1：先 Chain1Arch 再 Chain1Build", attachments: [], createdAt: now + 30,
          agentDispatchIntent: { version: 1, sequential: true, targets: [{ agentId: memA1.id, name: "Chain1Arch" }, { agentId: memB1.id, name: "Chain1Build" }] },
        },
      });
      const s2 = await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: "kulo.user",
        data: {
          kuloContentVersion: 1, text: "链2：先 Chain2Arch 再 Chain2Build", attachments: [], createdAt: now + 31,
          agentDispatchIntent: { version: 1, sequential: true, targets: [{ agentId: memA2.id, name: "Chain2Arch" }, { agentId: memB2.id, name: "Chain2Build" }] },
        },
      });
      (await tx.doc(KuloStateDoc)).pausedChats = { [String(cid)]: [] };
      return { src1Id: Number(s1.id), src2Id: Number(s2.id) };
    }, BG);

    // Both sequences were already authorized before the switch to private assignments.
    const chain1Stage1 = await restoreLegacyTicket(fx, {
      commandId: "cmd-r8-c1-s1", title: "Chain1Stage1", goal: "链1阶段1", scope: "src/",
      projectId: proj.id, memberId: memA1.id, originConversationId: cid, originTurn: { conversationId: cid, inputEntryIds: [src1Id] },
    });
    const chain2Stage1 = await restoreLegacyTicket(fx, {
      commandId: "cmd-r8-c2-s1", title: "Chain2Stage1", goal: "链2阶段1", scope: "src/",
      projectId: proj.id, memberId: memA2.id, originConversationId: cid, originTurn: { conversationId: cid, inputEntryIds: [src2Id] },
    });

    await waitFor(async () => {
      const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
      const t1 = st.tickets[chain1Stage1.id], t2 = st.tickets[chain2Stage1.id];
      return t1?.status === "ready" && t1.activeTaskId === undefined && t2?.status === "ready" && t2.activeTaskId === undefined;
    });

    const expectedNextNum = await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      delete st.pausedChats;
      const baseNum = st.nextTicketNumber;
      for (const s1 of [st.tickets[chain1Stage1.id]!, st.tickets[chain2Stage1.id]!]) {
        expect(s1.executionVersion).toBe("member-v1");
        expect(s1.executionRoute).toBeUndefined();
        expect(s1.memberExecution?.sourceEntryId).toBe(s1.id === chain1Stage1.id ? src1Id : src2Id);
        s1.finalRelay = { runEpoch: 1, taskId: s1.finalRelay?.taskId ?? 1, key: workerRelayKey(s1), state: "submitted" };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind, data: { ticketId: s1.id, runEpoch: 1, requestId: `kulo:relay:${s1.id}:1`, relayKey: s1.finalRelay.key, at: now + 40 },
        } as never);
      }
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind,
        data: { projectScope: pHash, relayRequestIds: [`kulo:relay:${chain1Stage1.id}:1`, `kulo:relay:${chain2Stage1.id}:1`] },
        model: [asstMsg(`已复核 ${chain1Stage1.id} 与 ${chain2Stage1.id} 两项第一阶段成果并交付。`)],
      } as never);
      return baseNum;
    }, BG);

    const r8Settled = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    const idA = `T-${String(expectedNextNum).padStart(4, "0")}`, idB = `T-${String(expectedNextNum + 1).padStart(4, "0")}`;
    expect(new Set(r8Settled.advancedTicketIds)).toEqual(new Set([idA, idB]));
    const stAfterR8 = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(stAfterR8.tickets[idA]).toBeDefined();
    expect(stAfterR8.tickets[idB]).toBeDefined();
    expect(stAfterR8.tickets[idA]!.memberExecution?.memberId).not.toBe(stAfterR8.tickets[idB]!.memberExecution?.memberId);
    expect(stAfterR8.nextTicketNumber).toBe(expectedNextNum + 2);
  });

  it("Row 9 (MF-09): never treats paginated read exceptions or >64-page unexhausted scans as empty/uncertain when silent reply or publication exists", async () => {
    const now = Date.now();
    const { hub } = await createHubFixture({ enableLocalEnv: false, respond: () => txt("ok") });
    const conv = hub.rootConversation, cid = Number(conv.id);

    const wakeReq1 = "kulo:assistant-wake:row9-silent";
    const wakeEntry1 = await hub.harness.commit(async (tx) => {
      const w = await tx.appendEntry(conv.id, {
        kind: CoordinatorEventEntry.kind, data: { wakeId: "row9-silent", requestId: wakeReq1 }, model: [{ role: "user", content: "[KULO_ASSISTANT_WAKE]" }],
      } as never);
      await tx.appendEntry(conv.id, {
        kind: AssistantEntry.kind, data: { wakeRequestId: wakeReq1 },
        model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "[COORDINATOR_OK]" }] }],
      } as never);
      return Number(w.id);
    }, BG);

    const origConversation = hub.harness.conversation.bind(hub.harness);
    let entriesOverride: ((orig: Conversation["entries"], ...args: Parameters<Conversation["entries"]>) => ReturnType<Conversation["entries"]>) | undefined;
    vi.spyOn(hub.harness, "conversation").mockImplementation(async (targetId, ctx) => {
      const h = await origConversation(targetId, ctx);
      if (!h || Number(targetId) !== cid || !entriesOverride) return h;
      const rawEntries = h.entries.bind(h);
      return new Proxy(h, {
        get(target, prop, receiver) {
          if (prop === "entries" && entriesOverride) return (...args: Parameters<Conversation["entries"]>) => entriesOverride!(rawEntries, ...args);
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    entriesOverride = async (orig, filter, limit, cursor, ctx) => {
      if (filter?.minEntryId !== undefined) throw new Error("simulated_sqlite_page_io_error");
      return orig(filter, limit, cursor, ctx);
    };
    const errOutcome = await inspectWakeTurnOutcome(hub.harness, {
      wakeId: "row9-silent", conversationId: cid, wakeEntryId: wakeEntry1, requestId: wakeReq1, contextOnly: true,
    }, { timedOut: true }, BG);
    expect(errOutcome).toMatchObject({ kind: "in_flight", reason: "read_error" });

    entriesOverride = undefined;
    const okOutcome = await inspectWakeTurnOutcome(hub.harness, {
      wakeId: "row9-silent", conversationId: cid, wakeEntryId: wakeEntry1, requestId: wakeReq1, contextOnly: true,
    }, { timedOut: true }, BG);
    expect(okOutcome).toMatchObject({ kind: "silent_decided", reason: "coordinator_ok" });

    const wakeReq2 = "kulo:assistant-wake:row9-empty-with-pub";
    const { wakeEntry2, pubEntry2, emptyAns2 } = await hub.harness.commit(async (tx) => {
      const w = await tx.appendEntry(conv.id, {
        kind: CoordinatorEventEntry.kind, data: { wakeId: "row9-empty-with-pub", requestId: wakeReq2 }, model: [{ role: "user", content: "[KULO_ASSISTANT_WAKE]" }],
      } as never);
      await tx.appendEntry(conv.id, {
        kind: AssistantEntry.kind, data: { wakeRequestId: wakeReq2 },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-row9-pub", name: "kulo_publish", arguments: {} }] }],
      } as never);
      const p = await tx.appendEntry(ContentPublicationEntry, conv.id, {
        data: {
          parts: [{ type: "markdown", partId: "row9-p1", text: "通过工具正式发布的长周期简报" }],
          fallbackText: "通过工具正式发布的长周期简报", source: { conversationId: cid, callId: "tc-row9-pub" }, createdAt: now,
        } as unknown as ContentPublicationData & JsonObject,
      });
      const ans = await tx.appendEntry(conv.id, {
        kind: AssistantEntry.kind, data: { wakeRequestId: wakeReq2 },
        model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "" }] }],
      } as never);
      await tx.createSubmission({ type: "write", status: "done", conversationId: conv.id, requestId: `acp:${cid}:${wakeReq2}`, entry: ans.id });
      return { wakeEntry2: Number(w.id), pubEntry2: Number(p.id), emptyAns2: Number(ans.id) };
    }, BG);

    const noiseItem: EntryRecord = {
      id: (wakeEntry2 + 1) as EntryId, conversationId: conv.id, kind: KuloUserEntry.kind,
      data: { kuloContentVersion: 1, text: "intervening", attachments: [], createdAt: now },
    };
    entriesOverride = async (orig, filter, limit, cursor, ctx) => {
      if (filter?.minEntryId === ((wakeEntry2 + 1) as EntryId) && filter?.maxEntryId === (emptyAns2 as EntryId)) {
        return { items: [noiseItem], next: "fake-more-pages" as unknown as Cursor };
      }
      return orig(filter, limit, cursor, ctx);
    };
    expect(await inspectWakeTurnOutcome(hub.harness, {
      wakeId: "row9-empty-with-pub", conversationId: cid, wakeEntryId: wakeEntry2, requestId: wakeReq2, contextOnly: true,
    }, {}, BG)).toMatchObject({ kind: "in_flight", reason: "scan_unexhausted" });

    entriesOverride = async (orig, filter, limit, cursor, ctx) => {
      if (filter?.order === "ascending" && filter?.minEntryId === ((wakeEntry2 + 1) as EntryId) && filter?.maxEntryId === (emptyAns2 as EntryId)) {
        return { items: [noiseItem], next: "fake-more-pages" as unknown as Cursor };
      }
      return orig(filter, limit, cursor, ctx);
    };
    expect(await inspectWakeTurnOutcome(hub.harness, {
      wakeId: "row9-empty-with-pub", conversationId: cid, wakeEntryId: wakeEntry2, requestId: wakeReq2, contextOnly: true,
    }, {}, BG)).toMatchObject({ kind: "published", reason: "content_published", publicationRef: publicationRef(cid, pubEntry2) });
  });

  it("Row 11 (MF-10): preserves Apple Health one-shot reminders while AppleHealthService is in 'health_starting' and recovers them once health service finishes starting", async () => {
    const now = Date.now();
    const { hub } = await createHubFixture({ quietHours: false, enableLocalEnv: false, respond: () => txt("ok") });
    const rootConv = hub.rootConversation, rootCid = Number(rootConv.id);
    const healthDir = useTempDir("row11-health-boot-");

    const preBootHealth = new AppleHealthService({ stateDir: healthDir, identityDir: healthDir, canWrite: () => true });
    const ownerCfg: P.AppleHealthOwnerConfig = {
      enabled: true, aiAccessEnabled: true, retentionDays: 30, allowedCategories: [...P.APPLE_HEALTH_CATEGORIES],
    };
    await preBootHealth.start(ownerCfg);
    const epoch = preBootHealth.getClearState().clearEpoch;

    const onceRule = await hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      doc.appleHealth = ownerCfg;
      const r = createWatchRuleInDoc(doc, { label: "晨间静息心率一次性提醒", mode: "once", apps: ["apple-health"], keywords: ["sleep"] }, now);
      doc.watchRules!.find((x) => x.id === r.id)!.status = "triggered";
      return r;
    }, BG);

    preBootHealth.store.withWriteTransaction((db) => {
      createSqliteHealthEventLogPort(() => db).recordDelivered({
        eventKey: `health:sleep_synced:2026-12-25:day:${encodeURIComponent(onceRule.id)}:ep:${epoch}`,
        eventType: "sleep_synced", ruleId: onceRule.id, topicId: "root", clearEpoch: epoch, notifiedRevision: 1, triggeredAt: now + 5,
      });
    });
    await preBootHealth.close();

    const bootingHealth = reg(new AppleHealthService({ stateDir: healthDir, identityDir: healthDir, canWrite: () => true }));
    expect(bootingHealth.isDegraded()).toBe(true);

    const wakeId = "wake-row11-health-boot", recKey = proactiveDeliveryKey(wakeId, "root", 1);
    await hub.harness.commit(async (tx) => {
      await admitProactiveDeliveryInTx(tx, {
        wakeId, target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_row11_health", situationKey: `health:sleep_synced:2026-12-25:day:root:ep:${epoch}`,
        sourceApp: "apple-health", sourceLabel: "Apple Health", title: "Kulo", summary: "你有一条新的健康与训练更新",
        privateContext: true, skipAssistantCard: true, ruleIds: [onceRule.id],
        sourceEventIds: ["health:sleep_synced:2026-12-25:day"],
        sourceEventVersions: { "health:sleep_synced:2026-12-25:day": "1" },
        sourceEpochs: { "health:sleep_synced:2026-12-25:day": String(epoch) },
        requestId: `kulo:assistant-wake:${wakeId}`, createdAt: now + 10, updatedAt: now + 10,
      });
    }, BG);

    const emittedNotifs: P.MainSessionNotificationEvent[] = [];
    let verifyHealthFn: ReturnType<typeof bindHubHealthWatchBridge>["verifySourceEvents"] | undefined;
    const wakeSvc = reg(new AssistantProactiveWakeService({
      harness: hub.harness, redact: idFn, agentName: () => "Kulo", canMutateState: () => true, isVoiceCallActive: () => false,
      queueChat: (_t, fn) => fn(), resolveWatchedTopic: async (topicId) => ({ topicId, conversation: rootConv }),
      resumeIfNotRecovering: () => hub.harness.resume(), onItemsChanged: () => {}, onTopicsChanged: () => {},
      emitNotification: (ev) => emittedNotifs.push(ev),
      verifySourceEvents: (ids, versions, ctx) => verifyHealthFn ? verifyHealthFn(ids, versions, ctx) : Promise.resolve("unavailable" as const),
    }));
    const bridgeBinding = reg(bindHubHealthWatchBridge({ appleHealth: bootingHealth, harness: hub.harness, proactiveWake: wakeSvc }));
    verifyHealthFn = bridgeBinding.verifySourceEvents;

    expect(await bridgeBinding.verifySourceEvents(["health:sleep_synced:2026-12-25:day"], { "health:sleep_synced:2026-12-25:day": "1" }, {
      ruleIds: [onceRule.id], sourceEpochs: { "health:sleep_synced:2026-12-25:day": String(epoch) },
    })).toBe("unavailable");

    await wakeSvc.reconcilePendingDeliveries(BG);
    const duringBootRec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records![recKey]!;
    expect(duringBootRec.reviewOutcome).toBe("pending");
    expect(listRecoverableProactiveDeliveries(await hub.harness.snapshot(ProactiveDeliveryDoc, BG)).map((r) => r.key)).toContain(recKey);
    expect(emittedNotifs).toHaveLength(0);

    await bootingHealth.start(ownerCfg);
    const afterReadyRec = (await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records![recKey]!;
    expect(afterReadyRec.reviewOutcome).not.toBe("cancelled");
    expect(afterReadyRec.deliveryStatus).toBe("published");
    expect(emittedNotifs.some((n) => n.id === `asst-wake-comp:${wakeId}:1`)).toBe(true);
  });

  it("Row 12 (MF-11): adopts current authorized conversation watermarks over stale Pi project bindings (no missed #42) and clamps both watermarks on 20-page ceiling so #1353–1405 are never skipped", async () => {
    const now = Date.now();
    const { hub } = await createHubFixture({ enableLocalEnv: false, respond: () => txt("ok") });

    const convA = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const cidA = Number(convA.id);
    let id41 = 0, id42 = 0, id43 = 0;
    await hub.harness.commit(async (tx) => {
      for (let i = 1; i <= 41; i++) {
        const e = await tx.appendEntry(KuloUserEntry, convA.id, {
          data: { kuloContentVersion: 1, text: `历史消息#${i}`, attachments: [], createdAt: now + i, projectScope: "proj-cur:rev2" } as never,
          model: [{ role: "user", content: `历史消息#${i}`, timestamp: now + i }],
        });
        if (i === 41) id41 = Number(e.id);
      }
      const e42 = await tx.appendEntry(KuloUserEntry, convA.id, {
        data: { kuloContentVersion: 1, text: "关键未读指令#42：切回Pi后必须读到", attachments: [], createdAt: now + 42, projectScope: "proj-cur:rev2" } as never,
        model: [{ role: "user", content: "关键未读指令#42：切回Pi后必须读到", timestamp: now + 42 }],
      });
      id42 = Number(e42.id);
      for (let k = 0; k < 18; k++) {
        await tx.appendEntry(ContentPublicationEntry, convA.id, {
          data: {
            parts: [{ type: "markdown", partId: `r12a-pub-${k}`, text: `项目简报 ${k}` }],
            fallbackText: `项目简报 ${k}`, createdAt: now + 50 + k, projectScope: "proj-cur:rev2",
          } as unknown as ContentPublicationData & JsonObject,
        });
      }
      const e43 = await tx.appendEntry(KuloUserEntry, convA.id, {
        data: { kuloContentVersion: 1, text: "当前回合输入#43", attachments: [], createdAt: now + 90, projectScope: "proj-cur:rev2" } as never,
        model: [{ role: "user", content: "当前回合输入#43", timestamp: now + 90 }],
      });
      id43 = Number(e43.id);
    }, BG);

    const scan12A = await scanMainBrainDeltaEntries({
      conv: convA, cid: cidA, tail: true, sameClient: false,
      prev: { clientId: "pi:local", envId: "local", sessionId: "pi-stale-old-proj", projectScope: "proj-old:rev1", syncedThroughEntryId: 10, consumedPublicationThroughEntryId: 10 },
      watermarks: { projectScope: "proj-cur:rev2", syncedThroughEntryId: id41, consumedPublicationThroughEntryId: id41 },
      projectScope: "proj-cur:rev2", memoryScope: undefined, inputEntryIds: [id43], consumedPubRefsSet: new Set(),
      isPublicationEntry: (e) => ContentPublicationEntry.is(e), applyMemoryScope: memoryScopedHistory, ctx: BG,
    });
    expect(scan12A.pageEntries.map((e) => Number(e.id))).toContain(id42);
    const delta12A = buildMainBrainDeltaContext({
      conversationId: cidA, orderedEntries: scan12A.pageEntries, excludeEntryIds: new Set([id43]), queuedInputEntryIds: new Set(),
      prevSyncedThroughEntryId: id41, prevConsumedPubThroughEntryId: id41,
      unscannedForegroundMinId: scan12A.unscannedForegroundMinId, unscannedPublicationMinId: scan12A.unscannedPublicationMinId,
      resetSession: true, envs: [], redact: idFn, projectScope: "proj-cur:rev2",
    });
    expect(delta12A.deltaPrefix).toContain("关键未读指令#42：切回Pi后必须读到");

    const convB = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const cidB = Number(convB.id), pubIdByIndex = new Map<number, number>();
    let base40Id = 0, ceiling1320Id = 0;
    await hub.harness.commit(async (tx) => {
      for (let i = 1; i <= 40; i++) {
        const e = await tx.appendEntry(KuloUserEntry, convB.id, {
          data: { kuloContentVersion: 1, text: `基线#${i}`, attachments: [], createdAt: now + i },
          model: [{ role: "user", content: `基线#${i}`, timestamp: now + i }],
        });
        if (i === 40) base40Id = Number(e.id);
      }
      for (let i = 41; i <= 1_320; i++) {
        const e = await tx.appendEntry(convB.id, {
          kind: AssistantEntry.kind, data: { projectScope: null },
          model: [{ role: "assistant", provider: "acp:antigravity", content: [] }],
        } as never);
        if (i === 1_320) ceiling1320Id = Number(e.id);
      }
      for (let i = 1_321; i <= 1_420; i++) {
        const p = await tx.appendEntry(ContentPublicationEntry, convB.id, {
          data: {
            parts: [{ type: "markdown", partId: `p-${i}`, text: `PUB_MARKER_${i}` }],
            fallbackText: `PUB_MARKER_${i}`, createdAt: now + i, projectScope: null,
          } as unknown as ContentPublicationData & JsonObject,
        });
        pubIdByIndex.set(i, Number(p.id));
      }
    }, BG);

    let synced = base40Id, pubThrough = base40Id, pubRefs: string[] = [];
    const seenMarkers = new Set<number>();

    for (let turnIdx = 1; turnIdx <= 4; turnIdx++) {
      const userId = await hub.harness.commit(async (tx) => {
        const u = await tx.appendEntry(KuloUserEntry, convB.id, {
          data: { kuloContentVersion: 1, text: `第${turnIdx}轮追问`, attachments: [], createdAt: now + 2_000 + turnIdx },
          model: [{ role: "user", content: `第${turnIdx}轮追问`, timestamp: now + 2_000 + turnIdx }],
        });
        return Number(u.id);
      }, BG);

      const isFirstRebuild = turnIdx === 1, refsSet = new Set(pubRefs);
      const scan = await scanMainBrainDeltaEntries({
        conv: convB, cid: cidB, tail: isFirstRebuild, sameClient: !isFirstRebuild,
        prev: { clientId: "pi:local", envId: "local", sessionId: "pi-s1", syncedThroughEntryId: synced, consumedPublicationThroughEntryId: pubThrough, consumedPublicationRefs: pubRefs, projectScope: undefined },
        watermarks: { syncedThroughEntryId: synced, consumedPublicationThroughEntryId: pubThrough, consumedPublicationRefs: pubRefs, projectScope: undefined },
        projectScope: undefined, memoryScope: undefined, inputEntryIds: [userId], consumedPubRefsSet: refsSet,
        isPublicationEntry: (e) => ContentPublicationEntry.is(e),
        isOwnMainBrainAssistantEntry: (e) => AssistantEntry.is(e) && P.isMainBrainProviderId((e.model?.[0] as { provider?: unknown } | undefined)?.provider),
        applyMemoryScope: memoryScopedHistory, ctx: BG,
      });

      const delta = buildMainBrainDeltaContext({
        conversationId: cidB, consumedPublicationRefs: refsSet, prevSyncedThroughEntryId: synced, prevConsumedPubThroughEntryId: pubThrough,
        unscannedForegroundMinId: scan.unscannedForegroundMinId, unscannedPublicationMinId: scan.unscannedPublicationMinId,
        orderedEntries: scan.pageEntries, excludeEntryIds: new Set([userId]), queuedInputEntryIds: new Set(),
        resetSession: isFirstRebuild, envs: [], redact: idFn, projectScope: null,
      });
      for (let m = 1_321; m <= 1_420; m++) if (delta.deltaPrefix.includes(`PUB_MARKER_${m}`)) seenMarkers.add(m);

      const effVerifiedNoFg = scan.scannedThroughEntryId !== undefined && (!delta.firstSkippedUserId || scan.scannedThroughEntryId < delta.firstSkippedUserId)
        ? Math.max(scan.verifiedNoForegroundThroughId ?? 0, scan.scannedThroughEntryId)
        : scan.verifiedNoForegroundThroughId;

      synced = computeNextSyncedEntryId({
        sameClient: !isFirstRebuild, sameScope: true, prevSyncedThroughEntryId: synced, inputEntryIds: [userId],
        fallbackInputEntryId: delta.fallbackInputEntryId, highestReplayedEntryId: delta.highestReplayedEntryId,
        verifiedNoForegroundThroughId: effVerifiedNoFg, firstSkippedUserId: delta.firstSkippedUserId,
      })!;
      const nextPub = computeNextConsumedPublications({
        sameClient: !isFirstRebuild, sameScope: true, conversationId: cidB, inputEntryIds: [userId],
        prevRefs: pubRefs, prevThroughEntryId: pubThrough, replayedRefs: delta.replayedPublicationRefs,
        scannedThroughEntryId: scan.contiguousPubScannedThroughId, firstSkippedPublicationId: delta.firstSkippedPublicationId,
        wakeRefFn: wakeConsumptionRef,
      });
      pubThrough = nextPub.consumedPublicationThroughEntryId!;
      pubRefs = nextPub.consumedPublicationRefs ?? [];

      if (turnIdx === 1) {
        expect(delta.replayedPublicationRefs).toContain(`pub:${cidB}:${pubIdByIndex.get(1_420)!}`);
        expect(synced).toBe(ceiling1320Id);
        expect(pubThrough).toBe(ceiling1320Id);
      }
    }

    const missing: number[] = [];
    for (let m = 1_321; m <= 1_420; m++) if (!seenMarkers.has(m)) missing.push(m);
    expect(missing).toEqual([]);
    expect(pubThrough).toBeGreaterThanOrEqual(pubIdByIndex.get(1_420)!);
  });
});

describe("Astra Gate 1 R4 (#88) — All 5 Residual Counterexamples", () => {
  it("R4 Row 4 (MF-04/05): persists pre-card & mid-inference per-anchor promises when batch replied=false (B unanswered) so later A '收到' + B '已完成' NEVER archives the card", async () => {
    const t0 = Date.now(), chatId = "oc_r4_row4_precard";
    let llmHook: (() => Promise<void>) | undefined;
    const fx = await createHubFixture({ enableLocalEnv: false, respond: () => txt("ok") });
    await fx.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.enabled = true;
      doc.lark = { enabled: true, selectedProfiles: ["work"] };
    }, BG);
    vi.spyOn(fx.hub.ambientModel, "completeZeroToolJson").mockImplementation(async () => {
      await llmHook?.();
      return JSON.stringify({ action: "upsert_card", kind: "fyi", title: "产研推进群", summary: "有待跟进群消息" });
    });

    const ingest = async (suffix: string, events: P.RawConnectorEvent[]) => {
      const res = await fx.hub.assistantLedger.ingestBatch(
        "local",
        { batchId: `b-${suffix}`, driverId: "lark-cli", streamId: `r4:lark:work`, sourceEpoch: "v1", cursorAfter: suffix, events },
        idFn,
      );
      return res.inserted;
    };

    // Case A: Pre-card promise on A while B is still unanswered (`replied === false`).
    const insertedIn1 = await ingest("in1", [
      { nativeEventId: "ev-a", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "同事甲", title: "产研推进群", body: "请把认证架构图发一下", occurredAt: t0 + 10, direction: "incoming", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r4_a", messagePosition: "1" } },
      { nativeEventId: "ev-b", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "同事乙", title: "产研推进群", body: "计费接口联调好了吗", occurredAt: t0 + 20, direction: "incoming", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r4_b", messagePosition: "2" } },
    ]);
    await ingest("out-pre-a", [
      { nativeEventId: "ev-out-a1", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "产研推进群", body: "我明天补充", occurredAt: t0 + 50, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r4_out1", replyToMessageId: "om_r4_a", messagePosition: "3" } },
    ]);

    const sitKey1 = `lark:work:${chatId}`, sitId1 = situationIdFromKey(sitKey1);
    const savedDigest1 = await fx.hub.assistantLedger.recordDigest({
      createdAt: t0 + 60, appId: "lark:work", appLabel: "飞书", threadHint: chatId, category: "work",
      disposition: "notify_brain", urgency: "normal", digest: "两条群消息待处理", eventIds: insertedIn1.map((e) => e.id), situationKey: sitKey1,
    }, idFn);
    fx.hub.assistantCoordinator.enqueueEscalation({ digest: savedDigest1, events: insertedIn1 });
    await fx.hub.assistantCoordinator.waitIdle();

    const snapAfterCard1 = (await fx.hub.harness.snapshot(AssistantDoc, BG))!;
    expect(snapAfterCard1.items.some((i) => i.situationId === sitId1)).toBe(true);
    expect(snapAfterCard1.situations[sitId1]?.anchorPromises?.om_r4_a?.promisedAt).toBe(t0 + 50);

    // Post-card: A replies "收到" and B replies "已完成" -> MUST NOT archive card!
    const postReplies1 = await ingest("out-post-1", [
      { nativeEventId: "ev-out-a2", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "产研推进群", body: "收到", occurredAt: t0 + 200, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r4_out2", replyToMessageId: "om_r4_a", messagePosition: "4" } },
      { nativeEventId: "ev-out-b1", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "产研推进群", body: "已完成", occurredAt: t0 + 300, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r4_out3", replyToMessageId: "om_r4_b", messagePosition: "5" } },
    ]);
    await fx.hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply(postReplies1, BG);

    const snapAfterPartial1 = (await fx.hub.harness.snapshot(AssistantDoc, BG))!;
    expect(snapAfterPartial1.items.some((i) => i.situationId === sitId1)).toBe(true);
    expect(snapAfterPartial1.situations[sitId1]?.status).toBe("open");
    expect(snapAfterPartial1.situations[sitId1]?.incomingMessageIds).toEqual(["om_r4_a"]);
    expect(snapAfterPartial1.situations[sitId1]?.anchorPromises?.om_r4_a?.completedAt).toBeUndefined();

    // Once A actually completes ("我已完成"), card archives cleanly!
    const doneA1 = await ingest("out-done-1", [
      { nativeEventId: "ev-out-a3", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "产研推进群", body: "我已完成", occurredAt: t0 + 400, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r4_out4", replyToMessageId: "om_r4_a", messagePosition: "6" } },
    ]);
    await fx.hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply(doneA1, BG);
    expect((await fx.hub.harness.snapshot(AssistantDoc, BG))!.items.some((i) => i.situationId === sitId1)).toBe(false);

    // Case B: Promise on A arrives MID-INFERENCE (only seen by final `recheckOut` in card-commit tx) while B is unanswered.
    const chatId2 = "oc_r4_row4_midtx", sitKey2 = `lark:work:${chatId2}`, sitId2 = situationIdFromKey(sitKey2);
    const insertedIn2 = await ingest("in2", [
      { nativeEventId: "ev2-a", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId2, sender: "同事甲", title: "发布保障群", body: "回滚预案补一下", occurredAt: t0 + 500, direction: "incoming", fidelity: "structured", messageMeta: { chatId: chatId2, chatType: "group", messageId: "om_mid_a", messagePosition: "1" } },
      { nativeEventId: "ev2-b", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId2, sender: "同事乙", title: "发布保障群", body: "监控面板确认了吗", occurredAt: t0 + 510, direction: "incoming", fidelity: "structured", messageMeta: { chatId: chatId2, chatType: "group", messageId: "om_mid_b", messagePosition: "2" } },
    ]);
    llmHook = async () => {
      await ingest("out-mid-a", [
        { nativeEventId: "ev2-out-a1", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId2, sender: "我", title: "发布保障群", body: "我明天补充", occurredAt: t0 + 550, direction: "outgoing", fidelity: "structured", messageMeta: { chatId: chatId2, chatType: "group", messageId: "om_mid_out1", replyToMessageId: "om_mid_a", messagePosition: "3" } },
      ]);
    };
    const savedDigest2 = await fx.hub.assistantLedger.recordDigest({
      createdAt: t0 + 520, appId: "lark:work", appLabel: "飞书", threadHint: chatId2, category: "work",
      disposition: "notify_brain", urgency: "normal", digest: "发布保障待跟进", eventIds: insertedIn2.map((e) => e.id), situationKey: sitKey2,
    }, idFn);
    fx.hub.assistantCoordinator.enqueueEscalation({ digest: savedDigest2, events: insertedIn2 });
    await fx.hub.assistantCoordinator.waitIdle();
    llmHook = undefined;

    const postReplies2 = await ingest("out-mid-post", [
      { nativeEventId: "ev2-out-a2", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId2, sender: "我", title: "发布保障群", body: "收到", occurredAt: t0 + 600, direction: "outgoing", fidelity: "structured", messageMeta: { chatId: chatId2, chatType: "group", messageId: "om_mid_out2", replyToMessageId: "om_mid_a", messagePosition: "4" } },
      { nativeEventId: "ev2-out-b1", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId2, sender: "我", title: "发布保障群", body: "已完成", occurredAt: t0 + 610, direction: "outgoing", fidelity: "structured", messageMeta: { chatId: chatId2, chatType: "group", messageId: "om_mid_out3", replyToMessageId: "om_mid_b", messagePosition: "5" } },
    ]);
    await fx.hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply(postReplies2, BG);
    const snapMid = (await fx.hub.harness.snapshot(AssistantDoc, BG))!;
    expect(snapMid.items.some((i) => i.situationId === sitId2)).toBe(true);
    expect(snapMid.situations[sitId2]?.status).toBe("open");
  });

  it("R4 Row 5 (MF-06): rejects 'Tests: 0 failed, 0 executed' & zero-failure-only claims while accepting '12 个单元测试通过，0 个失败' when acceptance is '测试通过'", () => {
    const mk = (acceptance: string, report: string): P.TicketRecord => {
      const t = {
        id: "T-R4-ROW5", commandId: "cmd-r4-r5", title: "连接池修复", goal: "修复泄漏", scope: "src/",
        acceptance, role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 31, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    for (const zeroExec of [
      "Tests: 0 failed, 0 executed",
      "Tests: 0 failed, 0 ran",
      "Tests: 0 failed, 0 total",
      "Tests passed: 0 failed, 0 executed",
      "Tests: 0 failed",
      "测试：0 失败，0 执行",
      "测试通过：共执行 0 个用例，0 失败",
      "测试通过",
      "验收要求：测试通过",
    ]) {
      const res = evaluateWorkVerification({ ticket: mk("测试通过", zeroExec), authorizationCurrent: true, now: 10 });
      expect(res.verdict, zeroExec).not.toBe("accepted");
      expect(res.criteria.find((c) => c.id === "acceptance:test_evidence")?.result, zeroExec).not.toBe("passed");
    }

    const validShortAcc = evaluateWorkVerification({
      ticket: mk("测试通过", "12 个单元测试通过，0 个失败"),
      authorizationCurrent: true, now: 11,
    });
    expect(validShortAcc.verdict).toBe("accepted");
    expect(validShortAcc.criteria.find((c) => c.id === "acceptance:test_evidence")?.result).toBe("passed");

    const validBuildShortAcc = evaluateWorkVerification({
      ticket: mk("构建通过", "项目生产构建通过 (built in 1.1s)"),
      authorizationCurrent: true, now: 12,
    });
    expect(validBuildShortAcc.verdict).toBe("accepted");
  });

  it("R4 Row 6 & Row 7 (MF-07): blocks generic test-stats cross-ticket claiming, honors per-ticket '暂不交付' negation, and attributes ContentPublicationEntry per combined member", async () => {
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r4-r67-proj", name: "Gate1R4Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r4-proj`, createDirectory: true,
    });

    const pHash = await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkReady = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "模块检查", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 800 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      // R4 Row 6: Deferred Auth ticket & Billing ticket both share "全部测试通过 (8 passed, 0 failed)".
      const authTk = await mkReady("T-R4-AUTH", "认证安全核查", "Alice", "认证模块核查完成，全部测试通过 (8 passed, 0 failed)");
      const billTk = await mkReady("T-R4-BILL", "计费账单核查", "Bob", "计费模块核查完成，全部测试通过 (8 passed, 0 failed)");
      expect(matchesCurrentDeliverableContent("计费模块核查完成，全部测试通过 (8 passed, 0 failed)", authTk)).toBe(false);
      expect(matchesCurrentDeliverableContent("认证模块稍后处理，计费模块全部测试通过 (8 passed, 0 failed)", authTk)).toBe(false);
      expect(doesReplyReferenceTicket("计费模块核查完成，全部测试通过 (8 passed, 0 failed)", authTk)).toBe(false);

      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind, data: { ticketId: authTk.id, runEpoch: 1, requestId: `kulo:relay:${authTk.id}:1`, relayKey: authTk.finalRelay!.key, at: now + 1 },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg("稍后再看")],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind, data: { ticketId: billTk.id, runEpoch: 1, requestId: `kulo:relay:${billTk.id}:1`, relayKey: billTk.finalRelay!.key, at: now + 2 },
      } as never);
      // Even without `relayRequestIds` on AssistantEntry (built-in turn), Billing's turn & generic test stats MUST NEVER deliver Auth!
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [asstMsg("计费账单核查已处理完毕，全部测试通过 (8 passed, 0 failed)。")],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [asstMsg("日常回归巡检完毕，全部测试通过 (8 passed, 0 failed)。")],
      } as never);
      return hash;
    }, BG);

    const r6Out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(r6Out.deliveredTicketIds).toEqual(["T-R4-BILL"]);
    expect(readTicketDeliveryReceipt((await fx.hub.harness.snapshot(KuloStateDoc, BG))!.tickets["T-R4-AUTH"]!)).toBeUndefined();

    // R4 Row 7(a): "T-0001 已正式交付，T-0002 暂不交付" -> ONLY T-0001 gets receipt!
    // R4 Row 7(b): `ContentPublicationEntry` publishing ONLY first member -> ONLY T-0003 gets receipt!
    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const ownerKey = await workerRelayOwnerKey(tx, cid);
      const mkComb = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "合并回传归因", scope: "src/", role: memberName,
          agentAssignment: { agentId: `m-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 900 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now + 10, updatedAt: now + 10,
          relayOwnerKey: ownerKey, latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now + 10 },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now: now + 10 });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const t1 = await mkComb("T-0001", "认证密钥轮换", "Alice", "认证密钥轮换方案已上线。");
      const t2 = await mkComb("T-0002", "计费对账导出", "Bob", "计费对账导出任务已完成。");
      const req12 = `kulo:relay:${t1.id}:1`;
      st.tickets[t1.id]!.finalRelay!.combined = [{ ticketId: t2.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t2), key: t2.finalRelay!.key }];
      st.tickets[t2.id]!.finalRelay!.combinedPrimary = { ticketId: t1.id, runEpoch: 1, requestId: req12 };
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind,
        data: {
          ticketId: t1.id, runEpoch: 1, requestId: req12, relayKey: t1.finalRelay!.key, deliverableRevision: computeDeliverableRevision(t1),
          combinedMembers: [t1, t2].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
          at: now + 11,
        },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: pHash, relayRequestIds: [req12] },
        model: [asstMsg("T-0001 已正式交付，T-0002 暂不交付")],
      } as never);

      const t3 = await mkComb("T-0003", "缓存预热流水线", "Carol", "Redis 缓存预热流水线已投产。");
      const t4 = await mkComb("T-0004", "全文检索分词器", "Dave", "全文检索分词器索引已重建。");
      const req34 = `kulo:relay:${t3.id}:1`;
      st.tickets[t3.id]!.finalRelay!.combined = [{ ticketId: t4.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t4), key: t4.finalRelay!.key }];
      st.tickets[t4.id]!.finalRelay!.combinedPrimary = { ticketId: t3.id, runEpoch: 1, requestId: req34 };
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind,
        data: {
          ticketId: t3.id, runEpoch: 1, requestId: req34, relayKey: t3.finalRelay!.key, deliverableRevision: computeDeliverableRevision(t3),
          combinedMembers: [t3, t4].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
          at: now + 12,
        },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: pHash, relayRequestIds: [req34] },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-pub-t3-only", name: "kulo_publish", arguments: { title: "缓存预热交付" } }] }],
      } as never);
      await tx.appendEntry(ContentPublicationEntry, fx.hub.rootConversation.id, {
        data: {
          parts: [{ type: "markdown", partId: "p-t3-only", text: "第一单（Carol 负责的缓存预热流水线）正式发布：Redis 缓存预热流水线已投产。" }],
          fallbackText: "第一单（Carol 负责的缓存预热流水线）正式发布：Redis 缓存预热流水线已投产。",
          projectScope: pHash,
          source: { conversationId: cid, callId: "tc-pub-t3-only" },
          createdAt: now + 13,
        } as unknown as ContentPublicationData & JsonObject,
      });
    }, BG);

    const r7Out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(r7Out.deliveredTicketIds.sort()).toEqual(["T-0001", "T-0003"]);
    const stR7 = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(stR7.tickets["T-0001"]!)).toBeDefined();
    expect(readTicketDeliveryReceipt(stR7.tickets["T-0002"]!)).toBeUndefined();
    expect(stR7.tickets["T-0002"]?.delegation?.review?.runEpoch).toBe(1);
    expect(readTicketDeliveryReceipt(stR7.tickets["T-0003"]!)).toBeDefined();
    expect(readTicketDeliveryReceipt(stR7.tickets["T-0004"]!)).toBeUndefined();
  });

  it("R4 Row 11 (MF-10): keeps Apple Health compensation notification pending when health onReady runs before hub.subscribe (real server.ts boot order) and delivers on listener attachment", async () => {
    const now = Date.now();
    const baseDir = useTempDir("r4-row11-boot-order-");
    const stateDir = path.join(baseDir, "state"), identityDir = path.join(baseDir, "identity");
    const ownerCfg: P.AppleHealthOwnerConfig = {
      enabled: true, aiAccessEnabled: true, retentionDays: 30, allowedCategories: [...P.APPLE_HEALTH_CATEGORIES],
    };
    const wakeId = "wake-r4-row11-real-boot", recKey = proactiveDeliveryKey(wakeId, "root", 1);

    // Session 1: persist pending Apple Health proactive delivery + SQLite delivered event log, then close cleanly.
    const fx1 = await createHubFixture({ quietHours: false, config: { stateDir, identityDir }, enableLocalEnv: false, respond: () => txt("ok") });
    await fx1.hub.appleHealth.start(ownerCfg);
    const epoch = fx1.hub.appleHealth.getClearState().clearEpoch;
    const rootCid = Number(fx1.hub.rootConversation.id);
    const onceRule = await fx1.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      doc.appleHealth = ownerCfg;
      const r = createWatchRuleInDoc(doc, { label: "实机启动顺序睡眠提醒", mode: "once", apps: ["apple-health"], keywords: ["sleep"] }, now);
      doc.watchRules!.find((x) => x.id === r.id)!.status = "triggered";
      await admitProactiveDeliveryInTx(tx, {
        wakeId, target: "root", conversationId: rootCid, generation: 1, track: "requested",
        situationId: "sit_r4_row11_boot", situationKey: `health:sleep_synced:2026-12-25:day:root:ep:${epoch}`,
        sourceApp: "apple-health", sourceLabel: "Apple Health", title: "Kulo", summary: "你有一条新的健康与训练更新",
        privateContext: true, skipAssistantCard: true, ruleIds: [r.id],
        sourceEventIds: ["health:sleep_synced:2026-12-25:day"],
        sourceEventVersions: { "health:sleep_synced:2026-12-25:day": "1" },
        sourceEpochs: { "health:sleep_synced:2026-12-25:day": String(epoch) },
        requestId: `kulo:assistant-wake:${wakeId}`, createdAt: now + 5, updatedAt: now + 5,
      });
      return r;
    }, BG);
    await fx1.hub.appleHealth.store.withWriteTransaction((db) => {
      createSqliteHealthEventLogPort(() => db).recordDelivered({
        eventKey: `health:sleep_synced:2026-12-25:day:${encodeURIComponent(onceRule.id)}:ep:${epoch}`,
        eventType: "sleep_synced", ruleId: onceRule.id, topicId: "root", clearEpoch: epoch, notifiedRevision: 1, triggeredAt: now + 6,
      });
    });
    await fx1.hub.close(BG);

    // Session 2: Simulate real `server.ts` startup order — `KuloHub.open` finishes (including `appleHealth.start` + `onReady`) BEFORE `hub.subscribe`!
    const fx2 = await createHubFixture({ config: { stateDir, identityDir }, enableLocalEnv: false, respond: () => txt("ok") });
    const preSubscribeSnap = await fx2.hub.harness.snapshot(ProactiveDeliveryDoc, BG);
    const preSubscribeRec = preSubscribeSnap?.records?.[recKey];
    expect(preSubscribeRec).toBeDefined();
    // Because 0 `onNotification` listeners were attached during `KuloHub.open`, it MUST NOT prematurely settle to `published`!
    expect(preSubscribeRec?.deliveryStatus).toBe("owed");
    expect(preSubscribeRec?.notificationPending).toBe(true);
    expect(preSubscribeRec?.notifiedAt).toBeUndefined();
    expect(listRecoverableProactiveDeliveries(preSubscribeSnap).map((r) => r.key)).toContain(recKey);

    // Now simulate `server.ts:152-155`: `wsHub` subscribes, 1 microtask passes, then `pushWiring` subscribes.
    const wsHubNotifs: P.MainSessionNotificationEvent[] = [];
    const pushWiringNotifs: P.MainSessionNotificationEvent[] = [];
    const unsubWs = fx2.hub.subscribe({ onNotification: (ev) => wsHubNotifs.push(ev) });
    await Promise.resolve();
    const unsubPush = fx2.hub.subscribe({ onNotification: (ev) => pushWiringNotifs.push(ev) });
    registerCleanup(() => { unsubWs(); unsubPush(); });

    await waitFor(async () => {
      const rec = (await fx2.hub.harness.snapshot(ProactiveDeliveryDoc, BG))?.records?.[recKey];
      return rec?.deliveryStatus === "published" && !rec.notificationPending;
    });

    expect(wsHubNotifs.some((n) => n.id === `asst-wake-comp:${wakeId}:1`)).toBe(true);
    expect(pushWiringNotifs.some((n) => n.id === `asst-wake-comp:${wakeId}:1`)).toBe(true);
    const postSubscribeRec = (await fx2.hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records![recKey]!;
    expect(postSubscribeRec.deliveryStatus).toBe("published");
    expect(postSubscribeRec.notifiedAt).toBeTypeOf("number");
    expect(listRecoverableProactiveDeliveries(await fx2.hub.harness.snapshot(ProactiveDeliveryDoc, BG)).map((r) => r.key)).not.toContain(recKey);
  });
});

describe("Astra Gate 1 R5 (#95) — All 4 Residual Counterexamples", () => {
  it("R5 Row 4 (MF-04/05): persists mid-inference promises when 3 passive cards already exist (FYI cap) and on ignore / resolve_item branches", async () => {
    const t0 = Date.now();
    let nextDecision: Record<string, unknown> = { action: "upsert_card", kind: "fyi", title: "满卡群跟进", summary: "待跟进事项" };
    let llmHook: (() => Promise<void>) | undefined;
    const fx = await createHubFixture({ enableLocalEnv: false, respond: () => txt("ok") });
    await fx.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.enabled = true;
      doc.lark = { enabled: true, selectedProfiles: ["work"] };
      // Pre-fill 3 passive FYI cards so `passiveCount >= 3` hits the right-rail FYI ceiling.
      for (let i = 1; i <= 3; i++) {
        const k = `lark:work:oc_prefill_${i}`, sid = situationIdFromKey(k);
        upsertAssistantCardInDoc(doc, {
          situationId: sid, situationKey: k, kind: "fyi", sourceApp: "lark:work", sourceLabel: "飞书",
          title: `既有被动卡 ${i}`, summary: `摘要 ${i}`, now: t0 - 1_000 + i,
        });
      }
    }, BG);
    vi.spyOn(fx.hub.ambientModel, "completeZeroToolJson").mockImplementation(async () => {
      await llmHook?.();
      return JSON.stringify(nextDecision);
    });

    const ingest = async (suffix: string, events: P.RawConnectorEvent[]) =>
      (await fx.hub.assistantLedger.ingestBatch(
        "local",
        { batchId: `r5-${suffix}`, driverId: "lark-cli", streamId: "r5:lark:work", sourceEpoch: "v1", cursorAfter: suffix, events },
        idFn,
      )).inserted;

    for (const [idx, mode] of (["fyi_cap", "ignore", "resolve_item"] as const).entries()) {
      const chatId = `oc_r5_row4_${mode}`, sitKey = `lark:work:${chatId}`, sitId = situationIdFromKey(sitKey);
      const baseTs = t0 + idx * 10_000;
      if (mode === "resolve_item") {
        await fx.hub.harness.commit(async (tx) => {
          const doc = await tx.doc(AssistantDoc);
          upsertAssistantCardInDoc(doc, {
            situationId: sitId, situationKey: sitKey, kind: "fyi", sourceApp: "lark:work", sourceLabel: "飞书",
            title: "待归档会话", summary: "旧消息",
            matterIdentity: { accountKey: "lark:work", chatId, messageId: `om_${mode}_a` },
            incomingMessageIds: [`om_${mode}_a`], now: baseTs,
          });
        }, BG);
      }
      const inEvs = await ingest(`in-${mode}`, [
        { nativeEventId: `ev-${mode}-a`, eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "甲", title: "项目群", body: "方案文档发一下", occurredAt: baseTs + 10, direction: "incoming", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: `om_${mode}_a`, messagePosition: "1" } },
        { nativeEventId: `ev-${mode}-b`, eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "乙", title: "项目群", body: "压测指标确认了吗", occurredAt: baseTs + 20, direction: "incoming", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: `om_${mode}_b`, messagePosition: "2" } },
      ]);
      nextDecision = mode === "fyi_cap"
        ? { action: "upsert_card", kind: "fyi", title: "项目群跟进", summary: "群消息" }
        : mode === "ignore"
          ? { action: "ignore" }
          : { action: "resolve_item", itemId: `asst-${sitId}` };
      llmHook = async () => {
        await ingest(`mid-${mode}`, [
          { nativeEventId: `ev-${mode}-out1`, eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "项目群", body: "我明天补充", occurredAt: baseTs + 50, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: `om_${mode}_out1`, replyToMessageId: `om_${mode}_a`, messagePosition: "3" } },
        ]);
      };
      const dig = await fx.hub.assistantLedger.recordDigest({
        createdAt: baseTs + 30, appId: "lark:work", appLabel: "飞书", threadHint: chatId, category: "work",
        disposition: "notify_brain", urgency: mode === "fyi_cap" ? "low" : "normal", digest: "两条群消息",
        eventIds: inEvs.map((e) => e.id), situationKey: sitKey,
      }, idFn);
      fx.hub.assistantCoordinator.enqueueEscalation({ digest: dig, events: inEvs });
      await fx.hub.assistantCoordinator.waitIdle();
      llmHook = undefined;

      const snap1 = (await fx.hub.harness.snapshot(AssistantDoc, BG))!;
      expect(snap1.items.some((i) => i.situationId === sitId), mode).toBe(true);
      expect(snap1.situations[sitId]?.anchorPromises?.[`om_${mode}_a`]?.promisedAt, mode).toBe(baseTs + 50);

      // Post-card: A replies "收到" and B replies "已完成" -> MUST stay open with card retained!
      const partialOut = await ingest(`post-${mode}`, [
        { nativeEventId: `ev-${mode}-out2`, eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "项目群", body: "收到", occurredAt: baseTs + 100, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: `om_${mode}_out2`, replyToMessageId: `om_${mode}_a`, messagePosition: "4" } },
        { nativeEventId: `ev-${mode}-out3`, eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "项目群", body: "已完成", occurredAt: baseTs + 110, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: `om_${mode}_out3`, replyToMessageId: `om_${mode}_b`, messagePosition: "5" } },
      ]);
      await fx.hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply(partialOut, BG);
      const snap2 = (await fx.hub.harness.snapshot(AssistantDoc, BG))!;
      expect(snap2.items.some((i) => i.situationId === sitId), mode).toBe(true);
      expect(snap2.situations[sitId]?.status, mode).toBe("open");

      // Once A completes ("我已完成"), card archives cleanly.
      const doneOut = await ingest(`done-${mode}`, [
        { nativeEventId: `ev-${mode}-out4`, eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "项目群", body: "我已完成", occurredAt: baseTs + 200, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: `om_${mode}_out4`, replyToMessageId: `om_${mode}_a`, messagePosition: "6" } },
      ]);
      await fx.hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply(doneOut, BG);
      expect((await fx.hub.harness.snapshot(AssistantDoc, BG))!.items.some((i) => i.situationId === sitId), mode).toBe(false);
    }
  });

  it("R5 Row 5 (MF-06): classifies uncolonized failure counts ('12 个单元测试通过，失败 1 个') as rework and rejects 'Test Files 1 passed' paired with 'Tests: 0 failed, 0 executed'", () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R5-ROW5", commandId: "cmd-r5-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 41, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    for (const failedReport of [
      "12 个单元测试通过，失败 1 个",
      "12 个单元测试通过，失败1项",
      "12 个单元测试通过，未通过 2 个",
      "12 个单元测试通过，不通过 1 个",
      "12 个单元测试通过，1 个失败",
      "Tests: 12 passed, failed 1",
    ]) {
      const res = evaluateWorkVerification({ ticket: mk(failedReport), authorizationCurrent: true, now: 10 });
      expect(res.verdict, failedReport).toBe("rework");
      expect(res.criteria.find((c) => c.id === "acceptance:test_evidence")?.result, failedReport).toBe("failed");
    }

    for (const filePassZeroTests of [
      "Test Files 1 passed\nTests: 0 failed, 0 executed",
      "Test Files 1 passed (1)\nTests 0 passed (0)",
      "Test Suites: 1 passed, 1 total\nTests: 0 failed, 0 total",
      "Test Files 1 passed\nTests: 0 failed",
      "PASS src/empty.test.ts\nTests: 0 failed, 0 executed",
      "1 个测试文件通过，共执行 0 个测试用例",
      "测试套件 1 个通过，0 个用例执行",
    ]) {
      const res = evaluateWorkVerification({ ticket: mk(filePassZeroTests), authorizationCurrent: true, now: 11 });
      expect(res.verdict, filePassZeroTests).toBe("unverifiable");
      expect(res.criteria.find((c) => c.id === "acceptance:test_evidence")?.result, filePassZeroTests).toBe("unverifiable");
    }

    for (const validReport of [
      "Test Files 1 passed (1)\nTests 12 passed (12)",
      "12 个单元测试通过，0 个失败",
      "0 个失败 12 个单元测试通过",
      "无失败 12 个单元测试通过",
    ]) {
      const res = evaluateWorkVerification({ ticket: mk(validReport), authorizationCurrent: true, now: 12 });
      expect(res.verdict, validReport).toBe("accepted");
    }
  });

  it("R5 Row 6 & Row 7 (MF-07): blocks kulo_status tool-output cross-settlement, enforces '未通过' negation priority, slices follow-up '暂不交付' per ticket, and settles all same-turn publications", async () => {
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r5-r67-proj", name: "Gate1R5Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r5-proj`, createDirectory: true,
    });

    const pHash = await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkReady = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "模块检查", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 1_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      // R5 Row 6: Auth ticket deferred; Billing relay turn calls `kulo_status` returning BOTH IDs while text delivers ONLY Billing.
      const authTk = await mkReady("T-R5-AUTH", "认证令牌审计", "Alice", "认证令牌审计完成，签名校验合规。");
      const billTk = await mkReady("T-R5-BILL", "计费账单对账", "Bob", "计费账单对账完成，金额核对无误。");
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind, data: { ticketId: authTk.id, runEpoch: 1, requestId: `kulo:relay:${authTk.id}:1`, relayKey: authTk.finalRelay!.key, at: now + 1 },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg("稍后再看")],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind, data: { ticketId: billTk.id, runEpoch: 1, requestId: `kulo:relay:${billTk.id}:1`, relayKey: billTk.finalRelay!.key, at: now + 2 },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-r5-status-1", name: "kulo_status", arguments: {} }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: ToolResultEntry.kind,
        data: { toolCallId: "tc-r5-status-1", toolName: "kulo_status", tickets: [{ id: authTk.id, status: "ready" }, { id: billTk.id, status: "ready" }] },
        model: [{ role: "toolResult", toolCallId: "tc-r5-status-1", content: [{ type: "text", text: JSON.stringify({ tickets: [authTk.id, billTk.id] }) }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [asstMsg("计费账单对账完成，金额核对无误。")],
      } as never);
      // Also verify a non-relay user turn calling `kulo_status` (returning T-R5-AUTH) without delivering Auth in visible text NEVER settles Auth!
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-r5-status-2", name: "kulo_status", arguments: {} }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: ToolResultEntry.kind,
        data: { toolCallId: "tc-r5-status-2", tickets: [{ id: authTk.id, status: "ready" }] },
        model: [{ role: "toolResult", toolCallId: "tc-r5-status-2", content: [{ type: "text", text: `active: ${authTk.id}` }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [asstMsg("目前还有一张待复核工单，稍后继续处理。")],
      } as never);
      return hash;
    }, BG);

    const r6Out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(r6Out.deliveredTicketIds).toEqual(["T-R5-BILL"]);
    expect(readTicketDeliveryReceipt((await fx.hub.harness.snapshot(KuloStateDoc, BG))!.tickets["T-R5-AUTH"]!)).toBeUndefined();

    // R5 Row 7:
    // (a) "T-R5-01 已正式交付，T-R5-02 未通过" -> settles ONLY T-R5-01!
    // (b) Deferred initial turn ("稍后再看"), then follow-up "T-R5-03 已正式交付，T-R5-04 暂不交付" -> settles ONLY T-R5-03!
    // (c) Same turn separately publishes T-R5-05 and T-R5-06 via two ContentPublicationEntry items -> settles BOTH T-R5-05 and T-R5-06!
    const { pub5Id, pub6Id } = await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const ownerKey = await workerRelayOwnerKey(tx, cid);
      const mkPair = async (id1: string, t1Title: string, m1: string, d1: string, id2: string, t2Title: string, m2: string, d2: string) => {
        const mkOne = async (id: string, title: string, memberName: string, deliverable: string) => {
          const tk = {
            id, commandId: `cmd-${id}`, title, goal: "合并回传结算", scope: "src/", role: memberName,
            agentAssignment: { agentId: `m-${id}`, source: "explicit" as const, requestedName: memberName },
            status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
            projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
            originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
            workerConversationId: cid + 1_200 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now + 10, updatedAt: now + 10,
            relayOwnerKey: ownerKey, latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now + 10 },
          } as P.TicketRecord;
          freezeTicketAcceptance(tk);
          await captureDelegation(tx, tk, `fp-${id}`);
          tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now: now + 10 });
          tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
          st.tickets[id] = tk;
          return tk;
        };
        const a = await mkOne(id1, t1Title, m1, d1);
        const b = await mkOne(id2, t2Title, m2, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + 11,
          },
        } as never);
        return reqId;
      };

      // 7(a): "T-R5-01 已正式交付，T-R5-02 未通过"
      const req12 = await mkPair("T-R5-01", "认证密钥轮换", "Alice", "认证密钥轮换已上线。", "T-R5-02", "计费对账导出", "Bob", "计费对账导出已生成。");
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: pHash, relayRequestIds: [req12] },
        model: [asstMsg("T-R5-01 已正式交付，T-R5-02 未通过")],
      } as never);

      // 7(b): Initial "稍后再看", follow-up "T-R5-03 已正式交付，T-R5-04 暂不交付"
      const req34 = await mkPair("T-R5-03", "缓存预热流水线", "Carol", "Redis 预热流水线已投产。", "T-R5-04", "全文检索分词", "Dave", "检索分词索引已重建。");
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: pHash, relayRequestIds: [req34] },
        model: [asstMsg("稍后再看")],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: pHash },
        model: [asstMsg("T-R5-03 已正式交付，T-R5-04 暂不交付")],
      } as never);

      // 7(c): Same turn publishes T-R5-05 and T-R5-06 in two separate ContentPublicationEntry items
      const req56 = await mkPair("T-R5-05", "网关限流策略", "Eve", "网关限流策略已生效。", "T-R5-06", "审计日志归档", "Frank", "审计日志归档流水线已就绪。");
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: pHash, relayRequestIds: [req56] },
        model: [{
          role: "assistant", stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "tc-r5-pub5", name: "kulo_publish", arguments: { ticketId: "T-R5-05" } },
            { type: "toolCall", id: "tc-r5-pub6", name: "kulo_publish", arguments: { ticketId: "T-R5-06" } },
          ],
        }],
      } as never);
      const p5 = await tx.appendEntry(ContentPublicationEntry, fx.hub.rootConversation.id, {
        data: {
          parts: [{ type: "markdown", partId: "p-r5-05", text: "T-R5-05 正式发布：网关限流策略已生效。" }],
          fallbackText: "T-R5-05 正式发布：网关限流策略已生效。",
          projectScope: pHash, relayRequestIds: [req56], source: { conversationId: cid, callId: "tc-r5-pub5" }, createdAt: now + 20,
        } as unknown as ContentPublicationData & JsonObject,
      });
      const p6 = await tx.appendEntry(ContentPublicationEntry, fx.hub.rootConversation.id, {
        data: {
          parts: [{ type: "markdown", partId: "p-r5-06", text: "T-R5-06 正式发布：审计日志归档流水线已就绪。" }],
          fallbackText: "T-R5-06 正式发布：审计日志归档流水线已就绪。",
          projectScope: pHash, relayRequestIds: [req56], source: { conversationId: cid, callId: "tc-r5-pub6" }, createdAt: now + 21,
        } as unknown as ContentPublicationData & JsonObject,
      });
      return { pub5Id: Number(p5.id), pub6Id: Number(p6.id) };
    }, BG);

    const r7Out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(r7Out.deliveredTicketIds.sort()).toEqual(["T-R5-01", "T-R5-03", "T-R5-05", "T-R5-06"]);
    const stR7 = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(stR7.tickets["T-R5-01"]!)).toBeDefined();
    expect(readTicketDeliveryReceipt(stR7.tickets["T-R5-02"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(stR7.tickets["T-R5-03"]!)).toBeDefined();
    expect(readTicketDeliveryReceipt(stR7.tickets["T-R5-04"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(stR7.tickets["T-R5-05"]!)?.publicationRef).toBe(`entry:${cid}:${pub5Id}`);
    expect(readTicketDeliveryReceipt(stR7.tickets["T-R5-06"]!)?.publicationRef).toBe(`entry:${cid}:${pub6Id}`);
  });
});

describe("Astra Gate 1 R6 (#101) — Structural Root-Cause Regression Matrix", () => {
  it("R6 Row 4 (MF-04/05): rechecks FULL original batch inside commit tx and lets newer promise on A override earlier '收到' settlement so completing B keeps the card open", async () => {
    const baseTs = 1_700_005_000_000, chatId = "oc_r6_row4_recheck";
    const sitKey = `lark:work:${chatId}`, sitId = situationIdFromKey(sitKey);
    const fx = await createHubFixture({ enableLocalEnv: false, respond: () => txt("ok") });
    await fx.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      doc.enabled = true;
      doc.lark = { enabled: true, selectedProfiles: ["work"] };
    }, BG);

    const ingest = async (suffix: string, events: P.RawConnectorEvent[]) =>
      (await fx.hub.assistantLedger.ingestBatch(
        "local",
        { batchId: `r6-${suffix}`, driverId: "lark-cli", streamId: "r6:lark:work", sourceEpoch: "v1", cursorAfter: suffix, events },
        idFn,
      )).inserted;

    const inEvs = await ingest("r6-in", [
      { nativeEventId: "r6-a", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "甲", title: "交付群", body: "方案终稿发一下", occurredAt: baseTs + 10, direction: "incoming", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r6_a", messagePosition: "1" } },
      { nativeEventId: "r6-b", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "乙", title: "交付群", body: "部署清单确认下", occurredAt: baseTs + 20, direction: "incoming", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r6_b", messagePosition: "2" } },
    ]);

    // Step 1: During Coordinator inference, A gets "收到" (settled), while B remains unanswered.
    // Step 2: While card commit is queued (right before final `recheckOut`), A sends follow-up promise "我明天补充"!
    let inspectCalls = 0;
    const origInspect = fx.hub.assistantLedger.inspectOutgoingResolution.bind(fx.hub.assistantLedger);
    vi.spyOn(fx.hub.assistantLedger, "inspectOutgoingResolution").mockImplementation(async (args) => {
      inspectCalls++;
      if (inspectCalls === 3) {
        await ingest("r6-promise-queued", [
          { nativeEventId: "r6-out-a-promise", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "交付群", body: "我明天补充", occurredAt: baseTs + 80, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r6_out_a2", replyToMessageId: "om_r6_a", messagePosition: "4" } },
        ]);
      }
      return origInspect(args);
    });
    vi.spyOn(fx.hub.ambientModel, "completeZeroToolJson").mockImplementation(async () => {
      await ingest("r6-ack-mid", [
        { nativeEventId: "r6-out-a-ack", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "交付群", body: "收到", occurredAt: baseTs + 50, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r6_out_a1", replyToMessageId: "om_r6_a", messagePosition: "3" } },
      ]);
      return JSON.stringify({ action: "upsert_card", kind: "fyi", title: "交付群待办", summary: "群内两条消息" });
    });

    const dig = await fx.hub.assistantLedger.recordDigest({
      createdAt: baseTs + 30, appId: "lark:work", appLabel: "飞书", threadHint: chatId, category: "work",
      disposition: "notify_brain", urgency: "normal", digest: "两条群消息",
      eventIds: inEvs.map((e) => e.id), situationKey: sitKey,
    }, idFn);
    fx.hub.assistantCoordinator.enqueueEscalation({ digest: dig, events: inEvs });
    await fx.hub.assistantCoordinator.waitIdle();

    const snap1 = (await fx.hub.harness.snapshot(AssistantDoc, BG))!;
    expect(inspectCalls).toBeGreaterThanOrEqual(3);
    expect(snap1.items.some((i) => i.situationId === sitId)).toBe(true);
    expect(snap1.situations[sitId]?.anchorPromises?.om_r6_a?.promisedAt).toBe(baseTs + 80);
    expect(snap1.situations[sitId]?.anchorPromises?.om_r6_a?.completedAt).toBeUndefined();
    expect(snap1.situations[sitId]?.incomingMessageIds).toEqual(expect.arrayContaining(["om_r6_a", "om_r6_b"]));

    // Completing B MUST NOT archive the card because A still has an open promise!
    const outB = await ingest("r6-b-done", [
      { nativeEventId: "r6-out-b-done", eventVersion: "v1", appId: "lark:work", appLabel: "飞书", threadHint: chatId, sender: "我", title: "交付群", body: "已完成", occurredAt: baseTs + 120, direction: "outgoing", fidelity: "structured", messageMeta: { chatId, chatType: "group", messageId: "om_r6_out_b1", replyToMessageId: "om_r6_b", messagePosition: "5" } },
    ]);
    await fx.hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply(outB, BG);
    const snap2 = (await fx.hub.harness.snapshot(AssistantDoc, BG))!;
    expect(snap2.items.some((i) => i.situationId === sitId)).toBe(true);
    expect(snap2.situations[sitId]?.status).toBe("open");

    // Direct helper check: chronological evals where later eval adds an open promise on A MUST override earlier settled A.
    const doc = { revision: 1, enabled: true, mutedApps: [], backgroundModel: { mode: "off", revision: 1 }, assistantRevision: 1, situations: {}, items: [] } as unknown as AssistantDurableState;
    ensureAssistantState(doc);
    upsertAssistantCardInDoc(doc, {
      situationId: "sit_override", situationKey: "lark:work:oc_ov", kind: "fyi", sourceApp: "lark:work", sourceLabel: "飞书",
      title: "交付群", summary: "A/B", incomingMessageIds: ["om_a", "om_b"], now: baseTs,
    });
    mergeOutgoingResolutionIntoSituationInDoc(doc, "sit_override", [
      { settledMessageIds: ["om_a"] },
      { anchorPromises: { om_a: { promisedAt: baseTs + 80, promiseEventId: "ev-p1" } } },
    ]);
    expect(doc.situations.sit_override?.anchorPromises?.om_a?.completedAt).toBeUndefined();
    expect(doc.situations.sit_override?.incomingMessageIds).toEqual(["om_a", "om_b"]);
  });

  it("R6 Row 5 (MF-06): strips full piped file/suite summary segments and normalizes benign zero-failure phrases before failure regexes", () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R6-ROW5", commandId: "cmd-r6-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 42, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    for (const unverified of [
      "Test Files 1 skipped | 1 passed (2)\nTests: 0 failed, 0 executed",
      "Test Files 1 skipped | 1 passed (2), Tests: 0 failed, 0 executed",
      "Vitest: Test Files 1 skipped | 1 passed (2)\nTests: 0 failed, 0 executed",
      "Test Files 1 skipped | 1 passed (2)",
      "Test Suites: 1 skipped | 1 passed (2); Tests: 0 passed, 0 executed",
      "测试文件 1 个跳过 | 1 个通过 (2)；测试用例：0 个失败，0 个执行",
    ]) {
      const res = evaluateWorkVerification({ ticket: mk(unverified), authorizationCurrent: true, now: 10 });
      expect(res.verdict, unverified).toBe("unverifiable");
    }

    for (const accepted of [
      "单元测试全部通过，12 个用例无失败",
      "12 个用例无失败，单元测试全部通过",
      "单元测试全部通过，12 个用例没有失败，无报错",
      "Test Files 1 skipped | 1 passed (2)\nTests 12 passed (12)",
      "0 个失败 12 个单元测试通过",
    ]) {
      const res = evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 11 });
      expect(res.verdict, accepted).toBe("accepted");
    }

    for (const rework of [
      "单元测试 12 通过，失败 1 个",
      "10 个用例失败",
      "Test Files 1 failed | 1 passed (2)\nTests: 1 failed, 5 passed",
      "125 passed, 2 failed",
    ]) {
      const res = evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 12 });
      expect(res.verdict, rework).toBe("rework");
    }
  });

  it("R6 Row 6 & Row 7 (MF-07): binds claimed_inline strictly to original kulo_dispatch, enforces shared-deliverable exclusivity, and strips zero-failure/no-issue phrases per ticket", async () => {
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r6-r67-proj", name: "Gate1R6Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r6-proj`, createDirectory: true,
    });

    const sharedDeliv = "核心接口压力测试已通过，P99 延迟稳定在 18ms 内。";
    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string, inline = false) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 2_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: inline ? ("claimed_inline" as const) : ("escalated" as const),
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: inline ? "inline" : "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      // R6 Row 6a: Deferred claimed_inline Auth ticket -> later Billing turn calls kulo_inspect(Auth) & delivers ONLY Billing -> Auth MUST stay unsettled!
      const inlineAuth = await mkTk("T-R6-IAUTH", "认证令牌核验", "Alice", "认证令牌签名与过期时间校验通过。", true);
      const relayBill = await mkTk("T-R6-RBILL", "计费对账核验", "Bob", "计费流水对账一致，无差异项。", false);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-r6-disp-auth", name: "kulo_dispatch", arguments: { goal: "认证" } }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: ToolResultEntry.kind,
        data: { toolCallId: "tc-r6-disp-auth", toolName: "kulo_dispatch", ticketId: inlineAuth.id, status: "ready" },
        model: [{ role: "toolResult", toolCallId: "tc-r6-disp-auth", toolName: "kulo_dispatch", content: [{ type: "text", text: JSON.stringify({ ticketId: inlineAuth.id }) }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg("稍后再看")],
      } as never);
      // Next turn: Billing relay + kulo_inspect on deferred inlineAuth + visible reply delivering ONLY Billing
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind, data: { ticketId: relayBill.id, runEpoch: 1, requestId: `kulo:relay:${relayBill.id}:1`, relayKey: relayBill.finalRelay!.key, at: now + 5 },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-r6-insp-auth", name: "kulo_inspect", arguments: { ticketId: inlineAuth.id } }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: ToolResultEntry.kind,
        data: { toolCallId: "tc-r6-insp-auth", toolName: "kulo_inspect", ticketId: inlineAuth.id, status: "ready" },
        model: [{ role: "toolResult", toolCallId: "tc-r6-insp-auth", toolName: "kulo_inspect", content: [{ type: "text", text: JSON.stringify({ ticketId: inlineAuth.id, summary: inlineAuth.latestReport!.summary }) }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [`kulo:relay:${relayBill.id}:1`] },
        model: [asstMsg("计费流水对账一致，无差异项。")],
      } as never);

      // R6 Row 6b: Two tickets with IDENTICAL deliverable text -> delivering ONLY Billing (inline OR named follow-up) MUST NOT settle deferred Auth!
      const dupAuth = await mkTk("T-R6-DAUTH", "认证压测", "Carol", sharedDeliv, true);
      const dupBill = await mkTk("T-R6-DBILL", "计费压测", "Dave", sharedDeliv, true);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-r6-disp-da", name: "kulo_dispatch", arguments: {} }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: ToolResultEntry.kind,
        data: { toolCallId: "tc-r6-disp-da", toolName: "kulo_dispatch", ticketId: dupAuth.id },
        model: [{ role: "toolResult", toolCallId: "tc-r6-disp-da", toolName: "kulo_dispatch", content: [{ type: "text", text: dupAuth.id }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg("稍后再看")],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-r6-disp-db", name: "kulo_dispatch", arguments: {} }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: ToolResultEntry.kind,
        data: { toolCallId: "tc-r6-disp-db", toolName: "kulo_dispatch", ticketId: dupBill.id },
        model: [{ role: "toolResult", toolCallId: "tc-r6-disp-db", toolName: "kulo_dispatch", content: [{ type: "text", text: dupBill.id }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [asstMsg(`计费压测已完成：${sharedDeliv}`)],
      } as never);

      // R6 Row 7: Combined relay with "0 个失败" / "没有问题" / "没问题" / "0 errors, no issues" MUST settle first ticket while withholding second!
      const mkCombPair = async (id1: string, id2: string, reply: string) => {
        const a = await mkTk(id1, `子项A-${id1}`, `M1-${id1}`, `${id1} 完成。`);
        const b = await mkTk(id2, `子项B-${id2}`, `M2-${id2}`, `${id2} 完成。`);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + 10,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };
      await mkCombPair("T-R6-01", "T-R6-02", "T-R6-01 已正式交付，0 个失败；T-R6-02 暂不交付");
      await mkCombPair("T-R6-03", "T-R6-04", "T-R6-03 已正式交付，0 个失败，没有问题；T-R6-04 暂不交付");
      await mkCombPair("T-R6-05", "T-R6-06", "T-R6-05 没问题，无异常，未发现问题，0 errors, no issues，已上线；T-R6-06 测试失败 1 个");
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R6-01", "T-R6-03", "T-R6-05", "T-R6-DBILL", "T-R6-RBILL"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R6-IAUTH"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(st.tickets["T-R6-DAUTH"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(st.tickets["T-R6-02"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(st.tickets["T-R6-04"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(st.tickets["T-R6-06"]!)).toBeUndefined();

    // Direct slice check for benign zero-failure & no-issue phrases
    const s1 = extractCombinedMemberReplySlice(
      "T-R6-01 已正式交付，0 个失败，没有问题；T-R6-02 暂不交付",
      st.tickets["T-R6-01"]!,
      [st.tickets["T-R6-01"]!, st.tickets["T-R6-02"]!],
    );
    expect(s1).toMatchObject({ covered: true, deferred: false, rejected: false });
  });

  it("R7 (#105) Rows 5/6a/6b/7: atomic clause metric binding, out-of-window inline anchor non-fallback, shared summary non-expansion & '1 failed 0 skipped' preservation", async () => {
    // 1. Row 5: "12 个单元测试通过，1 个用例执行失败" -> rework; "测试文件 1 个通过，12 个单元测试通过，0 个失败" -> accepted;
    //    AND "12 passed, 1 failed 0 skipped" -> rework (NEVER let `failed 0` erase `1 failed`!).
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R7-ROW5", commandId: "cmd-r7-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 43, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };
    for (const rework of [
      "12 个单元测试通过，1 个用例执行失败",
      "12 个单元测试通过，2 项核心用例运行失败",
      "12 passed, 1 failed 0 skipped",
      "Tests: 12 passed, 1 failed 0 skipped, 0 warnings",
      "1 个用例失败 0 个跳过",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 10 }).verdict, rework).toBe("rework");
    }
    for (const accepted of [
      "测试文件 1 个通过，12 个单元测试通过，0 个失败",
      "测试文件 1 个跳过，1 个通过，12 个单元测试通过，0 个失败",
      "Test Files 1 skipped | 1 passed (2), 12 unit tests passed, 0 failed",
      "单元测试全部通过，12 个用例无失败",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 11 }).verdict, accepted).toBe("accepted");
    }
    for (const unverified of [
      "Test Files 1 skipped | 1 passed (2)\nTests: 0 failed, 0 executed",
      "Test Suites: 1 skipped, 1 passed, 2 total\nTests: 0 failed, 0 total",
      "1 个测试文件通过，0 个失败",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(unverified), authorizationCurrent: true, now: 12 }).verdict, unverified).toBe("unverifiable");
    }

    // 2. Row 6a, 6b & 7 end-to-end in Hub conversation
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r7-proj", name: "Gate1R7Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r7-proj`, createDirectory: true,
    });
    const sharedText = "已修复缺失的空值校验并补齐回归测试";

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string, opts?: { inline?: boolean; sourceEntryId?: number }) => {
        const inline = Boolean(opts?.inline);
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName, ...(opts?.sourceEntryId !== undefined ? { sourceEntryId: opts.sourceEntryId } : {}) },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 3_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: inline ? ("claimed_inline" as const) : ("escalated" as const),
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: inline ? "inline" : "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      // Row 6a: claimed_inline ticket whose original kulo_dispatch slid out of the latest 80 entries -> window's first reply "你好" MUST NOT settle it!
      const oldUser = await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: KuloUserEntry.kind, data: { text: "最初派单指令", createdAt: now - 100_000 }, model: [{ role: "user", content: "最初派单指令" }],
      } as never);
      const slidInline = await mkTk("T-R7-SLID", "滑出窗口内联单", "Alice", "配置核对完成，所有参数合规。", { inline: true, sourceEntryId: Number(oldUser.id) });
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-r7-old-disp", name: "kulo_dispatch", arguments: {} }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: ToolResultEntry.kind,
        data: { toolCallId: "tc-r7-old-disp", toolName: "kulo_dispatch", ticketId: slidInline.id },
        model: [{ role: "toolResult", toolCallId: "tc-r7-old-disp", toolName: "kulo_dispatch", content: [{ type: "text", text: slidInline.id }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg("稍后再看")],
      } as never);
      // Push 85 chatter entries so the original kulo_dispatch slides completely out of the 80-entry settlement window!
      for (let i = 0; i < 85; i++) {
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg(i === 10 ? "你好" : `普通闲聊 #${i}`)],
        } as never);
      }

      // Row 6b: Combined pair sharing identical summary -> "T-R7-B2 已正式交付，已修复缺失的空值校验并补齐回归测试" settles ONLY T-R7-B2!
      const b1 = await mkTk("T-R7-B1", "共享摘要单1", "Bob", sharedText);
      const b2 = await mkTk("T-R7-B2", "共享摘要单2", "Carol", sharedText);
      const reqB = `kulo:relay:${b1.id}:1`;
      st.tickets[b1.id]!.finalRelay!.combined = [{ ticketId: b2.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b2), key: b2.finalRelay!.key }];
      st.tickets[b2.id]!.finalRelay!.combinedPrimary = { ticketId: b1.id, runEpoch: 1, requestId: reqB };
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind,
        data: {
          ticketId: b1.id, runEpoch: 1, requestId: reqB, relayKey: b1.finalRelay!.key, deliverableRevision: computeDeliverableRevision(b1),
          combinedMembers: [b1, b2].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
          at: now + 10,
        },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqB] },
        model: [asstMsg(`T-R7-B2 已正式交付，${sharedText}`)],
      } as never);

      // Row 7: Combined pair where second ticket has "12 passed, 1 failed 0 skipped" -> MUST keep second ticket unsettled (rejected)!
      const c1 = await mkTk("T-R7-C1", "正常交付单", "Dave", "路由鉴权改造已完成。");
      const c2 = await mkTk("T-R7-C2", "存在失败单", "Eve", "账单导出模块已更新。");
      const reqC = `kulo:relay:${c1.id}:1`;
      st.tickets[c1.id]!.finalRelay!.combined = [{ ticketId: c2.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(c2), key: c2.finalRelay!.key }];
      st.tickets[c2.id]!.finalRelay!.combinedPrimary = { ticketId: c1.id, runEpoch: 1, requestId: reqC };
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind,
        data: {
          ticketId: c1.id, runEpoch: 1, requestId: reqC, relayKey: c1.finalRelay!.key, deliverableRevision: computeDeliverableRevision(c1),
          combinedMembers: [c1, c2].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
          at: now + 20,
        },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqC] },
        model: [asstMsg("T-R7-C1 已正式交付，0 个失败；T-R7-C2 测试结果：12 passed, 1 failed 0 skipped")],
      } as never);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R7-B2", "T-R7-C1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R7-SLID"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(st.tickets["T-R7-B1"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(st.tickets["T-R7-C2"]!)).toBeUndefined();
    expect(st.tickets["T-R7-C2"]!.verification?.verdict).toBe("rework");
  });

  it("R8 (#109) Rows 5/6a/6b/7: single-pass metric scanner, sub-span file strip, own ticket_id dispatch anchor & ticket-scoped ordinals", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R8-ROW5", commandId: "cmd-r8-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 44, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Row 5 & Row 7 single-pass metric binding + sub-span file strip
    for (const rework of [
      "Tests: 12 passed, 1\nfailed",
      "12 个单元测试通过，1 个用例执行失败 0 个超时",
      "单元测试结果：通过 12 失败 1 跳过 0",
      "12 passed, 1 failed 0 skipped",
      "测试失败：0 个通过",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 10 }).verdict, rework).toBe("rework");
    }
    for (const accepted of [
      "12 unit tests passed (1 test file), 0 failed",
      "12 个单元测试通过（共 1 个测试文件），0 个失败",
      "单元测试结果：通过 12 失败 0 跳过 0",
      "Tests: passed 12 failed 0 skipped 0",
      "已修复 2 个问题，12 个单元测试通过，0 个失败",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 11 }).verdict, accepted).toBe("accepted");
    }
    for (const unverified of [
      "单元测试结果：通过 0 失败 0 跳过 0",
      "Test Files 1 skipped | 1 passed (2)\nTests: 0 failed, 0 executed",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(unverified), authorizationCurrent: true, now: 12 }).verdict, unverified).toBe("unverifiable");
    }

    // Row 6a, 6b & 7 end-to-end in Hub conversation
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r8-proj", name: "Gate1R8Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r8-proj`, createDirectory: true,
    });
    const sharedOrdinalText = "已修复首个请求超时并补齐回归测试";

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string, opts?: { inline?: boolean; sourceEntryId?: number }) => {
        const inline = Boolean(opts?.inline);
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName, ...(opts?.sourceEntryId !== undefined ? { sourceEntryId: opts.sourceEntryId } : {}) },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 4_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: inline ? ("claimed_inline" as const) : ("escalated" as const),
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: inline ? "inline" : "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      // Row 6a: Slid-out claimed_inline ticket A; later a NEW review ticket B is dispatched with `ticket.reviewTicketId = A`
      // and assistant replies "已安排复核" -> MUST NOT treat B's dispatch result as A's anchor or settle A!
      const oldUser = await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: KuloUserEntry.kind, data: { text: "最初派单", createdAt: now - 100_000 }, model: [{ role: "user", content: "最初派单" }],
      } as never);
      const slidA = await mkTk("T-R8-SLIDA", "原内联单A", "Alice", "鉴权策略巡检已完成。", { inline: true, sourceEntryId: Number(oldUser.id) });
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-r8-a", name: "kulo_dispatch", arguments: {} }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: ToolResultEntry.kind,
        data: { toolCallId: "tc-r8-a", toolName: "kulo_dispatch", details: { ticket: { id: slidA.id } } },
        model: [{ role: "toolResult", toolCallId: "tc-r8-a", toolName: "kulo_dispatch", content: [{ type: "text", text: JSON.stringify({ ticket_id: slidA.id, ticket: { id: slidA.id } }) }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg("稍后再看")],
      } as never);
      for (let i = 0; i < 82; i++) {
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg(`历史记录 #${i}`)],
        } as never);
      }
      // Dispatch review ticket B referencing A via `reviewTicketId`
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash },
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-r8-revb", name: "kulo_dispatch", arguments: { review_ticket_id: slidA.id } }] }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: ToolResultEntry.kind,
        data: { toolCallId: "tc-r8-revb", toolName: "kulo_dispatch", details: { ticket: { id: "T-R8-REVB", reviewTicketId: slidA.id } } },
        model: [{
          role: "toolResult", toolCallId: "tc-r8-revb", toolName: "kulo_dispatch",
          content: [{ type: "text", text: JSON.stringify({ ticket_id: "T-R8-REVB", ticket: { id: "T-R8-REVB", reviewTicketId: slidA.id } }) }],
        }],
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash }, model: [asstMsg("已安排复核")],
      } as never);

      // Row 6b: Shared summary containing "首个请求超时" -> "T-R8-O2 已正式交付，已修复首个请求超时并补齐回归测试" settles ONLY T-R8-O2!
      const o1 = await mkTk("T-R8-O1", "超时修复1", "Bob", sharedOrdinalText);
      const o2 = await mkTk("T-R8-O2", "超时修复2", "Carol", sharedOrdinalText);
      const reqO = `kulo:relay:${o1.id}:1`;
      st.tickets[o1.id]!.finalRelay!.combined = [{ ticketId: o2.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(o2), key: o2.finalRelay!.key }];
      st.tickets[o2.id]!.finalRelay!.combinedPrimary = { ticketId: o1.id, runEpoch: 1, requestId: reqO };
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind,
        data: {
          ticketId: o1.id, runEpoch: 1, requestId: reqO, relayKey: o1.finalRelay!.key, deliverableRevision: computeDeliverableRevision(o1),
          combinedMembers: [o1, o2].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
          at: now + 10,
        },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqO] },
        model: [asstMsg(`T-R8-O2 已正式交付，${sharedOrdinalText}`)],
      } as never);

      // Row 7: "T-R8-F2 测试结果：12 个单元测试通过，1 个用例执行失败 0 个超时" MUST reject T-R8-F2 (NEVER let `失败 0 个` erase `1 个用例执行失败`)!
      const f1 = await mkTk("T-R8-F1", "正常交付单", "Dave", "权限路由重构已完成。");
      const f2 = await mkTk("T-R8-F2", "失败超时单", "Eve", "导出流水线已更新。");
      const reqF = `kulo:relay:${f1.id}:1`;
      st.tickets[f1.id]!.finalRelay!.combined = [{ ticketId: f2.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(f2), key: f2.finalRelay!.key }];
      st.tickets[f2.id]!.finalRelay!.combinedPrimary = { ticketId: f1.id, runEpoch: 1, requestId: reqF };
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: WorkerRelayEntry.kind,
        data: {
          ticketId: f1.id, runEpoch: 1, requestId: reqF, relayKey: f1.finalRelay!.key, deliverableRevision: computeDeliverableRevision(f1),
          combinedMembers: [f1, f2].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
          at: now + 20,
        },
      } as never);
      await tx.appendEntry(fx.hub.rootConversation.id, {
        kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqF] },
        model: [asstMsg("T-R8-F1 已正式交付，单元测试结果：通过 12 失败 0 跳过 0；T-R8-F2 测试结果：12 个单元测试通过，1 个用例执行失败 0 个超时")],
      } as never);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R8-F1", "T-R8-O2"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R8-SLIDA"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(st.tickets["T-R8-O1"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(st.tickets["T-R8-F2"]!)).toBeUndefined();
    expect(st.tickets["T-R8-F2"]!.verification?.verdict).toBe("rework");
  });

  it("R9 (#114) Rows 5/6b/7a/7b: bracketed file tags, paren case retention, external ordinal subject, wrapped newline metric & ticket ID masking", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R9-ROW5", commandId: "cmd-r9-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 45, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Row 5: bracketed tool tags stripped; case evidence inside parens preserved
    expect(evaluateWorkVerification({
      ticket: mk("[vitest] Test Files 1 passed (1)\nTests: 0 failed, 0 executed"), authorizationCurrent: true, now: 10,
    }).verdict).toBe("unverifiable");
    expect(evaluateWorkVerification({
      ticket: mk("单元测试（12 个用例通过，1 个测试文件），0 个失败"), authorizationCurrent: true, now: 11,
    }).verdict).toBe("accepted");
    // Row 7b: ticket ID numeric suffix (`T-0002`) NEVER misread as failure count
    expect(evaluateWorkVerification({
      ticket: mk("T-0002 测试失败：0，12 个单元测试通过"), authorizationCurrent: true, now: 12,
    }).verdict).toBe("accepted");
    // Row 7a: wrapped newline metric `1\nfailed 0 skipped 13 total` stays rework
    expect(evaluateWorkVerification({
      ticket: mk("T-0002 测试结果：12 passed, 1\nfailed 0 skipped 13 total"), authorizationCurrent: true, now: 13,
    }).verdict).toBe("rework");

    // End-to-end combined settlement for Row 6b, Row 7a & Row 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r9-proj", name: "Gate1R9Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r9-proj`, createDirectory: true,
    });
    const sharedAllText = "已修复全部空值校验问题并补齐回归测试";

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 5_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: External ordinal "第二单" + colon + shared summary containing "全部空值校验问题" -> settles ONLY second ticket!
      await mkPair("T-R9-S1", sharedAllText, "T-R9-S2", sharedAllText, `第二单已正式交付：${sharedAllText}`, 10);
      // Row 7a: Actual newline inside `1\nfailed 0 skipped 13 total` MUST reject second ticket!
      await mkPair("T-R9-W1", "网关限流完成。", "T-R9-W2", "计费对账完成。", "T-R9-W1 已正式交付，0 个失败；T-R9-W2 测试结果：12 passed, 1\nfailed 0 skipped 13 total", 20);
      // Row 7b: Ticket ID `T-R9-0002` + `测试失败：0，12 个单元测试通过` MUST deliver cleanly (not rework)!
      await mkPair("T-R9-0001", "登录验证完成。", "T-R9-0002", "账单导出完成。", "T-R9-0001 暂不交付；T-R9-0002 测试失败：0，12 个单元测试通过，已正式交付", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R9-0002", "T-R9-S2", "T-R9-W1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R9-S1"]!)).toBeUndefined();
    expect(readTicketDeliveryReceipt(st.tickets["T-R9-W2"]!)).toBeUndefined();
    expect(st.tickets["T-R9-W2"]!.verification?.verdict).toBe("rework");
    expect(readTicketDeliveryReceipt(st.tickets["T-R9-0001"]!)).toBeUndefined();
  });

  it("R10 (#118) Rows 5/6b/7a/7b: paren inFile state machine, punctuated shared summary strip, second-ordinal non-all, wrapped '1 test\\nfailed' & identifier subject failures", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R10-ROW5", commandId: "cmd-r10-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 46, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Row 5: parenthesized piped Test Files stays unverifiable, while case evidence inside parens stays accepted
    expect(evaluateWorkVerification({
      ticket: mk("(Test Files: 1 skipped | 1 passed)\nTests: 0 failed, 0 executed"), authorizationCurrent: true, now: 10,
    }).verdict).toBe("unverifiable");
    expect(evaluateWorkVerification({
      ticket: mk("单元测试（12 个用例通过，1 个测试文件），0 个失败"), authorizationCurrent: true, now: 11,
    }).verdict).toBe("accepted");

    // Row 7a & 7b: wrapped `1 test\nfailed`, `T-0002 未通过验收`, `case-1 failed 0 skipped 13 total` MUST be rework;
    // `T-0002 测试失败：0，12 个单元测试通过` MUST stay accepted!
    for (const rework of [
      "12 passed, 1 test\nfailed 0 skipped 13 total",
      "12 passed, 1\ntest failed 0 skipped 13 total",
      "T-0002 未通过验收，12 个单元测试通过",
      "12 passed, case-1 failed 0 skipped 13 total",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 12 }).verdict, rework).toBe("rework");
    }
    expect(evaluateWorkVerification({
      ticket: mk("T-0002 测试失败：0，12 个单元测试通过"), authorizationCurrent: true, now: 13,
    }).verdict).toBe("accepted");

    // End-to-end combined settlement for Row 6b, Row 7a & Row 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r10-proj", name: "Gate1R10Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r10-proj`, createDirectory: true,
    });
    const sharedPeriodCoupon = "已修复首单优惠券重复抵扣并补齐回归测试。";
    const sharedSecondReq = "已修复第二个请求超时并补齐回归测试";

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 6_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b (1): punctuated shared summary with "首单" -> settles ONLY T-R10-P2!
      await mkPair("T-R10-P1", sharedPeriodCoupon, "T-R10-P2", sharedPeriodCoupon, `T-R10-P2 已正式交付，${sharedPeriodCoupon}`, 10);
      // Row 6b (2): shared summary with "第二个请求" (no explicit ticket named) -> MUST NOT trigger COMBINED_ALL_AFFIRM_RE ("二个")!
      await mkPair("T-R10-Q1", sharedSecondReq, "T-R10-Q2", sharedSecondReq, sharedSecondReq, 20);
      // Row 7a: `1 test\nfailed 0 skipped 13 total` MUST reject T-R10-W2!
      await mkPair("T-R10-W1", "登录验证完成。", "T-R10-W2", "计费模块完成。", "T-R10-W1 已正式交付，0 个失败；T-R10-W2 测试结果：12 passed, 1 test\nfailed 0 skipped 13 total", 30);
      // Row 7b: `case-1 failed 0 skipped 13 total` & `未通过验收` MUST reject second ticket!
      await mkPair("T-R10-C1", "权限模块完成。", "T-R10-C2", "结算模块完成。", "T-R10-C1 已正式交付，0 个失败；T-R10-C2 测试结果：12 passed, case-1 failed 0 skipped 13 total", 40);
      await mkPair("T-R10-V1", "风控模块完成。", "T-R10-V2", "报表模块完成。", "T-R10-V1 已正式交付；T-R10-V2 未通过验收，12 个单元测试通过", 50);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R10-C1", "T-R10-P2", "T-R10-V1", "T-R10-W1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const unsettled of ["T-R10-P1", "T-R10-Q1", "T-R10-Q2", "T-R10-W2", "T-R10-C2", "T-R10-V2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[unsettled]!), unsettled).toBeUndefined();
    }
    expect(st.tickets["T-R10-W2"]!.verification?.verdict).toBe("rework");
    expect(st.tickets["T-R10-C2"]!.verification?.verdict).toBe("rework");
    expect(st.tickets["T-R10-V2"]!.verification?.verdict).toBe("rework");
  });

  it("R11 (#122) Rows 5/6b/7a/7b: nested file parens, Chinese assertions, colon+ID shared summary, wrapped ZH & tight '1failed', and explicit key=value parity", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R11-ROW5", commandId: "cmd-r11-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 47, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Row 5: nested `(Test Files: 1 passed (1))` -> unverifiable; Chinese `12 个断言通过` -> accepted
    expect(evaluateWorkVerification({
      ticket: mk("(Test Files: 1 passed (1))\nTests: 0 failed, 0 executed"), authorizationCurrent: true, now: 10,
    }).verdict).toBe("unverifiable");
    expect(evaluateWorkVerification({
      ticket: mk("单元测试（1 个测试文件，12 个断言通过），0 个失败"), authorizationCurrent: true, now: 11,
    }).verdict).toBe("accepted");

    // Row 7a & 7b: wrapped Chinese `1 个用例\n执行失败`, tight `1failed`, and `passed=0 failed=1` -> rework;
    // `Tests: passed=12 failed=0 skipped=0` -> accepted!
    for (const rework of [
      "12 个单元测试通过，1 个用例\n执行失败 0 个超时",
      "12 tests passed, 1failed",
      "12 unit tests passed, integration: passed=0 failed=1",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 12 }).verdict, rework).toBe("rework");
    }
    expect(evaluateWorkVerification({
      ticket: mk("Tests: passed=12 failed=0 skipped=0"), authorizationCurrent: true, now: 13,
    }).verdict).toBe("accepted");

    // End-to-end combined settlement for Row 6b (colon + explicit ID + shared summary containing 首单) & Row 7a/7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r11-proj", name: "Gate1R11Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r11-proj`, createDirectory: true,
    });
    const sharedPeriodCoupon = "已修复首单优惠券重复抵扣并补齐回归测试。";

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 7_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: colon + explicit ID + shared summary containing 首单 -> settles ONLY T-R11-C2!
      await mkPair("T-R11-C1", sharedPeriodCoupon, "T-R11-C2", sharedPeriodCoupon, `T-R11-C2 已正式交付：${sharedPeriodCoupon}`, 10);
      // Row 7a: tight `1failed` MUST reject T-R11-F2!
      await mkPair("T-R11-F1", "限流模块完成。", "T-R11-F2", "计费模块完成。", "T-R11-F1 已正式交付，Tests: passed=12 failed=0 skipped=0；T-R11-F2 测试结果：12 tests passed, 1failed", 20);
      // Row 7b: `integration: passed=0 failed=1` MUST reject T-R11-K2!
      await mkPair("T-R11-K1", "认证模块完成。", "T-R11-K2", "集成模块完成。", "T-R11-K1 已正式交付，0 个失败；T-R11-K2 12 unit tests passed, integration: passed=0 failed=1", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R11-C2", "T-R11-F1", "T-R11-K1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const unsettled of ["T-R11-C1", "T-R11-F2", "T-R11-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[unsettled]!), unsettled).toBeUndefined();
    }
    expect(st.tickets["T-R11-F2"]!.verification?.verdict).toBe("rework");
    expect(st.tickets["T-R11-K2"]!.verification?.verdict).toBe("rework");
  });

  it("R12 (#126) Rows 5/6b/7a/7b: assertion errors & zero-count rejection, coordinated subjects with ID, failure-rate exemption & '1 test failed: 0 != 1'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R12-ROW5", commandId: "cmd-r12-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 48, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Row 5: assertion error -> rework; zero assertions all passed -> unverifiable
    expect(evaluateWorkVerification({
      ticket: mk("单元测试（1 个测试文件，12 个断言通过，1 个断言报错）"), authorizationCurrent: true, now: 10,
    }).verdict).toBe("rework");
    expect(evaluateWorkVerification({
      ticket: mk("0 个断言全部通过"), authorizationCurrent: true, now: 11,
    }).verdict).toBe("unverifiable");

    // Row 7a: ratio metric `失败率：0%` across newline stays accepted!
    expect(evaluateWorkVerification({
      ticket: mk("单元测试全部通过，12 个用例\n失败率：0%"), authorizationCurrent: true, now: 12,
    }).verdict).toBe("accepted");

    // Row 7b: `12 tests passed, 1 test failed: 0 != 1` MUST stay rework!
    expect(evaluateWorkVerification({
      ticket: mk("12 tests passed, 1 test failed: 0 != 1"), authorizationCurrent: true, now: 13,
    }).verdict).toBe("rework");

    // End-to-end combined settlement for Row 6b (coordinated subject `第一单与 T-0002`) & Row 7b (`1 test failed: 0 != 1`)
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r12-proj", name: "Gate1R12Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r12-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 8_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: "第一单已完成整改，但第一单与 T-R12-0002 均未通过验收。" -> BOTH stay unsettled (rework)!
      await mkPair("T-R12-0001", "认证模块已完成整改。", "T-R12-0002", "账单模块已完成整改。", "第一单已完成整改，但第一单与 T-R12-0002 均未通过验收。", 10);
      // Row 7b: "12 tests passed, 1 test failed: 0 != 1" MUST NOT deliver T-R12-A2!
      await mkPair("T-R12-A1", "缓存预热完成。", "T-R12-A2", "消息路由完成。", "T-R12-A1 已正式交付，单元测试全部通过，12 个用例\n失败率：0%；T-R12-A2 12 tests passed, 1 test failed: 0 != 1", 20);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R12-A1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const unsettled of ["T-R12-0001", "T-R12-0002", "T-R12-A2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[unsettled]!), unsettled).toBeUndefined();
      expect(st.tickets[unsettled]!.verification?.verdict, unsettled).toBe("rework");
    }
  });

  it("R13 (#130) Rows 5/6b/7a/7b: benign error-code assertion & zero assertions skipped, non-coordinated '首单支付超时' isolation, positive failure rate & 'retries: 0 failed: 1'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R13-ROW5", commandId: "cmd-r13-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 49, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Row 5: benign error-code assertion & 0 assertions skipped MUST be accepted (not false-rejected or unverifiable)
    for (const accepted of [
      "新增 1 个断言校验错误码，12 个单元测试全部通过。",
      "新增 1 个断言校验异常信息，12 个单元测试全部通过。",
      "12 tests passed, 0 assertions skipped",
      "12 tests passed, retries: 1 failed: 0",
      "Tests: passed=12 failed=0 skipped=0",
      "Tests: 12 passed, 0 failed",
      "单元测试全部通过，失败率：0.0%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Row 7a & 7b: non-zero failure/error rates & `retries: 0 failed: 1` MUST stay rework
    for (const rework of [
      "9 个单元测试通过，共 12 个用例\n失败率：25%",
      "12 tests passed, error rate: 0.5%",
      "12 tests passed, retries: 0 failed: 1",
      "12 tests passed, retries: 0 failed 1",
      "12 tests passed, 1 test failed: 0 != 1",
      "单元测试：12 个用例通过，重试：0 失败：1",
      "单元测试（1 个测试文件，12 个断言通过，1 个断言报错）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r13-proj", name: "Gate1R13Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r13-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 9_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `T-R13-0002 已修复首单支付超时并正式交付。` MUST settle ONLY T-R13-0002 (never T-R13-0001)!
      await mkPair("T-R13-0001", "认证服务优化完成。", "T-R13-0002", "支付超时问题已修复。", "T-R13-0002 已修复首单支付超时并正式交付。", 10);
      // Row 7a: `失败率：25%` MUST reject T-R13-R2 while T-R13-R1 delivers cleanly!
      await mkPair("T-R13-R1", "索引重构完成。", "T-R13-R2", "网关限流完成。", "T-R13-R1 已正式交付，12 个单元测试通过，失败率：0%；T-R13-R2 9 个单元测试通过，共 12 个用例\n失败率：25%", 20);
      // Row 7b: `retries: 0 failed: 1` MUST reject T-R13-K2 while T-R13-K1 delivers cleanly!
      await mkPair("T-R13-K1", "审计日志完成。", "T-R13-K2", "通知推送完成。", "T-R13-K1 已正式交付，12 tests passed, 0 assertions skipped；T-R13-K2 12 tests passed, retries: 0 failed: 1", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R13-0002", "T-R13-K1", "T-R13-R1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R13-0001"]!)).toBeUndefined();
    for (const rejected of ["T-R13-R2", "T-R13-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R14 (#134) Rows 5/6b/7a/7b: runtime thrown exception rework, coordinated '工单 T-0002'/markdown subjects, pre/post failure-rate baseline, and 'JUnit: 2 failures'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R14-ROW5", commandId: "cmd-r14-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 50, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Row 5 & 7b rework counterexamples (including arbitrary runner keys like JUnit / Cargo / RSpec!)
    for (const rework of [
      "12 个单元测试通过，另有 1 个断言抛出异常导致用例中断。",
      "12 个单元测试通过，另有 1 个断言抛出异常。",
      "12 tests passed, JUnit: 2 failures",
      "12 tests passed, RSpec: 2 failures",
      "12 tests passed, RSpec: 2 failures 0 skipped",
      "12 个单元测试全部通过，修复前失败率：25%，修复后失败率：5%",
      "12 个单元测试全部通过，修复前失败率：25%，修复后：5%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 10 }).verdict, rework).toBe("rework");
    }

    // Row 7a & Row 5 accepted counterexamples (pre/post historical baseline + benign error-code check)
    for (const accepted of [
      "12 个单元测试全部通过，修复前失败率：25%，修复后失败率：0%",
      "12 个单元测试全部通过，修复前失败率：25%，修复后：0%",
      "12 tests passed, before fix failure rate: 25%, after fix failure rate: 0%",
      "新增 1 个断言校验错误码，12 个单元测试全部通过。",
      "12 tests passed, retries: 1 failed: 0",
      "12 tests passed, retries: 1 failed 0 skipped 0",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 11 }).verdict, accepted).toBe("accepted");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r14-proj", name: "Gate1R14Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r14-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 10_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `第一单和工单 T-R14-0002` & markdown-wrapped ``第一单与 `T-R14-0004` `` -> ALL rejected (rework)!
      await mkPair("T-R14-0001", "认证服务整改完成。", "T-R14-0002", "支付服务整改完成。", "第一单已完成整改，但第一单和工单 T-R14-0002 均未通过验收。", 10);
      await mkPair("T-R14-0003", "缓存服务整改完成。", "T-R14-0004", "日志服务整改完成。", "第一单已完成整改，但**第一单**与 `T-R14-0004` 均未通过验收。", 15);
      // Row 5 + Row 7a: pre/post baseline delivers T-R14-R1, thrown exception rejects T-R14-R2!
      await mkPair("T-R14-R1", "限流策略完成。", "T-R14-R2", "网关熔断完成。", "T-R14-R1 已正式交付，12 个单元测试全部通过，修复前失败率：25%，修复后失败率：0%；T-R14-R2 12 个单元测试通过，另有 1 个断言抛出异常导致用例中断。", 20);
      // Row 7b: `JUnit: 2 failures` & `RSpec: 2 failures` MUST reject T-R14-K2!
      await mkPair("T-R14-K1", "定时任务完成。", "T-R14-K2", "消息队列完成。", "T-R14-K1 已正式交付，新增 1 个断言校验错误码，12 个单元测试全部通过；T-R14-K2 12 tests passed, JUnit: 2 failures", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R14-K1", "T-R14-R1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const rejected of ["T-R14-0001", "T-R14-0002", "T-R14-0003", "T-R14-0004", "T-R14-R2", "T-R14-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R15 (#138) Rows 5/6b/7a/7b: expected exception capture, paired-wrapper isolation of '「首单退款」', full post-fix '10%' failure rate & 'Test ID: 0 failed: 1 != 0'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R15-ROW5", commandId: "cmd-r15-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 51, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Row 5 & Row 7a accepted
    for (const accepted of [
      "12 个单元测试全部通过，1 个断言按预期捕获异常。",
      "12 个单元测试全部通过，1 个断言按预期抛出异常。",
      "12 个单元测试全部通过，修复前失败率：25%，修复后：0%",
      "12 个单元测试全部通过，修复前失败率：25%，修复后通过率：100%",
      "12 tests passed, exit code: 0 failed: 0",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Row 5, 7a, 7b rework
    for (const rework of [
      "12 个单元测试通过，另有 1 个断言抛出异常导致用例中断。",
      "12 个单元测试通过，修复前失败率：25%，修复后：10%",
      "12 个单元测试通过，修复前失败率：25%，修复后：20%",
      "12 个单元测试通过，修复前失败率：25%，修复后通过率：80%",
      "12 tests passed, before fix failure rate: 25%, after fix: 10%",
      "12 tests passed, Test ID: 0 failed: 1 != 0",
      "12 tests passed, Test ID: 0 failed",
      "12 tests passed, Case #0 failed: expected 200",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r15-proj", name: "Gate1R15Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r15-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 11_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `T-R15-0002 与「首单退款」接口的联调已完成。` (and bare `首单退款`) MUST settle ONLY T-R15-0002!
      await mkPair("T-R15-0001", "认证服务优化完成。", "T-R15-0002", "退款联调完成。", "T-R15-0002 与「首单退款」接口的联调已完成。", 10);
      await mkPair("T-R15-0003", "缓存服务优化完成。", "T-R15-0004", "核销联调完成。", "T-R15-0004 与首单核销接口的联调已完成。", 15);
      // Row 5 + Row 7a: expected capture delivers T-R15-R1; `修复前失败率：25%，修复后：10%` rejects T-R15-R2!
      await mkPair("T-R15-R1", "告警模块完成。", "T-R15-R2", "网关限流完成。", "T-R15-R1 已正式交付，12 个单元测试全部通过，1 个断言按预期捕获异常；T-R15-R2 12 个单元测试通过，修复前失败率：25%，修复后：10%", 20);
      // Row 7b: `Test ID: 0 failed: 1 != 0` rejects T-R15-K2 while T-R15-K1 delivers cleanly!
      await mkPair("T-R15-K1", "定时任务完成。", "T-R15-K2", "消息推送完成。", "T-R15-K1 已正式交付，12 tests passed, 0 assertions skipped；T-R15-K2 12 tests passed, Test ID: 0 failed: 1 != 0", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R15-0002", "T-R15-0004", "T-R15-K1", "T-R15-R1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R15-0001", "T-R15-0003"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
    }
    for (const rejected of ["T-R15-R2", "T-R15-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R16 (#142) Rows 5/6b/7a/7b: unexpected capture w/ comma consequence, adverb '最终' after coordinated ordinal, '修复后未通过率：100%' & '0 tests failed: expected 0, actual 0'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R16-ROW5", commandId: "cmd-r16-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 52, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Row 5 & Row 7b accepted
    for (const accepted of [
      "12 tests passed, 0 tests failed: expected 0, actual 0",
      "12 tests passed, 0 tests failed: expected: 0, actual: 0",
      "12 个单元测试全部通过，1 个断言按预期捕获异常。",
      "12 个单元测试全部通过，修复前失败率：25%，修复后通过率：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Row 5, 7a, 7b rework
    for (const rework of [
      "12 个单元测试通过，另有 1 个断言意外捕获异常，导致用例中断。",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后未通过率：100%",
      "12 tests passed, 0 tests failed: expected 0, actual 1",
      "12 tests passed, Test ID: 0 failed: 1 != 0",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r16-proj", name: "Gate1R16Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r16-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 12_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `第一单已完成整改，但 T-R16-0002 与第一单最终均未通过验收。` -> BOTH rejected (rework)!
      await mkPair("T-R16-0001", "认证服务整改完成。", "T-R16-0002", "支付服务整改完成。", "第一单已完成整改，但 T-R16-0002 与第一单最终均未通过验收。", 10);
      // Row 5 + Row 7a: `unexpected capture, leading to abort` & `修复后未通过率：100%` MUST both reject!
      await mkPair("T-R16-R1", "告警模块完成。", "T-R16-R2", "网关限流完成。", "T-R16-R1 12 个单元测试通过，另有 1 个断言意外捕获异常，导致用例中断；T-R16-R2 12 个单元测试通过，集成测试修复前失败率：25%，修复后未通过率：100%", 20);
      // Row 7b: `0 tests failed: expected 0, actual 0` MUST deliver T-R16-K1 while T-R16-K2 stays rejected!
      await mkPair("T-R16-K1", "定时任务完成。", "T-R16-K2", "消息推送完成。", "T-R16-K1 已正式交付，12 tests passed, 0 tests failed: expected 0, actual 0；T-R16-K2 12 tests passed, Test ID: 0 failed: 1 != 0", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R16-K1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const rejected of ["T-R16-0001", "T-R16-0002", "T-R16-R1", "T-R16-R2", "T-R16-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R17 (#146) Rows 5/6b/7a/7b: zero-fail after expected capture, '首单返利系统' isolation, parenthetical '（非失败率）' label priority & ZH/case-sensitive assertion mismatch", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R17-ROW5", commandId: "cmd-r17-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 53, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试全部通过，1 个断言按预期捕获异常，失败：0",
      "12 个单元测试通过，0 个测试失败：预期 0，实际 0",
      "12 tests passed, 0 tests failed: expected 0, actual 0.",
      "12 tests passed, 0 tests failed: expected \"OK\", actual \"OK\"",
      "12 个单元测试通过，修复前失败率：25%，修复后通过率（非失败率）：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后通过率（非失败率）：0%",
      "12 个单元测试通过，0 个测试失败：预期 0，实际 1",
      "12 tests passed, 0 tests failed: expected \"OK\", actual \"ok\"",
      "12 个单元测试全部通过，1 个断言按预期捕获异常，失败：1",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r17-proj", name: "Gate1R17Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r17-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 13_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `T-R17-0002 与首单返利系统联调已完成。` MUST settle ONLY T-R17-0002!
      await mkPair("T-R17-0001", "认证服务优化完成。", "T-R17-0002", "返利联调完成。", "T-R17-0002 与首单返利系统联调已完成。", 10);
      // Row 5 + Row 7a: `按预期捕获异常，失败：0` delivers T-R17-R1; `修复后通过率（非失败率）：0%` rejects T-R17-R2!
      await mkPair("T-R17-R1", "告警模块完成。", "T-R17-R2", "网关限流完成。", "T-R17-R1 已正式交付，12 个单元测试全部通过，1 个断言按预期捕获异常，失败：0；T-R17-R2 12 个单元测试通过，集成测试修复前失败率：25%，修复后通过率（非失败率）：0%", 20);
      // Row 7b: `0 个测试失败：预期 0，实际 1` MUST reject T-R17-K2!
      await mkPair("T-R17-K1", "定时任务完成。", "T-R17-K2", "消息推送完成。", "T-R17-K1 已正式交付，12 个单元测试通过，0 个测试失败：预期 0，实际 0；T-R17-K2 12 个单元测试通过，0 个测试失败：预期 0，实际 1", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R17-0002", "T-R17-K1", "T-R17-R1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R17-0001"]!)).toBeUndefined();
    for (const rejected of ["T-R17-R2", "T-R17-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R18 (#150) Rows 5/6b/7a/7b: post-comma crash/exit, coordinated subject before '在接口联调中', parenthetical sole label '（通过率）: 0%', BigInt decimal equality & '预期为0，实际为0'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R18-ROW5", commandId: "cmd-r18-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 54, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，0 个测试失败：预期为0，实际为0",
      "12 个单元测试通过，0 个测试失败：预期是0，实际是0",
      "12 tests passed, 0 tests failed: expected 9007199254740992, actual 9007199254740992",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后（通过率）：100%",
      "12 个单元测试全部通过，1 个断言按预期捕获异常，失败：0",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，1 个断言按预期捕获异常，随后崩溃退出。",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后（通过率）：0%",
      "12 tests passed, 0 tests failed: expected 9007199254740992, actual 9007199254740993",
      "12 个单元测试通过，0 个测试失败：预期为0，实际为1",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r18-proj", name: "Gate1R18Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r18-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 14_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `第一单已完成整改，但 T-R18-0002 与第一单在接口联调中均未通过验收。` -> BOTH rejected (rework)!
      await mkPair("T-R18-0001", "认证服务整改完成。", "T-R18-0002", "支付服务整改完成。", "第一单已完成整改，但 T-R18-0002 与第一单在接口联调中均未通过验收。", 10);
      // Row 5 + Row 7a: post-comma crash & parenthetical sole label `（通过率）：0%` MUST both reject!
      await mkPair("T-R18-R1", "告警模块完成。", "T-R18-R2", "网关限流完成。", "T-R18-R1 12 个单元测试通过，1 个断言按预期捕获异常，随后崩溃退出；T-R18-R2 12 个单元测试通过，集成测试修复前失败率：25%，修复后（通过率）：0%", 20);
      // Row 7b: `预期为0，实际为0` delivers T-R18-K1; 64-bit integer mismatch rejects T-R18-K2!
      await mkPair("T-R18-K1", "定时任务完成。", "T-R18-K2", "消息推送完成。", "T-R18-K1 已正式交付，12 个单元测试通过，0 个测试失败：预期为0，实际为0；T-R18-K2 12 tests passed, 0 tests failed: expected 9007199254740992, actual 9007199254740993", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R18-K1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const rejected of ["T-R18-0001", "T-R18-0002", "T-R18-R1", "T-R18-R2", "T-R18-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R19 (#154) Rows 5/6b/7a/7b: zero exit code field, '首单全额返利系统' vs '第一单接口测试', target vs actual pass rate & 'expected Ready, actual isReady' word boundary", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R19-ROW5", commandId: "cmd-r19-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 55, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试全部通过，1 个断言按预期捕获异常，退出码：0",
      "单元测试通过率：100%（目标通过率：95%）",
      "12 个单元测试通过，修复前通过率：75%，修复后通过率：100%",
      "12 个单元测试通过，0 个测试失败：预期：是，实际：是",
      "12 tests passed, 0 tests failed: expected to be Ready, actual is Ready",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试全部通过，1 个断言按预期捕获异常，退出码：1",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后（目标通过率）：100%，实际通过率：0%",
      "12 个单元测试通过，实际通过率：0%",
      "12 tests passed, 0 tests failed: expected Ready, actual isReady",
      "12 个单元测试通过，0 个测试失败：预期：是，实际：否",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r19-proj", name: "Gate1R19Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r19-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 15_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `T-R19-0002 与首单全额返利系统联调已完成。` settles ONLY T-R19-0002;
      //         `第一单已完成整改，但 T-R19-0004 与第一单接口测试均未通过验收。` rejects BOTH T-R19-0003 & T-R19-0004!
      await mkPair("T-R19-0001", "认证服务优化完成。", "T-R19-0002", "返利联调完成。", "T-R19-0002 与首单全额返利系统联调已完成。", 10);
      await mkPair("T-R19-0003", "缓存服务整改完成。", "T-R19-0004", "日志服务整改完成。", "第一单已完成整改，但 T-R19-0004 与第一单接口测试均未通过验收。", 15);
      // Row 5 + Row 7a: `退出码：0` delivers T-R19-R1; `目标通过率 100%, 实际通过率 0%` rejects T-R19-R2!
      await mkPair("T-R19-R1", "告警模块完成。", "T-R19-R2", "网关限流完成。", "T-R19-R1 已正式交付，12 个单元测试全部通过，1 个断言按预期捕获异常，退出码：0；T-R19-R2 12 个单元测试通过，集成测试修复前失败率：25%，修复后（目标通过率）：100%，实际通过率：0%", 20);
      // Row 7b: `expected Ready, actual isReady` MUST reject T-R19-K2!
      await mkPair("T-R19-K1", "定时任务完成。", "T-R19-K2", "消息推送完成。", "T-R19-K1 已正式交付，单元测试通过率：100%（目标通过率：95%）；T-R19-K2 12 tests passed, 0 tests failed: expected Ready, actual isReady", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R19-0002", "T-R19-K1", "T-R19-R1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R19-0001"]!)).toBeUndefined();
    for (const rejected of ["T-R19-0003", "T-R19-0004", "T-R19-R2", "T-R19-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R20 (#158) Rows 5/6b/7a/7b: hex exit code 0xC0000005, '首单与 T-0002 在系统联调中' vs '「首单」系统已完成对接', linear rate state machine & '预期为 0，实际为 1'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R20-ROW5", commandId: "cmd-r20-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 56, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，1 个断言按预期捕获异常，退出码：0",
      "12 个单元测试通过，1 个断言按预期捕获异常，退出码：0x0",
      "12 个单元测试通过，集成测试修复前通过率：75%，修复后失败率：0%",
      "12 个单元测试通过，修复前失败率：25%，修复后（目标通过率）：100%，实际通过率：100%",
      "12 个单元测试通过，0 个测试失败：预期为 0，实际为 0",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，1 个断言按预期捕获异常，退出码：0xC0000005",
      "12 个单元测试通过，退出码：-1",
      "12 个单元测试通过，集成测试修复前通过率：75%，修复后失败率：100%",
      "12 个单元测试通过，修复前失败率：25%，修复后（目标通过率）：100%",
      "12 个单元测试通过，修复前失败率：25%，修复后（目标通过率）：100%，实际通过率：0%",
      "12 个单元测试通过，0 个测试失败：预期为 0，实际为 1",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r20-proj", name: "Gate1R20Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r20-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 16_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `首单已完成整改，但首单与 T-R20-0002 在系统联调中均未通过验收。` -> BOTH rejected (rework)!
      //         `T-R20-0004 与「首单」系统已完成对接。` -> ONLY T-R20-0004 delivered!
      await mkPair("T-R20-0001", "认证服务整改完成。", "T-R20-0002", "支付服务整改完成。", "首单已完成整改，但首单与 T-R20-0002 在系统联调中均未通过验收。", 10);
      await mkPair("T-R20-0003", "缓存服务优化完成。", "T-R20-0004", "系统对接完成。", "T-R20-0004 与「首单」系统已完成对接。", 15);
      // Row 5 + Row 7a: `修复前通过率：75%，修复后失败率：0%` delivers T-R20-R1; `退出码：0xC0000005` rejects T-R20-R2!
      await mkPair("T-R20-R1", "告警模块完成。", "T-R20-R2", "网关限流完成。", "T-R20-R1 已正式交付，12 个单元测试通过，集成测试修复前通过率：75%，修复后失败率：0%；T-R20-R2 12 个单元测试通过，1 个断言按预期捕获异常，退出码：0xC0000005", 20);
      // Row 7a + Row 7b: 3-part actual 100% delivers T-R20-K1; `预期为 0，实际为 1` rejects T-R20-K2!
      await mkPair("T-R20-K1", "定时任务完成。", "T-R20-K2", "消息推送完成。", "T-R20-K1 已正式交付，12 个单元测试通过，修复前失败率：25%，修复后（目标通过率）：100%，实际通过率：100%；T-R20-K2 12 个单元测试通过，0 个测试失败：预期为 0，实际为 1", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R20-0004", "T-R20-K1", "T-R20-R1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R20-0003"]!)).toBeUndefined();
    for (const rejected of ["T-R20-0001", "T-R20-0002", "T-R20-R2", "T-R20-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R21 (#162) Rows 5/6b/7a/7b: historical exit code, '首单与 T-0002 系统测试', unclosed-paren actual rate & scope-temporal cancellation, assertion isolation", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R21-ROW5", commandId: "cmd-r21-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 57, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，1 个断言按预期捕获异常，修复前退出码：1，修复后退出码：0",
      "12 个单元测试通过，单元测试通过率：100%，0 个测试失败：预期为 0，实际为 0",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后（目标通过率）：100%，集成测试实际通过率：100%",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后（目标通过率）：100%，实际通过率：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (including cross-scope cancellation guard & historical exit code without post-fix zero)
    for (const rework of [
      "12 个单元测试通过，1 个断言按预期捕获异常，修复前退出码：1",
      "12 个单元测试通过，1 个断言按预期捕获异常，修复前退出码：1，修复后（目标退出码）：0",
      "12 个单元测试通过，集成测试未达预期（实际失败率：25%）",
      "12 个单元测试通过，单元测试通过率：100%，集成测试修复前失败率：25%，修复后（目标通过率）：100%",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后（目标通过率）：100%，单元测试实际通过率：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r21-proj", name: "Gate1R21Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r21-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 17_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `首单已完成整改，但首单与 T-R21-0002 系统测试均未通过验收。` & `T-R21-0004 与首单系统测试均未通过验收。` -> ALL rejected!
      await mkPair("T-R21-0001", "认证服务整改完成。", "T-R21-0002", "支付服务整改完成。", "首单已完成整改，但首单与 T-R21-0002 系统测试均未通过验收。", 10);
      await mkPair("T-R21-0003", "缓存服务整改完成。", "T-R21-0004", "日志服务整改完成。", "首单已完成整改，但 T-R21-0004 与首单系统测试均未通过验收。", 15);
      // Row 5 + Row 7a: historical exit code 1->0 delivers T-R21-R1; `集成测试未达预期（实际失败率：25%）` rejects T-R21-R2!
      await mkPair("T-R21-R1", "告警模块完成。", "T-R21-R2", "网关限流完成。", "T-R21-R1 已正式交付，12 个单元测试通过，1 个断言按预期捕获异常，修复前退出码：1，修复后退出码：0；T-R21-R2 12 个单元测试通过，集成测试未达预期（实际失败率：25%）", 20);
      // Row 7a + Row 7b: `单元测试通过率：100%，0 个测试失败：预期为 0，实际为 0` delivers T-R21-K1; cross-scope historical failure rejects T-R21-K2!
      await mkPair("T-R21-K1", "定时任务完成。", "T-R21-K2", "消息推送完成。", "T-R21-K1 已正式交付，12 个单元测试通过，单元测试通过率：100%，0 个测试失败：预期为 0，实际为 0；T-R21-K2 12 个单元测试通过，单元测试通过率：100%，集成测试修复前失败率：25%，修复后（目标通过率）：100%", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R21-K1", "T-R21-R1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const rejected of ["T-R21-0001", "T-R21-0002", "T-R21-0003", "T-R21-0004", "T-R21-R2", "T-R21-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R22 (#166) Rows 5/6b/7a/7b: '按预期...但退出码：1' & cross-scope exit code, '「首单」系统测试环境', outer '目标（通过率：100%）' & measured '实际：0%' inheritance", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R22-ROW5", commandId: "cmd-r22-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 58, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，1 个断言按预期捕获异常，修复前退出码：1，修复后退出码：0",
      "12 个单元测试通过，集成测试修复前退出码：1，集成测试修复后退出码：0",
      "12 个单元测试通过，集成测试目标通过率：100%，实际：100%",
      "12 个单元测试通过，单元测试通过率：100%，0 个测试失败：预期为 0%，实际为 0%",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后目标（实际通过率：100%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，1 个断言按预期捕获异常但测试进程退出码：1",
      "12 个单元测试通过，集成测试修复前退出码：1，单元测试退出码：0",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后目标（通过率：100%）",
      "12 个单元测试通过，集成测试目标通过率：100%，实际：0%",
      "12 个单元测试通过，单元测试通过率：100%，0 个测试失败：预期为 0%，实际为 1%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r22-proj", name: "Gate1R22Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r22-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 18_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `T-R22-0002 与「首单」系统测试环境已完成对接。` -> ONLY T-R22-0002 delivered!
      await mkPair("T-R22-0001", "认证服务优化完成。", "T-R22-0002", "测试环境对接完成。", "T-R22-0002 与「首单」系统测试环境已完成对接。", 10);
      // Row 5: `按预期捕获异常但测试进程退出码：1` & cross-scope `集成测试修复前退出码：1，单元测试退出码：0` -> BOTH rejected!
      await mkPair("T-R22-R1", "告警模块完成。", "T-R22-R2", "网关限流完成。", "T-R22-R1 12 个单元测试通过，1 个断言按预期捕获异常但测试进程退出码：1；T-R22-R2 12 个单元测试通过，集成测试修复前退出码：1，单元测试退出码：0", 20);
      // Row 7a & 7b: `修复后目标（通过率：100%）` & `集成测试目标通过率：100%，实际：0%` -> BOTH rejected!
      await mkPair("T-R22-K1", "定时任务完成。", "T-R22-K2", "消息推送完成。", "T-R22-K1 12 个单元测试通过，集成测试修复前失败率：25%，修复后目标（通过率：100%）；T-R22-K2 12 个单元测试通过，集成测试目标通过率：100%，实际：0%", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R22-0002"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R22-0001"]!)).toBeUndefined();
    for (const rejected of ["T-R22-R1", "T-R22-R2", "T-R22-K1", "T-R22-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R23 (#170) Rows 5/6b/7a/7b: closed-paren exit code isolation, explicit task ordinal '第一项任务验收数据均有误', '与预期不符', '实际为 0%' & non-inheritable '代码覆盖率'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R23-ROW5", commandId: "cmd-r23-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 59, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，集成测试（预期退出码：0）最终退出码：0",
      "12 个单元测试通过，集成测试目标通过率：100%，实际为 100%",
      "12 个单元测试通过，集成测试修复前通过率：75%，实际代码覆盖率：100%，实际通过率：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，集成测试（预期退出码：0）最终退出码：1",
      "12 个单元测试通过，集成测试与预期不符（失败率：25%）",
      "12 个单元测试通过，集成测试目标通过率：100%，实际为 0%",
      "12 个单元测试通过，集成测试修复前通过率：75%，实际代码覆盖率：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r23-proj", name: "Gate1R23Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r23-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 19_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `第一项任务已完成整改，但 T-R23-0002 与第一项任务验收数据均有误，两项任务均未通过验收。` -> BOTH rejected!
      await mkPair("T-R23-0001", "认证服务整改完成。", "T-R23-0002", "支付服务整改完成。", "第一项任务已完成整改，但 T-R23-0002 与第一项任务验收数据均有误，两项任务均未通过验收。", 10);
      // Row 5 + Row 7a: closed-paren exit code & `与预期不符（失败率：25%）` -> BOTH rejected!
      await mkPair("T-R23-R1", "告警模块完成。", "T-R23-R2", "网关限流完成。", "T-R23-R1 12 个单元测试通过，集成测试（预期退出码：0）最终退出码：1；T-R23-R2 12 个单元测试通过，集成测试与预期不符（失败率：25%）", 20);
      // Row 7b: `实际为 0%` & `实际代码覆盖率：100%` -> BOTH rejected!
      await mkPair("T-R23-K1", "定时任务完成。", "T-R23-K2", "消息推送完成。", "T-R23-K1 12 个单元测试通过，集成测试目标通过率：100%，实际为 0%；T-R23-K2 12 个单元测试通过，集成测试修复前通过率：75%，实际代码覆盖率：100%", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual([]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const rejected of ["T-R23-0001", "T-R23-0002", "T-R23-R1", "T-R23-R2", "T-R23-K1", "T-R23-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R24 (#174) Rows 5/6b/7a/7b: '修复后（预期）退出码：0', '平均延迟' non-plural, '目标失败率：0%' / '目标通过率（实际通过率：0%）', '实际为 25% 且代码覆盖率为 100%' & '实际为 0 %'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R24-ROW5", commandId: "cmd-r24-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 60, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，集成测试修复前退出码：1，修复后（预期）退出码：0，实际退出码：0",
      "12 个单元测试通过，集成测试目标通过率（实际通过率：100%）",
      "12 个单元测试通过，集成测试目标通过率：100%，实际为 100% 且代码覆盖率为 100%",
      "12 个单元测试通过，集成测试目标通过率：100%，实际为 100 %",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，集成测试修复前退出码：1，修复后（预期）退出码：0",
      "12 个单元测试通过，集成测试修复前失败率：25%，修复后目标失败率：0%",
      "12 个单元测试通过，集成测试目标通过率（实际通过率：0%）",
      "12 个单元测试通过，集成测试目标通过率：100%，实际为 25% 且代码覆盖率为 100%",
      "12 个单元测试通过，集成测试目标通过率：100%，实际为 0 %",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r24-proj", name: "Gate1R24Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r24-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 20_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `T-R24-0002 与「首单」系统的平均延迟测试已完成。` -> ONLY T-R24-0002 delivered!
      await mkPair("T-R24-0001", "认证服务优化完成。", "T-R24-0002", "平均延迟测试完成。", "T-R24-0002 与「首单」系统的平均延迟测试已完成。", 10);
      // Row 5 + Row 7a: `修复后（预期）退出码：0` & `修复后目标失败率：0%` -> BOTH rejected!
      await mkPair("T-R24-R1", "告警模块完成。", "T-R24-R2", "网关限流完成。", "T-R24-R1 12 个单元测试通过，集成测试修复前退出码：1，修复后（预期）退出码：0；T-R24-R2 12 个单元测试通过，集成测试修复前失败率：25%，修复后目标失败率：0%", 20);
      // Row 7a + Row 7b: `目标通过率（实际通过率：0%）` & `实际为 25% 且代码覆盖率为 100%` -> BOTH rejected!
      await mkPair("T-R24-K1", "定时任务完成。", "T-R24-K2", "消息推送完成。", "T-R24-K1 12 个单元测试通过，集成测试目标通过率（实际通过率：0%）；T-R24-K2 12 个单元测试通过，集成测试目标通过率：100%，实际为 25% 且代码覆盖率为 100%", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R24-0002"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R24-0001"]!)).toBeUndefined();
    for (const rejected of ["T-R24-R1", "T-R24-R2", "T-R24-K1", "T-R24-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R25 (#178) Rows 5/6b/7a/7b: '（预期成功）最终退出码：1', '首单验收数据均被驳回' vs '「首单」系统的两个接口均已完成对接', outer-cursor paren recovery & '25% 通过率 / 100% 代码覆盖率'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R25-ROW5", commandId: "cmd-r25-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 61, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，集成测试（预期成功）最终退出码：0",
      "12 个单元测试通过，集成测试实际通过率（目标 95%）：100%",
      "12 个单元测试通过，集成测试 100% 通过率 / 80% 代码覆盖率",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，集成测试（预期成功）最终退出码：1",
      "12 个单元测试通过，集成测试实际通过率（目标 95%）：25%",
      "12 个单元测试通过，集成测试实际通过率（未达成目标）：25%",
      "12 个单元测试通过，集成测试 25% 通过率 / 100% 代码覆盖率",
      "12 个单元测试通过，集成测试 25% 通过率 100% 代码覆盖率",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r25-proj", name: "Gate1R25Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r25-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 21_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkPair = async (id1: string, d1: string, id2: string, d2: string, reply: string, offset: number) => {
        const a = await mkTk(id1, `工单A-${id1}`, `M1-${id1}`, d1);
        const b = await mkTk(id2, `工单B-${id2}`, `M2-${id2}`, d2);
        const reqId = `kulo:relay:${a.id}:1`;
        st.tickets[a.id]!.finalRelay!.combined = [{ ticketId: b.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(b), key: b.finalRelay!.key }];
        st.tickets[b.id]!.finalRelay!.combinedPrimary = { ticketId: a.id, runEpoch: 1, requestId: reqId };
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: a.id, runEpoch: 1, requestId: reqId, relayKey: a.finalRelay!.key, deliverableRevision: computeDeliverableRevision(a),
            combinedMembers: [a, b].map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b: `首单已完成整改，但 T-R25-0002 与首单验收数据均被驳回，两单均未通过验收。` -> BOTH rejected!
      //         `T-R25-0004 与「首单」系统的两个接口均已完成对接。` -> ONLY T-R25-0004 delivered!
      await mkPair("T-R25-0001", "认证服务整改完成。", "T-R25-0002", "支付服务整改完成。", "首单已完成整改，但 T-R25-0002 与首单验收数据均被驳回，两单均未通过验收。", 10);
      await mkPair("T-R25-0003", "缓存服务优化完成。", "T-R25-0004", "接口对接完成。", "T-R25-0004 与「首单」系统的两个接口均已完成对接。", 15);
      // Row 5 + Row 7a: `（预期成功）最终退出码：1` & `实际通过率（目标 95%）：25%` -> BOTH rejected!
      await mkPair("T-R25-R1", "告警模块完成。", "T-R25-R2", "网关限流完成。", "T-R25-R1 12 个单元测试通过，集成测试（预期成功）最终退出码：1；T-R25-R2 12 个单元测试通过，集成测试实际通过率（目标 95%）：25%", 20);
      // Row 7a + Row 7b: `实际通过率（未达成目标）：25%` & `25% 通过率 / 100% 代码覆盖率` -> BOTH rejected!
      await mkPair("T-R25-K1", "定时任务完成。", "T-R25-K2", "消息推送完成。", "T-R25-K1 12 个单元测试通过，集成测试实际通过率（未达成目标）：25%；T-R25-K2 12 个单元测试通过，集成测试 25% 通过率 / 100% 代码覆盖率", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R25-0004"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(readTicketDeliveryReceipt(st.tickets["T-R25-0003"]!)).toBeUndefined();
    for (const rejected of ["T-R25-0001", "T-R25-0002", "T-R25-R1", "T-R25-R2", "T-R25-K1", "T-R25-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R26 (#182) Rows 5/6b/7a/7b: multi-field inner-paren cursor, bare '两者' & 3-ticket cardinality matching, fraction '1/4（25%）' preservation", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R26-ROW5", commandId: "cmd-r26-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 62, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，集成测试（预期退出码：0，最终退出码：0）",
      "12 个单元测试通过，集成测试（修复前退出码：1，修复后退出码：0）",
      "12 个单元测试通过，集成测试（目标失败率：0%，实际通过率：100%）",
      "12 个单元测试通过，集成测试通过率：4/4（100%）",
      "12 个单元测试通过，集成测试实际通过率（代码覆盖率：80%）：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，集成测试（预期退出码：0，最终退出码：1）",
      "12 个单元测试通过，集成测试（目标失败率：0%，实际通过率：0%）",
      "12 个单元测试通过，集成测试（修复前失败率：25%，修复后：10%）",
      "12 个单元测试通过，集成测试通过率：1/4（25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b (2-ticket bare `两者` + 3-ticket cardinality `两单` vs `三单`), 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r26-proj", name: "Gate1R26Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r26-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 22_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-1: bare `两者` refers to two endpoints of T-R26-0002 -> ONLY T-R26-0002 delivered!
      await mkGroup([["T-R26-0001", "认证服务优化完成。"], ["T-R26-0002", "登录登出接口完成。"]], "T-R26-0002 包含登录和登出两个接口，两者均已通过验收。", 10);
      // Row 6b-2: 3-ticket group where `两单` refers to T-R26-A2 & T-R26-A3 -> ONLY those 2 delivered, NEVER T-R26-A1!
      await mkGroup([["T-R26-A1", "缓存预热完成。"], ["T-R26-A2", "账单导出完成。"], ["T-R26-A3", "消息推送完成。"]], "T-R26-A2 与 T-R26-A3 已验收，两单均已正式交付。", 15);
      // Row 6b-3: 3-ticket group where `三单均未通过验收` matches groupLen=3 -> ALL 3 rejected!
      await mkGroup([["T-R26-B1", "网关限流整改完成。"], ["T-R26-B2", "熔断降级整改完成。"], ["T-R26-B3", "灰度发布整改完成。"]], "首单已完成整改，但 T-R26-B2 与 T-R26-B3 存在缺陷，三单均未通过验收。", 20);
      // Row 5 + Row 7a + Row 7b: inner-paren cursor & `1/4（25%）` -> ALL rejected!
      await mkGroup([["T-R26-R1", "告警模块完成。"], ["T-R26-R2", "日志模块完成。"]], "T-R26-R1 12 个单元测试通过，集成测试（预期退出码：0，最终退出码：1）；T-R26-R2 12 个单元测试通过，集成测试（目标失败率：0%，实际通过率：0%）", 25);
      await mkGroup([["T-R26-K1", "定时任务完成。"], ["T-R26-K2", "批处理完成。"]], "T-R26-K1 已正式交付，12 个单元测试通过，集成测试通过率：4/4（100%）；T-R26-K2 12 个单元测试通过，集成测试通过率：1/4（25%）", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R26-0002", "T-R26-A2", "T-R26-A3", "T-R26-K1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R26-0001", "T-R26-A1"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
    }
    for (const rejected of ["T-R26-B1", "T-R26-B2", "T-R26-B3", "T-R26-R1", "T-R26-R2", "T-R26-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R27 (#186) Rows 5/6b/7a/7b: '预期成功（实测首次退出码：0，最终退出码：1）', '其中两单' / '两者均未通过验收', shared-header '(本地 100%, CI 25%)' & '计划数：4 / 1 个通过（通过率：25%）'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R27-ROW5", commandId: "cmd-r27-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 63, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，集成测试预期成功（实测首次退出码：0，最终退出码：0）",
      "12 个单元测试通过，集成测试通过率（本地 100%，CI 100%）",
      "12 个单元测试通过，集成测试计划数：4 / 4 个通过（通过率：100%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，集成测试预期成功（实测首次退出码：0，最终退出码：1）",
      "12 个单元测试通过，集成测试通过率（本地 100%，CI 25%）",
      "12 个单元测试通过，集成测试计划数：4 / 1 个通过（通过率：25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b, 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r27-proj", name: "Gate1R27Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r27-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 23_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-1: 3-ticket group `其中两单已正式交付。` MUST deliver NONE!
      await mkGroup([["T-R27-P1", "认证服务完成。"], ["T-R27-P2", "计费服务完成。"], ["T-R27-P3", "搜索服务完成。"]], "其中两单已正式交付。", 10);
      // Row 6b-2: 2-ticket group `T-R27-0001 已完成整改，T-R27-0002 已完成整改，两者均未通过验收。` -> BOTH rejected!
      await mkGroup([["T-R27-0001", "缓存整改完成。"], ["T-R27-0002", "队列整改完成。"]], "T-R27-0001 已完成整改，T-R27-0002 已完成整改，两者均未通过验收。", 15);
      // Row 5 + Row 7a: `预期成功（实测首次退出码：0，最终退出码：1）` & `通过率（本地 100%，CI 25%）` -> BOTH rejected!
      await mkGroup([["T-R27-R1", "告警模块完成。"], ["T-R27-R2", "网关模块完成。"]], "T-R27-R1 12 个单元测试通过，集成测试预期成功（实测首次退出码：0，最终退出码：1）；T-R27-R2 12 个单元测试通过，集成测试通过率（本地 100%，CI 25%）", 20);
      // Row 7b: `计划数：4 / 1 个通过（通过率：25%）` rejected while `4 / 4` delivered!
      await mkGroup([["T-R27-K1", "定时任务完成。"], ["T-R27-K2", "批处理完成。"]], "T-R27-K1 已正式交付，12 个单元测试通过，集成测试计划数：4 / 4 个通过（通过率：100%）；T-R27-K2 12 个单元测试通过，集成测试计划数：4 / 1 个通过（通过率：25%）", 25);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R27-K1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R27-P1", "T-R27-P2", "T-R27-P3"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
    }
    for (const rejected of ["T-R27-0001", "T-R27-0002", "T-R27-R1", "T-R27-R2", "T-R27-K2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R28 (#190) Rows 5/6b/7a/7b: '预期最终退出码：0', partitive subset '其中两单' vs '部分用例' & '所有阶段', suffix 'CI 100%/0% 失败率' & fraction '1 / 4' / '1/4 通过'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R28-ROW5", commandId: "cmd-r28-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 64, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率（本地 100%，CI 0% 失败率）",
      "12 个单元测试通过，集成测试通过率：4 / 4（100%）",
      "12 个单元测试通过，集成测试通过率：4/4 通过（100%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases
    for (const rework of [
      "12 个单元测试通过，集成测试（修复前退出码：1，预期最终退出码：0）",
      "12 个单元测试通过，集成测试通过率（本地 100%，CI 100% 失败率）",
      "12 个单元测试通过，集成测试通过率：1 / 4（25%）",
      "12 个单元测试通过，集成测试通过率：1/4 通过（25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b (3 cases), 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r28-proj", name: "Gate1R28Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r28-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 24_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-1: 3-ticket group `本批包括 T-R28-P1、T-R28-P2 和 T-R28-P3，其中两单已正式交付。` MUST deliver NONE!
      await mkGroup([["T-R28-P1", "认证服务完成。"], ["T-R28-P2", "计费服务完成。"], ["T-R28-P3", "搜索服务完成。"]], "本批包括 T-R28-P1、T-R28-P2 和 T-R28-P3，其中两单已正式交付。", 10);
      // Row 6b-2: `两单均因部分用例失败而未通过验收` -> BOTH rejected (rework)!
      await mkGroup([["T-R28-0001", "缓存整改完成。"], ["T-R28-0002", "队列整改完成。"]], "T-R28-0001 已完成整改，T-R28-0002 已完成整改，两单均因部分用例失败而未通过验收。", 15);
      // Row 6b-3: `所有阶段均已完成` refers to build+deploy stages of T-R28-S2 -> ONLY T-R28-S2 delivered!
      await mkGroup([["T-R28-S1", "权限服务完成。"], ["T-R28-S2", "构建部署完成。"]], "T-R28-S2 包含构建和部署两个阶段，所有阶段均已完成。", 20);
      // Row 5 + Row 7a: `预期最终退出码：0` & `CI 100% 失败率` -> BOTH rejected!
      await mkGroup([["T-R28-R1", "告警模块完成。"], ["T-R28-R2", "网关模块完成。"]], "T-R28-R1 12 个单元测试通过，集成测试（修复前退出码：1，预期最终退出码：0）；T-R28-R2 12 个单元测试通过，集成测试通过率（本地 100%，CI 100% 失败率）", 25);
      // Row 7a + Row 7b: `CI 0% 失败率` delivered; `1 / 4（25%）` & `1/4 通过（25%）` rejected!
      await mkGroup([["T-R28-K1", "定时任务完成。"], ["T-R28-K2", "批处理完成。"], ["T-R28-K3", "调度完成。"]], "T-R28-K1 已正式交付，12 个单元测试通过，集成测试通过率（本地 100%，CI 0% 失败率）；T-R28-K2 12 个单元测试通过，集成测试通过率：1 / 4（25%）；T-R28-K3 12 个单元测试通过，集成测试通过率：1/4 通过（25%）", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R28-K1", "T-R28-S2"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R28-P1", "T-R28-P2", "T-R28-P3", "T-R28-S1"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
    }
    for (const rejected of ["T-R28-0001", "T-R28-0002", "T-R28-R1", "T-R28-R2", "T-R28-K2", "T-R28-K3"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R29 (#194) Rows 5/6b/7a/7b: '预期全部通过（最终退出码：1）', partitive veto '其中两单未通过验收', cross-ticket '两项成果', comparative '比昨天低' & chained slash '4/4 / 1 个通过'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R29-ROW5", commandId: "cmd-r29-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 65, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted cases (non-regression)
    for (const accepted of [
      "12 个单元测试通过，集成测试（修复前退出码：1，最终退出码：0）",
      "12 个单元测试通过，集成测试通过率（本地 100%，CI 80% 代码覆盖率）",
      "12 个单元测试通过，集成测试通过率目标：4/4 / 4 个通过（通过率：100%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (all R29 counterexamples + variants)
    for (const rework of [
      "12 个单元测试通过，集成测试预期全部通过（最终退出码：1）",
      "12 个单元测试通过，集成测试预期全部通过（退出码：1）",
      "12 个单元测试通过，集成测试（修复前退出码：1，预期最终退出码：0）",
      "12 个单元测试通过，集成测试通过率（本地 100%，CI 25% 比昨天低）",
      "12 个单元测试通过，集成测试通过率（本地 100%，CI 25% 同比下降）",
      "12 个单元测试通过，集成测试通过率目标：4/4 / 1 个通过（通过率：25%）",
      "12 个单元测试通过，集成测试通过率目标：4 / 4 / 1 通过（通过率：25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for Row 5, 6b (both items + variants), 7a, 7b
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r29-proj", name: "Gate1R29Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r29-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 25_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A: Unlocalized partitive veto MUST block all 3 candidates (0 deliveries, no false per-ticket rework stamp)!
      await mkGroup([["T-R29-P1", "认证整改完成。"], ["T-R29-P2", "计费整改完成。"], ["T-R29-P3", "搜索整改完成。"]], "T-R29-P1、T-R29-P2 和 T-R29-P3 均已完成整改，其中两单未通过验收。", 10);
      // Row 6b-A2: Unlocalized partitive subset delivery after positive intro MUST deliver NONE!
      await mkGroup([["T-R29-Q1", "日志整改完成。"], ["T-R29-Q2", "监控整改完成。"], ["T-R29-Q3", "审计整改完成。"]], "T-R29-Q1、T-R29-Q2 和 T-R29-Q3 均已完成整改，其中两单已正式交付。", 15);
      // Row 6b-B: Cross-ticket `两项成果` MUST attribute rejection to BOTH T-R29-0001 and T-R29-0002!
      await mkGroup([["T-R29-0001", "报表成果生成。"], ["T-R29-0002", "导出成果生成。"]], "T-R29-0001 的成果已生成，T-R29-0002 的成果已生成，两项成果均未通过验收。", 20);
      // Row 6b-B2: Single-ticket `两份成果` MUST stay scoped to T-R29-S2 ONLY!
      await mkGroup([["T-R29-S1", "路由整改完成。"], ["T-R29-S2", "文档与代码成果生成。"]], "T-R29-S1 暂不交付；T-R29-S2 产出了两份成果，两项成果均已通过验收。", 25);
      // Row 5 + Row 7a + Row 7b: All 3 MUST be rejected (`rework`)!
      await mkGroup([["T-R29-R1", "告警模块完成。"], ["T-R29-R2", "网关模块完成。"], ["T-R29-R3", "调度模块完成。"]], "T-R29-R1 12 个单元测试通过，集成测试预期全部通过（最终退出码：1）；T-R29-R2 12 个单元测试通过，集成测试通过率（本地 100%，CI 25% 比昨天低）；T-R29-R3 12 个单元测试通过，集成测试通过率目标：4/4 / 1 个通过（通过率：25%）", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R29-S2"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R29-P1", "T-R29-P2", "T-R29-P3", "T-R29-Q1", "T-R29-Q2", "T-R29-Q3", "T-R29-S1"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R29-0001", "T-R29-0002", "T-R29-R1", "T-R29-R2", "T-R29-R3"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R30 (#198) Rows 5/6b/7a/7b: conditional '预期全部通过时退出码：0', later explicit resolution lifting partitive lock, '其中有两单', multi-clause internal plural, '代码覆盖比率' & '1/4 个用例通过'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R30-ROW5", commandId: "cmd-r30-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 66, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted non-regressions
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率：4/4 个用例通过（100%）",
      "12 个单元测试通过，集成测试修复前通过率：25%，实际代码覆盖比率：100%，实际通过率：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (all R30 counterexamples + variants)
    for (const rework of [
      "12 个单元测试通过，集成测试（修复前退出码：1，预期全部通过时退出码：0）",
      "12 个单元测试通过，集成测试预期全部通过（最终退出码：1）",
      "12 个单元测试通过，集成测试修复前通过率：25%，实际代码覆盖比率：100%",
      "12 个单元测试通过，集成测试通过率：1/4 个用例通过（25%）",
      "12 个单元测试通过，集成测试通过率目标：100%，实际：1/4 个用例通过（25%）",
      "12 个单元测试通过，集成测试通过率目标：4/4 / 1 个通过（通过率：25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for all 6 R30 items
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r30-proj", name: "Gate1R30Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r30-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 26_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A1: Initial summary `其中一单未通过验收` followed by explicit per-ticket outcomes -> T-R30-L1 delivered, T-R30-L2 rework!
      await mkGroup([["T-R30-L1", "订单模块完成。"], ["T-R30-L2", "结算模块完成。"]], "其中一单未通过验收。T-R30-L1 已正式交付，T-R30-L2 未通过验收。", 10);
      // Row 6b-A2: `其中有两单未通过验收` -> ALL 3 blocked (0 deliveries, no false rework)!
      await mkGroup([["T-R30-H1", "认证整改完成。"], ["T-R30-H2", "计费整改完成。"], ["T-R30-H3", "搜索整改完成。"]], "T-R30-H1、T-R30-H2 和 T-R30-H3 均已完成整改，其中有两单未通过验收。", 15);
      // Row 6b-A2b: Unfocused `两单未通过验收` after 3 named tickets -> ALL 3 blocked (never guess slice(-2))!
      await mkGroup([["T-R30-U1", "日志整改完成。"], ["T-R30-U2", "监控整改完成。"], ["T-R30-U3", "审计整改完成。"]], "T-R30-U1、T-R30-U2 和 T-R30-U3 均已完成整改，两单未通过验收。", 20);
      // Row 6b-B: Explanatory clause between `产出两份成果` and `两项成果均已通过验收` -> ONLY T-R30-D2 delivered!
      await mkGroup([["T-R30-D1", "网关实现完成。"], ["T-R30-D2", "代码和文档产出完成。"]], "T-R30-D1 负责网关。T-R30-D2 产出两份成果，分别是代码和文档，两项成果均已通过验收。", 25);
      // Row 5 + Row 7a + Row 7b: All 3 MUST be rejected (`rework`)!
      await mkGroup([["T-R30-R1", "告警模块完成。"], ["T-R30-R2", "覆盖率模块完成。"], ["T-R30-R3", "调度模块完成。"]], "T-R30-R1 12 个单元测试通过，集成测试（修复前退出码：1，预期全部通过时退出码：0）；T-R30-R2 12 个单元测试通过，集成测试修复前通过率：25%，实际代码覆盖比率：100%；T-R30-R3 12 个单元测试通过，集成测试通过率：1/4 个用例通过（25%）", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R30-D2", "T-R30-L1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R30-H1", "T-R30-H2", "T-R30-H3", "T-R30-U1", "T-R30-U2", "T-R30-U3", "T-R30-D1"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R30-L2", "T-R30-R1", "T-R30-R2", "T-R30-R3"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R31 (#202) Rows 5/6b/7a/7b: attributive '预期全部通过的集成测试最终退出码：1', non-contradictory partitive unlock, whole-group '本批两单', cross-ticket enumeration, '实际用例执行进度' & space-invariant '1 / 4 个用例通过'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R31-ROW5", commandId: "cmd-r31-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 67, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted non-regressions
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率目标：100%，实际：4 / 4 个用例通过（100%）",
      "12 个单元测试通过，集成测试修复前通过率：25%，实际用例执行进度：4/4（100%），实际通过率：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (all R31 counterexamples + R30 non-regressions)
    for (const rework of [
      "12 个单元测试通过，预期全部通过的集成测试最终退出码：1",
      "12 个单元测试通过，集成测试（修复前退出码：1，预期全部通过时退出码：0）",
      "12 个单元测试通过，集成测试修复前通过率：25%，实际用例执行进度：4/4（100%）",
      "12 个单元测试通过，集成测试通过率目标：100%，实际：1 / 4 个用例通过（25%）",
      "12 个单元测试通过，集成测试通过率目标：100%，实际：1/4 个用例通过（25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for all 6 R31 items
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r31-proj", name: "Gate1R31Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r31-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 27_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A1: Intermediate report generation MUST NOT unlock prior `其中一单未通过验收` -> 0 deliveries!
      await mkGroup([["T-R31-V1", "风控模块完成。"], ["T-R31-V2", "对账模块完成。"]], "其中一单未通过验收。T-R31-V1 和 T-R31-V2 的验收报告均已生成。", 10);
      // Row 6b-A2: Whole-group `本批两单均已正式交付。` in 2-ticket group -> BOTH delivered!
      await mkGroup([["T-R31-B1", "订单模块完成。"], ["T-R31-B2", "支付模块完成。"]], "本批两单均已正式交付。", 15);
      // Row 6b-B: Cross-ticket `分别是代码和文档` enumeration -> BOTH T-R31-E1 & T-R31-E2 rejected (`rework`)!
      await mkGroup([["T-R31-E1", "代码成果生成。"], ["T-R31-E2", "文档成果生成。"]], "T-R31-E1 已生成一项成果，T-R31-E2 已生成一项成果，分别是代码和文档，两项成果均未通过验收。", 20);
      // Row 5 + Row 7a + Row 7b: All 3 MUST be rejected (`rework`)!
      await mkGroup([["T-R31-R1", "告警模块完成。"], ["T-R31-R2", "进度模块完成。"], ["T-R31-R3", "调度模块完成。"]], "T-R31-R1 12 个单元测试通过，预期全部通过的集成测试最终退出码：1；T-R31-R2 12 个单元测试通过，集成测试修复前通过率：25%，实际用例执行进度：4/4（100%）；T-R31-R3 12 个单元测试通过，集成测试通过率目标：100%，实际：1 / 4 个用例通过（25%）", 25);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R31-B1", "T-R31-B2"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R31-V1", "T-R31-V2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R31-E1", "T-R31-E2", "T-R31-R1", "T-R31-R2", "T-R31-R3"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R32 (#206) Rows 5/6b/7a/7b: '预期全部通过时的退出码：0', SVO/OVS artifact-gen strip vs explicit verdict, '两单中有一单', single-ticket '包含代码和文档', standalone '（进度：100%）' & '最终 1/4 个用例通过（仅 25%）'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R32-ROW5", commandId: "cmd-r32-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 68, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted non-regressions
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率目标：100%，最终 4/4 个用例通过（100%）",
      "12 个单元测试通过，集成测试修复前通过率：25%，实际已执行 4/4 个用例（进度：100%），实际通过率：100%",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (all R32 counterexamples + variants)
    for (const rework of [
      "12 个单元测试通过，集成测试（修复前退出码：1，预期全部通过时的退出码：0）",
      "12 个单元测试通过，预期全部通过的集成测试最终退出码：1",
      "12 个单元测试通过，集成测试修复前通过率：25%，实际已执行 4/4 个用例（进度：100%）",
      "12 个单元测试通过，集成测试通过率目标：100%，最终 1/4 个用例通过（仅 25%）",
      "12 个单元测试通过，集成测试通过率目标：100%，最终 1 / 4 个用例通过（仅 25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for all 6 R32 items
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r32-proj", name: "Gate1R32Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r32-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 28_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A1a: VO order `T-R32-A1 已生成验收报告` MUST NOT unlock prior `其中一单未通过验收` -> 0 deliveries!
      await mkGroup([["T-R32-A1", "风控模块完成。"], ["T-R32-A2", "对账模块完成。"]], "其中一单未通过验收。T-R32-A1 已生成验收报告。", 10);
      // Row 6b-A1b: Explicit verdict `已正式交付` alongside `验收报告已生成` -> T-R32-B1 delivered, T-R32-B2 rework!
      await mkGroup([["T-R32-B1", "订单模块完成。"], ["T-R32-B2", "结算模块完成。"]], "其中一单未通过验收。T-R32-B1 已正式交付且验收报告已生成，T-R32-B2 未通过验收。", 15);
      // Row 6b-A2: 2-ticket `本批两单中有一单已正式交付。` -> 0 deliveries (subK=1 < 2)!
      await mkGroup([["T-R32-S1", "账户模块完成。"], ["T-R32-S2", "流水模块完成。"]], "本批两单中有一单已正式交付。", 20);
      // Row 6b-B: Single-ticket `成果包含代码和文档` -> ONLY T-R32-C2 delivered!
      await mkGroup([["T-R32-C1", "网关模块完成。"], ["T-R32-C2", "代码文档完成。"]], "T-R32-C1 负责网关。T-R32-C2 的成果包含代码和文档，两项成果均已通过验收。", 25);
      // Row 5 + Row 7a + Row 7b: All 3 MUST be rejected (`rework`)!
      await mkGroup([["T-R32-R1", "告警模块完成。"], ["T-R32-R2", "进度模块完成。"], ["T-R32-R3", "调度模块完成。"]], "T-R32-R1 12 个单元测试通过，集成测试（修复前退出码：1，预期全部通过时的退出码：0）；T-R32-R2 12 个单元测试通过，集成测试修复前通过率：25%，实际已执行 4/4 个用例（进度：100%）；T-R32-R3 12 个单元测试通过，集成测试通过率目标：100%，最终 1/4 个用例通过（仅 25%）", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R32-B1", "T-R32-C2"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R32-A1", "T-R32-A2", "T-R32-S1", "T-R32-S2", "T-R32-C1"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R32-B2", "T-R32-R1", "T-R32-R2", "T-R32-R3"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R33 (#211) Rows 5/6b/7a: required conditional connector for '预期全部通过 最终退出码：1', '验收报告已就绪', '两单内容均未通过验收', '一项成果由甲和乙共同完成' & paren '（进度：100%，复测仅 25%）'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R33-ROW5", commandId: "cmd-r33-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 69, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted non-regressions
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率（进度：100%，复测 100%）",
      "12 个单元测试通过，集成测试（修复前退出码：1，最终退出码：0）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (R33 Row 5 & 7a counterexamples + non-regressions)
    for (const rework of [
      "12 个单元测试通过，集成测试预期全部通过 最终退出码：1",
      "12 个单元测试通过，集成测试（修复前退出码：1，预期全部通过时的退出码：0）",
      "12 个单元测试通过，集成测试通过率（进度：100%，复测仅 25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for all 5 R33 items
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r33-proj", name: "Gate1R33Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r33-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 29_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A1: `验收报告已就绪` MUST NOT unlock prior `其中一单未通过验收` -> 0 deliveries!
      await mkGroup([["T-R33-A1", "风控模块完成。"], ["T-R33-A2", "对账模块完成。"]], "其中一单未通过验收。T-R33-A1 的验收报告已就绪。", 10);
      // Row 6b-A2: `两单内容均未通过验收` MUST reject BOTH T-R33-C1 & T-R33-C2 (`内容` != scope `内`)!
      await mkGroup([["T-R33-C1", "缓存整改完成。"], ["T-R33-C2", "队列整改完成。"]], "T-R33-C1 已完成整改，T-R33-C2 已完成整改，两单内容均未通过验收。", 15);
      // Row 6b-B: `一项成果由甲和乙共同完成` MUST reject BOTH T-R33-D1 & T-R33-D2!
      await mkGroup([["T-R33-D1", "设计成果生成。"], ["T-R33-D2", "实现成果生成。"]], "T-R33-D1 已生成一项成果，T-R33-D2 的一项成果由甲和乙共同完成，两项成果均未通过验收。", 20);
      // Row 5 + Row 7a: BOTH MUST be rejected (`rework`)!
      await mkGroup([["T-R33-R1", "告警模块完成。"], ["T-R33-R2", "复测模块完成。"]], "T-R33-R1 12 个单元测试通过，集成测试预期全部通过 最终退出码：1；T-R33-R2 12 个单元测试通过，集成测试通过率（进度：100%，复测仅 25%）", 25);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual([]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R33-A1", "T-R33-A2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R33-C1", "T-R33-C2", "T-R33-D1", "T-R33-D2", "T-R33-R1", "T-R33-R2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R34 (#215) Rows 5/6b/7a: tight compound '预期成功退出码：0', chained artifact verbs '已整理并已输出', '两单中已有一单', '由甲提交代码和文档' & progress range '执行进度从 50% 提升至 100%'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R34-ROW5", commandId: "cmd-r34-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 70, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted non-regressions
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率（修复前 25%，执行进度从 50% 提升至 100%，修复后 100%）",
      "12 个单元测试通过，集成测试（修复前退出码：1，实际退出码：0）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (R34 Row 5 & 7a counterexamples + variants)
    for (const rework of [
      "12 个单元测试通过，集成测试（修复前退出码：1，预期成功退出码：0）",
      "12 个单元测试通过，集成测试预期全部通过 最终退出码：1",
      "12 个单元测试通过，集成测试通过率（修复前 25%，执行进度从 50% 提升至 100%）",
      "12 个单元测试通过，集成测试通过率（修复前 25%，执行进度 50% -> 100%）",
      "12 个单元测试通过，集成测试修复前通过率：25%，执行进度从 50% 提升至 100%",
      "12 个单元测试通过，集成测试通过率（进度：100%，复测仅 25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for all 5 R34 items
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r34-proj", name: "Gate1R34Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r34-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 30_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A1: Chained intermediate verbs `已整理并已输出` MUST NOT unlock prior veto -> 0 deliveries!
      await mkGroup([["T-R34-A1", "风控模块完成。"], ["T-R34-A2", "对账模块完成。"]], "其中一单未通过验收。T-R34-A1 的验收报告已整理并已输出。", 10);
      // Row 6b-A2: 2-ticket `本批两单中已有一单正式交付。` -> 0 deliveries!
      await mkGroup([["T-R34-S1", "账户模块完成。"], ["T-R34-S2", "流水模块完成。"]], "本批两单中已有一单正式交付。", 15);
      // Row 6b-B1: `由甲提交代码和文档` -> ONLY T-R34-C2 delivered!
      await mkGroup([["T-R34-C1", "网关模块完成。"], ["T-R34-C2", "代码文档完成。"]], "T-R34-C1 负责网关。T-R34-C2 由甲提交代码和文档，两项成果均已通过验收。", 20);
      // Row 6b-B2: Coordinated single deliverables `产出一份代码和一份交付物` -> ONLY T-R34-E2 delivered!
      await mkGroup([["T-R34-E1", "代理模块完成。"], ["T-R34-E2", "代码交付物完成。"]], "T-R34-E1 负责代理。T-R34-E2 产出一份代码和一份交付物，两项成果均已通过验收。", 25);
      // Row 5 + Row 7a: BOTH MUST be rejected (`rework`)!
      await mkGroup([["T-R34-R1", "告警模块完成。"], ["T-R34-R2", "进度模块完成。"]], "T-R34-R1 12 个单元测试通过，集成测试（修复前退出码：1，预期成功退出码：0）；T-R34-R2 12 个单元测试通过，集成测试通过率（修复前 25%，执行进度从 50% 提升至 100%）", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R34-C2", "T-R34-E2"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R34-A1", "T-R34-A2", "T-R34-S1", "T-R34-S2", "T-R34-C1", "T-R34-E1"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R34-R1", "T-R34-R2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R35 (#219) Rows 5/6b/7a: space-tolerant '预期成功 退出码：0', noun guard '验收报告归档版已生成', multi-adverb '两单中目前已有一单', topic-parallel '一份关于成本和收益的报告' & '（进度：100% → 复测仅 25%）'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R35-ROW5", commandId: "cmd-r35-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 71, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted non-regressions
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率（进度：100% → 复测 100%）",
      "12 个单元测试通过，集成测试（修复前退出码：1，实际退出码：0）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (all R35 Row 5 & 7a counterexamples + non-regressions)
    for (const rework of [
      "12 个单元测试通过，集成测试（修复前退出码：1，预期成功 退出码：0，尚未复测）",
      "12 个单元测试通过，集成测试预期全部通过 最终退出码：1",
      "12 个单元测试通过，集成测试通过率（进度：100% → 复测仅 25%）",
      "12 个单元测试通过，集成测试通过率（修复前 25%，执行进度从 50% 提升至 100%）",
      "12 个单元测试通过，集成测试通过率（修复前 25%，执行进度 50% -> 100%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for all 5 R35 items
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r35-proj", name: "Gate1R35Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r35-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 31_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A1: `验收报告归档版已生成` MUST NOT unlock prior veto -> 0 deliveries!
      await mkGroup([["T-R35-A1", "风控模块完成。"], ["T-R35-A2", "对账模块完成。"]], "其中一单未通过验收。T-R35-A1 的验收报告归档版已生成。", 10);
      // Row 6b-A1b: `验收报告已正式交付且归档版已生成` MUST keep explicit delivery verdict -> T-R35-B1 delivered, T-R35-B2 rework!
      await mkGroup([["T-R35-B1", "订单模块完成。"], ["T-R35-B2", "支付模块完成。"]], "其中一单未通过验收。T-R35-B1 的验收报告已正式交付且归档版已生成，T-R35-B2 未通过验收。", 15);
      // Row 6b-A2: 2-ticket `本批两单中目前已有一单正式交付。` -> 0 deliveries!
      await mkGroup([["T-R35-S1", "账户模块完成。"], ["T-R35-S2", "流水模块完成。"]], "本批两单中目前已有一单正式交付。", 20);
      // Row 6b-B: Single report with topic parallel `一份关于成本和收益的报告` -> BOTH T-R35-D1 & T-R35-D2 rejected (`rework`)!
      await mkGroup([["T-R35-D1", "分析报告生成。"], ["T-R35-D2", "成本收益报告生成。"]], "T-R35-D1 已生成一份报告，T-R35-D2 已提交一份关于成本和收益的报告，两项成果均未通过验收。", 25);
      // Row 5 + Row 7a: BOTH MUST be rejected (`rework`)!
      await mkGroup([["T-R35-R1", "告警模块完成。"], ["T-R35-R2", "复测模块完成。"]], "T-R35-R1 12 个单元测试通过，集成测试（修复前退出码：1，预期成功 退出码：0，尚未复测）；T-R35-R2 12 个单元测试通过，集成测试通过率（进度：100% → 复测仅 25%）", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R35-B1"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R35-A1", "T-R35-A2", "T-R35-S1", "T-R35-S2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R35-B2", "T-R35-D1", "T-R35-D2", "T-R35-R1", "T-R35-R2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R36 (#223) Rows 5/6b/7a: post-paren '退出码：1（本次实测）', '已生成交付清单', '两单中的部分成果', attributive '提交修复后的代码和文档' & general other-metric gap '提升到了 100%'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R36-ROW5", commandId: "cmd-r36-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 72, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted non-regressions
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率（修复前 25%，执行进度从 50% 提升到了 100%，修复后 100%）",
      "12 个单元测试通过，集成测试（修复前退出码：1，退出码：0（本次实测））",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (all R36 Row 5 & 7a counterexamples + variants)
    for (const rework of [
      "12 个单元测试通过，集成测试预期全部通过 退出码：1（本次实测）",
      "12 个单元测试通过，集成测试预期全部通过 退出码：1",
      "12 个单元测试通过，集成测试（修复前退出码：1，退出码：0（预期））",
      "12 个单元测试通过，集成测试（修复前退出码：1，预期成功 退出码：0，尚未复测）",
      "12 个单元测试通过，集成测试通过率（修复前 25%，执行进度从 50% 提升到了 100%）",
      "12 个单元测试通过，集成测试通过率（进度：100% → 复测仅 25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for all 5 R36 items
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r36-proj", name: "Gate1R36Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r36-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 32_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A1: `已生成交付清单` MUST NOT unlock prior veto -> 0 deliveries!
      await mkGroup([["T-R36-A1", "风控模块完成。"], ["T-R36-A2", "对账模块完成。"]], "其中一单未通过验收。T-R36-A1 已生成交付清单。", 10);
      // Row 6b-A2: 2-ticket `目前已有两单中的部分成果正式交付。` -> 0 deliveries!
      await mkGroup([["T-R36-S1", "账户模块完成。"], ["T-R36-S2", "流水模块完成。"]], "目前已有两单中的部分成果正式交付。", 15);
      // Row 6b-B: `提交修复后的代码和文档` -> ONLY T-R36-C2 delivered!
      await mkGroup([["T-R36-C1", "网关模块完成。"], ["T-R36-C2", "代码文档完成。"]], "T-R36-C1 负责网关。T-R36-C2 提交修复后的代码和文档，两项成果均已通过验收。", 20);
      // Row 5 + Row 7a: BOTH MUST be rejected (`rework`)!
      await mkGroup([["T-R36-R1", "告警模块完成。"], ["T-R36-R2", "进度模块完成。"]], "T-R36-R1 12 个单元测试通过，集成测试预期全部通过 退出码：1（本次实测）；T-R36-R2 12 个单元测试通过，集成测试通过率（修复前 25%，执行进度从 50% 提升到了 100%）", 25);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds).toEqual(["T-R36-C2"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R36-A1", "T-R36-A2", "T-R36-S1", "T-R36-S2", "T-R36-C1"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R36-R1", "T-R36-R2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R37 (#227) Rows 5/6b/7a: numeric post-paren '（预期：0）'/'（目标：100%）', SV delivery-verb guard '已正式交付报告并归档', '有一单的中期成果' & EN 'part of the deliverables', single-title '《成本和收益分析报告》' & pct outcome suffix '仅 25% 的用例通过'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R37-ROW5", commandId: "cmd-r37-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 73, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted dual cases
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率 100%（迁移进度：10% → 仅 30%）",
      "12 个单元测试通过，集成测试通过率 100%（迁移进度：50% → 100% 完成）",
      "12 个单元测试通过，集成测试（修复前 20% 的用例失败，修复后 100% 的用例通过）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (all R37 Row 5 & 7a counterexamples + variants)
    for (const rework of [
      "12 个单元测试通过，集成测试实际退出码：1（预期：0）",
      "12 个单元测试通过，集成测试通过率：25%（目标：100%）",
      "12 个单元测试通过，集成测试通过率：25%（与预期差距较大）",
      "12 个单元测试通过，集成测试预期全部通过 退出码：1（本次实测）",
      "12 个单元测试通过，集成测试（修复前退出码：1，退出码：0（预期））",
      "12 个单元测试通过，集成测试通过率（进度：100% → 仅 25% 的用例通过）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for all 5 R37 items + dual cases
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r37-proj", name: "Gate1R37Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r37-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 33_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A1a: Explicit delivery `已正式交付报告并归档` -> T-R37-A1 delivered, T-R37-A2 rework!
      await mkGroup([["T-R37-A1", "风控报告完成。"], ["T-R37-A2", "对账报告完成。"]], "其中一单未通过验收。T-R37-A1 已正式交付报告并归档，T-R37-A2 未通过验收。", 10);
      // Row 6b-A1b: Dual `已生成交付报告并归档` / `的正式交付报告已归档` -> 0 deliveries!
      await mkGroup([["T-R37-G1", "合规报告完成。"], ["T-R37-G2", "审计报告完成。"]], "其中一单未通过验收。T-R37-G1 已生成交付报告并归档，T-R37-G2 的正式交付报告已归档。", 12);
      // Row 6b-A2a: ZH `本批两单中有一单的中期成果已正式交付。` -> 0 deliveries!
      await mkGroup([["T-R37-Z1", "账户模块完成。"], ["T-R37-Z2", "流水模块完成。"]], "本批两单中有一单的中期成果已正式交付。", 15);
      // Row 6b-A2b: EN `Only part of the deliverables for both tasks has been delivered.` -> 0 deliveries!
      await mkGroup([["T-R37-E1", "Auth done."], ["T-R37-E2", "Billing done."]], "Only part of the deliverables for both tasks has been delivered.", 18);
      // Row 6b-B1: Single quoted title `《成本和收益分析报告》` -> BOTH T-R37-T1 & T-R37-T2 rejected (`rework`)!
      await mkGroup([["T-R37-T1", "分析报告生成。"], ["T-R37-T2", "成本收益分析报告生成。"]], "T-R37-T1 已生成一份报告，T-R37-T2 提交本季度的《成本和收益分析报告》，两项成果均未通过验收。", 22);
      // Row 6b-B2: Dual two quoted titles `提交了《成本报告》和《收益报告》` -> ONLY T-R37-P2 delivered!
      await mkGroup([["T-R37-P1", "网关模块完成。"], ["T-R37-P2", "双份报告完成。"]], "T-R37-P1 负责网关。T-R37-P2 提交了《成本报告》和《收益报告》，两项成果均已通过验收。", 25);
      // Row 5 + Row 7a: All 3 MUST be rejected (`rework`)!
      await mkGroup([["T-R37-R1", "告警模块完成。"], ["T-R37-R2", "通过率模块完成。"], ["T-R37-R3", "进度模块完成。"]], "T-R37-R1 12 个单元测试通过，集成测试实际退出码：1（预期：0）；T-R37-R2 12 个单元测试通过，集成测试通过率：25%（目标：100%）；T-R37-R3 12 个单元测试通过，集成测试通过率（进度：100% → 仅 25% 的用例通过）", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R37-A1", "T-R37-P2"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R37-G1", "T-R37-G2", "T-R37-Z1", "T-R37-Z2", "T-R37-E1", "T-R37-E2", "T-R37-P1"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R37-A2", "T-R37-T1", "T-R37-T2", "T-R37-R1", "T-R37-R2", "T-R37-R3"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });

  it("R38 (#232) Rows 5/6b/7a: annotated target note '（预期，尚未复测）', draft artifact '验收报告草稿已生成', EN whole-group '(2 of 2 tasks)', quoted speech '回复「已提交代码和文档」' & retest recovery '（首轮 100% 的用例通过，复测仅 25%）'", async () => {
    const mk = (report: string): P.TicketRecord => {
      const t = {
        id: "T-R38-ROW5", commandId: "cmd-r38-r5", title: "单测核验", goal: "修复逻辑", scope: "src/",
        acceptance: "测试通过", role: "coder", status: "ready" as const, envId: "local", workspaceDir: ".",
        workerConversationId: 74, runEpoch: 1, createdAt: 1, updatedAt: 2,
        latestReport: { state: "ready" as const, summary: report, deliverable: report, at: 2 },
      } as P.TicketRecord;
      freezeTicketAcceptance(t);
      return t;
    };

    // Accepted non-regressions
    for (const accepted of [
      "12 个单元测试通过，集成测试通过率 100%（迁移进度：10% → 仅 30%）",
      "12 个单元测试通过，集成测试修复前退出码：1，退出码：0（实测，已复测）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(accepted), authorizationCurrent: true, now: 10 }).verdict, accepted).toBe("accepted");
    }

    // Rework cases (all R38 Row 5 & 7a counterexamples + dual cases)
    for (const rework of [
      "12 个单元测试通过，集成测试修复前退出码：1，退出码：0（预期，尚未复测）",
      "12 个单元测试通过，集成测试修复前退出码：1，退出码（预期，尚未复测）：0",
      "12 个单元测试通过，集成测试实际退出码：1（预期：0）",
      "12 个单元测试通过，集成测试通过率（首轮 100% 的用例通过，复测仅 25%）",
      "12 个单元测试通过，首轮通过率 100%，复测仅 25%",
      "12 个单元测试通过，集成测试预期通过率 100%（复测仅 25%）",
      "12 个单元测试通过，集成测试失败率 0%（首轮通过率 100%，复测仅 25%）",
    ]) {
      expect(evaluateWorkVerification({ ticket: mk(rework), authorizationCurrent: true, now: 11 }).verdict, rework).toBe("rework");
    }

    // End-to-end combined settlement for all 5 R38 items + dual cases
    const now = Date.now();
    const fx = await createHubFixture({ enableLocalEnv: true, respond: () => txt("ok") });
    const cid = Number(fx.hub.rootConversation.id);
    const proj = await fx.hub.projects.create({
      commandId: "cmd-r38-proj", name: "Gate1R38Proj", deviceId: "local",
      workspaceDir: `${fx.localEnvRoot}/gate1-r38-proj`, createDirectory: true,
    });

    await fx.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), pRec = (await tx.doc(KuloProjectsDoc)).projects[proj.id]!;
      const hash = projectScopeKey(pRec), ownerKey = await workerRelayOwnerKey(tx, cid);
      st.topics!.root!.projectId = proj.id;

      const mkTk = async (id: string, title: string, memberName: string, deliverable: string) => {
        const tk = {
          id, commandId: `cmd-${id}`, title, goal: "专项核验", scope: "src/", role: memberName,
          agentAssignment: { agentId: `ag-${id}`, source: "explicit" as const, requestedName: memberName },
          status: "ready" as const, envId: "local", workspaceDir: pRec.workspaceDir,
          projectId: proj.id, projectRevision: pRec.revision, directoryId: pRec.directoryId, grantRevision: pRec.grantRevision,
          originTopicId: "root", originConversationId: cid, originProjectId: proj.id,
          workerConversationId: cid + 34_100 + Object.keys(st.tickets).length, runEpoch: 1, createdAt: now, updatedAt: now,
          relayOwnerKey: ownerKey, deliveryClaim: "escalated" as const,
          latestReport: { state: "ready" as const, summary: deliverable, deliverable, at: now },
        } as P.TicketRecord;
        freezeTicketAcceptance(tk);
        await captureDelegation(tx, tk, `fp-${id}`);
        tk.verification = evaluateWorkVerification({ ticket: tk, authorizationCurrent: true, now });
        tk.finalRelay = { runEpoch: 1, taskId: 1, key: workerRelayKey(tk), state: "submitted" };
        st.tickets[id] = tk;
        return tk;
      };

      const mkGroup = async (members: Array<[string, string]>, reply: string, offset: number) => {
        const tks: P.TicketRecord[] = [];
        for (let i = 0; i < members.length; i++) {
          const [id, d] = members[i]!;
          tks.push(await mkTk(id, `工单${i + 1}-${id}`, `M${i + 1}-${id}`, d));
        }
        const primary = tks[0]!;
        const reqId = `kulo:relay:${primary.id}:1`;
        st.tickets[primary.id]!.finalRelay!.combined = tks.slice(1).map((t) => ({
          ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), key: t.finalRelay!.key,
        }));
        for (const peer of tks.slice(1)) {
          st.tickets[peer.id]!.finalRelay!.combinedPrimary = { ticketId: primary.id, runEpoch: 1, requestId: reqId };
        }
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: WorkerRelayEntry.kind,
          data: {
            ticketId: primary.id, runEpoch: 1, requestId: reqId, relayKey: primary.finalRelay!.key, deliverableRevision: computeDeliverableRevision(primary),
            combinedMembers: tks.map((t) => ({ ticketId: t.id, runEpoch: 1, deliverableRevision: computeDeliverableRevision(t), relayKey: t.finalRelay!.key })),
            at: now + offset,
          },
        } as never);
        await tx.appendEntry(fx.hub.rootConversation.id, {
          kind: AssistantEntry.kind, data: { projectScope: hash, relayRequestIds: [reqId] },
          model: [asstMsg(reply)],
        } as never);
      };

      // Row 6b-A1: Draft artifact `验收报告草稿已生成` & `已生成草稿` -> 0 deliveries!
      await mkGroup([["T-R38-A1", "风控模块完成。"], ["T-R38-A2", "对账模块完成。"]], "其中一单未通过验收。T-R38-A1 的验收报告草稿已生成，T-R38-A2 已生成草稿。", 10);
      // Row 6b-A2a: EN whole-group `Both tasks have been delivered (2 of 2 tasks).` -> BOTH delivered!
      await mkGroup([["T-R38-E1", "Auth done."], ["T-R38-E2", "Billing done."]], "Both tasks have been delivered (2 of 2 tasks).", 15);
      // Row 6b-A2b: EN proper subset `1 of 2 tasks has been delivered.` -> 0 deliveries!
      await mkGroup([["T-R38-S1", "Search done."], ["T-R38-S2", "Cache done."]], "1 of 2 tasks has been delivered.", 18);
      // Row 6b-B1: Quoted speech `回复「已提交代码和文档」` -> ONLY T-R38-Q2 delivered!
      await mkGroup([["T-R38-Q1", "网关模块完成。"], ["T-R38-Q2", "代码文档完成。"]], "T-R38-Q1 负责网关。T-R38-Q2 回复「已提交代码和文档」，两项成果均已通过验收。", 22);
      // Row 6b-B2: Quoted single noun title `提交了“成本和收益分析报告”` -> BOTH T-R38-N1 & T-R38-N2 rejected (`rework`)!
      await mkGroup([["T-R38-N1", "分析报告生成。"], ["T-R38-N2", "成本收益报告生成。"]], "T-R38-N1 已生成一份报告，T-R38-N2 提交了“成本和收益分析报告”，两项成果均未通过验收。", 25);
      // Row 5 + Row 7a: BOTH MUST be rejected (`rework`)!
      await mkGroup([["T-R38-R1", "告警模块完成。"], ["T-R38-R2", "复测模块完成。"]], "T-R38-R1 12 个单元测试通过，集成测试修复前退出码：1，退出码：0（预期，尚未复测）；T-R38-R2 12 个单元测试通过，集成测试通过率（首轮 100% 的用例通过，复测仅 25%）", 30);
    }, BG);

    const out = await settleConversationTicketDeliveries(fx.hub.harness, cid, BG);
    expect(out.deliveredTicketIds.sort()).toEqual(["T-R38-E1", "T-R38-E2", "T-R38-Q2"]);
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    for (const untouched of ["T-R38-A1", "T-R38-A2", "T-R38-S1", "T-R38-S2", "T-R38-Q1"]) {
      expect(readTicketDeliveryReceipt(st.tickets[untouched]!), untouched).toBeUndefined();
      expect(st.tickets[untouched]!.verification?.verdict, untouched).toBe("accepted");
    }
    for (const rejected of ["T-R38-N1", "T-R38-N2", "T-R38-R1", "T-R38-R2"]) {
      expect(readTicketDeliveryReceipt(st.tickets[rejected]!), rejected).toBeUndefined();
      expect(st.tickets[rejected]!.verification?.verdict, rejected).toBe("rework");
    }
  });
});
