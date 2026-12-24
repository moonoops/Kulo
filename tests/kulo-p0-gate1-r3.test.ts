import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type Conversation, type Cursor, type EntryId, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { situationIdFromKey } from "../packages/hub/src/assistant-engine.js";
import type { StoredAssistantEvent } from "../packages/hub/src/assistant-ledger.js";
import { doesOutgoingMatchMatter, evaluateOutgoingResolution } from "../packages/hub/src/assistant-matter.js";
import { AssistantProactiveWakeService } from "../packages/hub/src/assistant-proactive.js";
import {
  AssistantDoc, createWatchRuleInDoc, ensureAssistantState,
  settleOutgoingBatchInDoc, upsertAssistantCardInDoc, type AssistantDurableState,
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
import { workerRelayKey, workerRelayOwnerKey } from "../packages/hub/src/scheduler-relay.js";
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

    const chain1Stage1 = await fx.hub.dispatchTicket({
      commandId: "cmd-r8-c1-s1", title: "Chain1Stage1", goal: "链1阶段1", scope: "src/",
      projectId: proj.id, memberId: memA1.id, originConversationId: cid, originTurn: { conversationId: cid, inputEntryIds: [src1Id] },
    });
    const chain2Stage1 = await fx.hub.dispatchTicket({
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
    const { hub } = await createHubFixture({ enableLocalEnv: false, respond: () => txt("ok") });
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
