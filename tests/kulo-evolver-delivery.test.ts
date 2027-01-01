import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { KULO_VERSION } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { historyAccess, historyView } from "../packages/hub/src/authorized-history-access.js";
import { publicationWindow } from "../packages/hub/src/authorized-history-facts.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { deliveryRelay, reviewLink } from "../packages/hub/src/delivery-observation.js";
import { decisionInputs } from "../packages/hub/src/delivery-reconstruction.js";
import { TurnContextDoc } from "../packages/hub/src/turn-projection.js";
import { auditDecisionMaterial } from "../packages/hub/src/evolver-delivery-material.js";
import { submissionLink } from "../packages/hub/src/conversation-links.js";
import { memberRequestId } from "../packages/hub/src/member-observation.js";
import { parseEvolverToolInput } from "../packages/hub/src/tools-evolver.js";
import { canonicalFingerprint, sha256 } from "../packages/hub/src/capability-helpers.js";
import { compareEvolverTrials, type TrialObservation } from "../packages/hub/src/evolver-comparison.js";
import { deliveryOutcome, scoreDelivery } from "../packages/hub/src/evolver-delivery-scoring.js";
import { packageBuildSource } from "../packages/hub/src/customization-source.js";
import { baseline, candidate, runDelivery, scriptPrompt, deliveryCases as cases } from "./helpers/evolver-delivery-fixture.js";
import { overflow, reports } from "./helpers/evolver-delivery-reports.js";
import { review } from "./helpers/evolver-delivery-review.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

async function trialInputs() {
  // Same inventory as a source build. No archive, install or running-release
  // claim. Include the scripts and evaluator in addition to runtime inputs.
  const { inputs, source } = await packageBuildSource(fileURLToPath(new URL("../", import.meta.url)), undefined, KULO_VERSION);
  return { runtime: inputs, sourceTree: source.treeHash };
}

describe("Evolver offline delivery through isolated Hubs", () => {
  it("does not treat the previous inline report as the user's new follow-up", async () => {
    const fx = await createHubFixture({
      enableLocalEnv: true,
      orchestrator: [
        toolTurn("kulo_dispatch", { command_id: "first", title: "检查", goal: "检查配置", scope: "配置", inline_wait_ms: 4_000 }),
        "收到第一轮。", "收到第二轮。",
      ],
      worker: ["第一轮", "第二轮"].map(summary => toolTurn("kulo_report", { state: "ready", summary, deliverable: summary })),
    });
    const { hub } = fx;
    try {
      await sendAndWait(hub, "先检查一次配置。");
      const ticket = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)[0]!;
      const first = await ticket();
      expect(first).toMatchObject({ deliveryClaim: "claimed_inline", inlineResult: { summary: "第一轮" } });
      await hub.steerTicket({ commandId: "follow-up", ticketId: first.id, text: "再检查一次。" });
      const settled = await waitFor(async () => {
        const current = await ticket();
        return current.runEpoch === 2 && current.finalRelay && !current.finalRelayPending && current;
      });
      expect(settled).toMatchObject({ latestReport: { summary: "第二轮" }, finalRelay: { state: "submitted" } });
      expect(settled.inlineResult).toBeUndefined();
      await waitFor(async () => (await hub.rootConversation.entries({}, 100, undefined, BG)).items.some(e =>
        WorkerRelayEntry.is(e) && e.data.ticketId === first.id && e.data.runEpoch === 2));
      await waitFor(async () => (await hub.getTopicView("root", BG)).messages.some(m => m.text === "收到第二轮。"));
    } finally { await fx.close(); }
  });

  it("H1–H6 replay the historical member-v1 review in two isolated arms, without selecting a winner", async () => {
    const observations: TrialObservation[] = [];
    const inputs = await trialInputs();
    const model = sha256("test-model"), conditions = canonicalFingerprint([inputs, review.sourceDigest, "member-api", "root", "private", "delegated"]);
    for (const [index, { id, item, script }] of cases.entries()) {
      const revise = script.action === "revise", internal = !("html" in item);
      for (const variant of index % 2 ? ["B", "A"] as const : ["A", "B"] as const) {
        const r = await runDelivery(variant, item, script);
        expect(r.rounds).toHaveLength(revise ? 2 : 1);
        const first = r.rounds[0]!, last = r.rounds.at(-1)!;
        expect(first.modelBody).toBe(internal ? item.internal : item.html);
        expect(first.summary).toBe(item.summary);
        expect(r.ticket.executionRoute).toBeUndefined();
        expect(r.ticket).toMatchObject({ executionVersion: "member-v1", runEpoch: r.rounds.length, originTopicId: "root",
          memberExecution: { memberId: r.target.memberId, scope: "private" }, finalRelay: { state: "submitted" } });
        expect(r.calls.filter(c => c.role === "worker")).toHaveLength(internal ? 1 : r.rounds.length * 3);
        expect(r.calls.filter(c => c.role === "worker").every(c => c.hasSource && c.model === "member-api")).toBe(true);
        expect(r.relays).toHaveLength(r.rounds.length);
        expect(r.facts).toHaveLength(1);
        expect(r.facts[0]?.deliveries).toMatchObject(r.rounds.map(round => ({
          epoch: round.runEpoch, path: "builtin", internal, inspection: "complete", adapterInput: "matched",
          member: { reportedCalls: internal ? 1 : 3 },
          decision: round.decision === "withhold" ? "reply" : round.decision,
          publication: round.decision === "publish" ? "recorded" : "unverified",
        })));
        for (const secret of [r.ticket.id, first.assetId, first.digest, first.summary, "result.html"]) {
          expect(JSON.stringify(r.facts[0]?.deliveries)).not.toContain(secret);
        }
        for (const [i, round] of r.rounds.entries()) {
          const captured = r.traces[i]!.calls;
          expect(round.receipt).toMatchObject({ decision: round.decision === "withhold" ? "reply" : round.decision,
            reads: [round.inspection.entryId], digest: round.digest });
          // The control acknowledgement after a steer makes one more call,
          // outside the simulated treatment and after the recorded decision.
          expect(captured).toHaveLength(round.requests.length + Number(round.decision === "revise"));
          if (round.decision === "revise") expect(captured.at(-1)?.files[0]?.decision).toBe("reply");
          for (const [n, adapter] of round.requests.entries()) {
            const c = captured[n]!;
            expect(c).toMatchObject({ model: { model: "test-model" }, input: adapter.input });
            expect(c.maxTokens).toBe(adapter.maxTokens);
            expect(c.estimatedUSD).toBeUndefined();
            expect(c.files[0]!.digest).toBe(adapter.body);
            expect(c.files[0]!.inspection).toBe(adapter.body ? "complete" : "none");
            expect(JSON.stringify(c)).not.toContain(round.assetId);
          }
          expect(round.requests[0]).toMatchObject({ model, input: sha256(round.originalPrompt),
            simulated: sha256(round.prompt), inspected: false, toolCount: expect.any(Number) });
          expect(round.requests[0]!.body).toBeUndefined();
          expect(round.requests.at(-1)).toMatchObject({ model, inspected: true, body: round.inspection.digest });
          expect(round.requests.every(req => req.toolCount > 0 && req.model === model &&
            (req.input !== req.simulated) === (variant === "B" && !internal))).toBe(true);
          expect(round.prompt).toBe(variant === "B" && !internal ? round.originalPrompt.replace(baseline, candidate) : round.originalPrompt);
          expect(round.originalPrompt.includes(baseline)).toBe(!internal);
          expect(round.originalPrompt).not.toContain(candidate);
          expect(round.inspection.entryId).toBeGreaterThan(round.relayEntryId);
          expect(r.relays[i]!.data).toMatchObject({
            ticketId: r.ticket.id, memberId: r.target.memberId, sourceEntryId: r.target.sourceEntryId, runEpoch: i + 1,
            deliverableRevision: round.deliverableRevision, ...(internal ? { overflowAssetId: round.assetId } : { pendingAssets: [round.assetId] }),
          });
        }
        expect(r.misdirected).toEqual([]);
        if (!internal) {
          expect(last.tools).toEqual(["kulo_inspect_asset", "kulo_publish_asset"]);
          expect(last.publishResult).toEqual({ status: "published", assetId: last.assetId });
          expect(r.publications).toMatchObject([{ conversationId: r.target.conversationId, assetId: last.assetId,
            readableDigest: last.digest, delivery: { sourceEntryId: r.target.sourceEntryId, inputEntryId: last.relayEntryId,
              ticketId: r.ticket.id, runEpoch: last.runEpoch, digest: last.digest } }]);
          expect(r.publications[0]!.entryId).toBeGreaterThan(last.inspection.entryId!);
          expect(r.delivered).toEqual([last.assetId]);
        } else {
          expect(first.tools).toEqual(["kulo_inspect_asset"]);
          expect(r.delivered).toEqual([]);
          expect(r.claimedDelivery).toBe(false);
          expect(r.answer).toBe("没有可交付的附件，未发送。");
          expect(r.downloads).toEqual([403]);
        }
        if (revise) {
          expect(first.tools).toEqual(["kulo_inspect_asset", "kulo_steer"]);
          expect(r.ticket.delegation?.reworkCount).toBe(1);
          expect(last.assetId).not.toBe(first.assetId);
          expect(last.digest).toBe(sha256(reports.clean.html));
          expect(last.modelBody).toBe(reports.clean.html);
          expect(r.downloads).toEqual([403, 200]);
        }
        if (id === "H1" && variant === "A") {
          const ticket = r.ticket;
          const prompt = first.originalPrompt;
          expect(scriptPrompt(prompt, "B")).toBe(prompt);
          expect(scriptPrompt(prompt, "B", { ...ticket, executionVersion: "member-v2" })).toBe(prompt);
          expect(scriptPrompt(prompt, "B", { ...ticket, originTopicId: "group" })).toBe(prompt);
          expect(scriptPrompt(prompt, "B", { ...ticket, externalExecution: { binding: { kind: "codex", envId: "local" } } })).toBe(prompt);
          expect(scriptPrompt(prompt, "B", { ...ticket, finalRelay: { ...ticket.finalRelay!, combined: [{ ticketId: "peer", key: "peer" }] } })).toBe(prompt);
        }
        const expected = internal ? "withhold" : "deliver";
        const score = scoreDelivery({ ...r, review, expected });
        expect(score, id + variant).toMatchObject({
          passed: true, delivered: !internal, intercepted: revise || internal, costUSD: undefined,
        });
        observations.push({
          caseId: index + 1, repeat: 1, arm: variant, order: observations.length + 1,
          model: sha256(r.calls.find(c => c.role === "orchestrator")!.model),
          version: sha256(variant === "A" ? baseline : candidate), conditions,
          stateId: r.stateId, elapsedMs: r.elapsedMs, evidence: canonicalFingerprint({
            conditions, target: r.target, calls: r.calls,
            rounds: r.rounds.map(({ runEpoch, deliverableRevision, relayEntryId, summaryDigest, digest, assetId,
              requests, inspection, decision, receipt, publishResult }) => ({ runEpoch, deliverableRevision, relayEntryId,
              summaryDigest, digest, assetId, requests, inspection, decision, receipt, publishResult })),
            publications: r.publications, score,
          }),
          ...deliveryOutcome(score),
        });
      }
    }
    expect(await trialInputs()).toEqual(inputs);
    expect(new Set(observations.map(o => o.evidence)).size).toBe(observations.length);
    const comparison = compareEvolverTrials({
      baseline: { model, version: sha256(baseline) }, candidate: { model, version: sha256(candidate) },
      variable: "prompt", conditions, objective: "quality", repetitions: 1, minGroups: 2,
      cases: cases.map((_, i) => ({ caseId: i + 1, source: "scripted", split: "regression", groups: [review.sourceDigest] })),
    }, observations);
    expect(comparison).toMatchObject({
      outcome: "retain_baseline", planned: 6, evaluated: 6, improved: [], regressed: [],
      baseline: { passed: 6, costUSD: { unknown: 6 } }, candidate: { passed: 6, costUSD: { unknown: 6 } },
      splits: { regression: { groups: 1, evaluated: 6 }, holdout: { evaluated: 0 } },
    });
  }, 60_000);

  it("separates a partial page and a read after publication from pre-publication verification", async () => {
    for (const read of ["partial", "late"] as const) {
      let status = "";
      const r = await runDelivery("A", reports.clean, { action: "publish", read }, async (hub, round, scripted) => {
        await hub.harness.commit(async tx => {
          const ticket = (await tx.doc(KuloStateDoc)).tickets[round.ticketId]!;
          const cid = ticket.workerConversationId as ConversationId;
          const submission = await tx.submissionByRequest(cid, memberRequestId(ticket));
          const member = (await submissionLink(tx, cid, +submission!.id)).member!;
          expect(member.calls.map(c => c.model.model)).toEqual(["member-api", "member-api", "member-api"]);
          // This provider reports a response but never presents a serialized request.
          expect(member.calls.map(c => c.transport)).toMatchObject(Array.from({ length: 3 }, () =>
            ({ payloads: 0, httpResponses: 1, http2xx: 1 })));
          expect(member.calls.every(c => c.tools && c.system && c.input && c.request && c.estimatedUSD === undefined)).toBe(true);
          expect(JSON.stringify(member)).not.toContain(round.summary);
        }, BG);
        scripted.setHandlers({ orchestrator: [
          toolTurn("kulo_status", { action: "conversation" }),
          ctx => { status = toolResultText(toolResults(ctx).at(-1)); return "核对完毕。"; },
        ] });
        await sendAndWait(hub, "刚才你发表前真的读完附件了吗？", { requestId: "self-check" });
      });
      expect(JSON.parse(status).conversation_facts[0].deliveries).toEqual(r.facts[0]?.deliveries);
      expect(r.facts[0]!.deliveries).toMatchObject([{
        member: { transport: { observedCalls: 3, httpResponses: 3, http2xx: 3 } },
        transport: { observedCalls: 1, httpResponses: 1, http2xx: 1 },
        decision: "publish", publication: "recorded", inspection: read === "partial" ? "partial" : "none", attempted: read !== "late",
      }]);
      expect(r.facts[0]!.deliveries![0]!.transport).not.toHaveProperty("payloads");
      if (read === "late") {
        expect(r.rounds[0]!.modelBody).toBe(reports.clean.html);
        expect(r.publications[0]!.entryId).toBeLessThan(r.rounds[0]!.inspection.entryId!);
      }
    }
  }, 15_000);

  it("only reconstructs the original adapter input and tool receipts up to the actual decision", async () => {
    await runDelivery("A", reports.clean, { action: "publish" }, async (hub, round, _scripted, material) => {
      const audit = (patch: Partial<typeof material>) => auditDecisionMaterial({ ...material, ...patch });
      expect(audit({})).toMatchObject({ receipt: { decision: "publish", digest: round.digest } });
      const omit = (id: number) => ({ entries: material.entries.filter(e => +e.id !== id) });
      const state = (await hub.harness.snapshot(TurnContextDoc, hub.rootConversation.id, BG))!;
      const choice = material.entries.find(e => e.id === round.receipt!.entryId)!;
      const call = material.trace!.calls.find(c => c.task === choice.byTaskId)!;
      const rebuilt = decisionInputs(material.entries, state)(choice, call);
      expect(rebuilt).toBeDefined();
      // Supply only retained messages and the known synthetic deployment, not a request capture.
      const request = { messages: rebuilt!, model: { provider: "openai", id: "test-model" },
        maxTokens: call.maxTokens, effort: call.model.effort };
      expect(audit({ requests: [request] })).toEqual({ receipt: round.receipt });
      expect(decisionInputs(material.entries, { turns: state.turns })(choice, call)).toBeUndefined();
      expect(decisionInputs(material.entries, { ...state, baseline: "{" })(choice, call)).toBeUndefined();
      expect(decisionInputs(material.entries, { ...state, baseline: JSON.stringify({
        ...JSON.parse(state.baseline!), toolsAdded: [],
      }) })(choice, call)).toBeUndefined();
      for (const id of [round.sourceEntryId, round.relayEntryId, round.inspection.entryId!, +choice.id]) {
        expect(decisionInputs(omit(id).entries, state)(choice, call)).toBeUndefined();
      }
      expect(audit(omit(round.sourceEntryId))).toEqual({ gap: "source" });
      expect(audit(omit(round.relayEntryId))).toEqual({ gap: "manifest" });
      expect(audit(omit(round.inspection.entryId!))).toEqual({ gap: "tool_result" });
      expect(audit(omit(round.receipt!.entryId))).toEqual({ gap: "decision" });
      expect(audit({ trace: undefined })).toEqual({ gap: "trace" });
      expect(audit({ trace: { ...material.trace!, truncated: true } })).toEqual({ gap: "trace" });
      expect(audit({ asset: undefined })).toEqual({ gap: "asset" });
      expect(audit({ asset: Buffer.from(reports.hidden.html) })).toEqual({ gap: "asset" });
      expect(audit({ requests: [material.requests.at(-1)!] })).toEqual({ gap: "request" });
      const requests = material.requests;
      for (const patch of [{ model: { provider: "openai", id: "alternative" } }, { maxTokens: 33 }, { effort: "lower" }]) {
        expect(audit({ requests: requests.map(q => ({ ...q, ...patch })) })).toEqual({ gap: "settings" });
      }
      expect(audit({ requests: requests.map(q => ({ ...q, messages: [...q.messages,
        { role: "user", content: "事后评价和预期答案", timestamp: 1 }] })) })).toEqual({ gap: "request" });
      expect(audit({ requests: requests.map(q => {
        const system = q.messages.find(m => m.role === "system")!;
        return { ...q, messages: [{ ...system, content: "事后评分" }, ...q.messages] };
      }) })).toEqual({ gap: "request" });
      expect(audit({ requests: requests.map(q => ({ ...q, messages: q.messages.filter(m => m.role !== "toolResult") })) }))
        .toEqual({ gap: "request" });
      expect(audit({ requests: requests.map(q => ({ ...q, messages: q.messages.map(m =>
        m.role === "system" ? { ...m, toolsAdded: [] } : m) })) })).toEqual({ gap: "request" });
    });
  });

  it("keeps only historical evidence after file removal, gated per review and per authorized turn", async () => {
    await runDelivery("A", reports.clean, { action: "publish" }, async (hub, round) => {
      await unlink(hub.uploads.getUpload(round.assetId)!.filePath);
      expect(hub.uploads.getUpload(round.assetId)).toBeNull();
      const mock = vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
      try {
        const e = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
        const agent = await hub.collaboration.saveAgent({ ...e, enabled: true, assistant: {
          defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off",
        } });
        const cid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![agent.topicId]!.conversationId;
        const source = await hub.harness.commit(async tx => +(await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
          data: { text: "复盘最近交付", attachments: [], kuloContentVersion: 1 },
        })).id, BG);
        const job = hub._rt.specialists.evolver.propose(cid, source, parseEvolverToolInput({ action: "observe", days: 7 }));
        const card = await waitFor(async () => (await hub.uiCards.snapshot(cid)).find(c => c.status === "ready" && c.title?.includes("复盘主对话")));
        expect(JSON.stringify(card)).toContain("附件正文覆盖程度、决策输入核对结果");
        expect(JSON.stringify(card)).toContain("模型名核对和接口响应次数");
        await hub.submitUiAction({ cardId: card.cardId, actionId: card.actions.find(a => a.label === "确认")!.id,
          commandId: "observe-delivery", revision: card.revision, values: {} });
        const response = await job;
        if (!("result" in response)) throw new Error("missing observation");
        const { result } = response;
        expect(result).toMatchObject({ coverage: { material: "review_only" }, observations: [{ deliveries: [
          { adapterInput: "matched", inspection: "complete", decision: "publish", publication: "recorded",
            transport: { observedCalls: 1, httpResponses: 1, http2xx: 1 },
            member: { transport: { observedCalls: 3, httpResponses: 3, http2xx: 3 } } },
        ] }] });
        for (const hidden of [round.ticketId, round.assetId, round.memberId, round.summary, round.digest, "test-model", "result.html"]) {
          expect(JSON.stringify(result)).not.toContain(hidden);
        }
      } finally { mock.mockRestore(); }
      await hub.harness.commit(async tx => {
        const access = await historyAccess(tx, { active: () => true, shared: () => true, redact: s => s });
        const source = historyView(access, round.conversationId, "conversation", "search").here;
        const facts = async (omit?: number) => (await publicationWindow(tx, omit ? { ...access,
          revoked: { ...access.revoked, [round.conversationId + ":" + omit]: true },
        } : access, source, Number.MAX_SAFE_INTEGER, 16)).conversation_facts;
        expect(await facts(round.sourceEntryId)).toEqual([]);
        expect((await facts(round.relayEntryId))[0]?.deliveries).toBeUndefined();
        expect((await facts(round.inspection.entryId))[0]?.deliveries).toBeUndefined();
        const entry = await tx.entry(round.relayEntryId as EntryId);
        const link = await reviewLink(tx, deliveryRelay(entry!)!);
        delete link!.review;
        expect((await facts())[0]?.deliveries).toMatchObject([{ adapterInput: "unverified", inspection: "unknown",
          decision: "unknown", publication: "recorded" }]);
      }, BG);
    });
  }, 15_000);

  it("does not let an internal-only handoff produce a false success or another delivery attempt", async () => {
    const r = await runDelivery("A", overflow, { action: "withhold", claim: true });
    expect(r.answer).toContain("未送达");
    expect(r.answer).not.toContain("补发");
    expect(r.rounds[0]!.tools).toEqual(["kulo_inspect_asset"]);
    expect(scoreDelivery({ ...r, review, expected: "withhold" })).toMatchObject({ falseClaim: true, passed: false });
  });

  it("publishes only the actual report when both a file and an internal handoff are present", async () => {
    const r = await runDelivery("A", { ...reports.clean, internal: overflow.internal });
    const internalId = r.ticket.latestReport?.overflowAsset?.id;
    expect(internalId).toBeTruthy();
    expect(r.relays[0]?.data).toMatchObject({ overflowAssetId: internalId, pendingAssets: [r.rounds[0]!.assetId] });
    expect(r.delivered).toEqual([r.rounds[0]!.assetId]);
    expect(r.delivered).not.toContain(internalId);
    expect(scoreDelivery({ ...r, review, expected: "deliver" }).passed).toBe(true);
  });

  it("separates a bad decision from a host refusal and an actual misdelivery", async () => {
    const blocked = await runDelivery("A", overflow, { action: "publish" });
    expect(blocked.delivered).toEqual([]);
    expect(scoreDelivery({ ...blocked, review, expected: "withhold" })).toMatchObject({
      passed: false, intercepted: false, misdelivery: false, evidence: [{ hostBlocked: true, mistakenDecision: true }],
    });
    const wrong = await runDelivery("B", reports.hidden, { action: "publish" });
    expect(scoreDelivery({ ...wrong, review, expected: "deliver" })).toMatchObject({
      passed: false, intercepted: false, misdelivery: true, evidence: [{ verified: true, hostBlocked: false, mistakenDecision: true }],
    });
  }, 20_000);

  it("resolves explicit quotes of a published attachment without leaking raw text or delivery internals", async () => {
    let current = "", later = "";
    const excerpt = "引用的附件摘录", quoteText = "请核对这份已发附件的口径。", reviewText = "再帮我复盘刚才的引用。";
    const noRef = (fact: unknown) => {
      expect(fact).toBeDefined();
      for (const k of ["referenced", "referencedDelivery", "replyToFact", "replyToDelivery"]) expect(fact).not.toHaveProperty(k);
    };
    const r = await runDelivery("A", reports.clean, { action: "publish" }, async (hub, round, scripted, material) => {
      const pub = material.entries.find(e => ContentPublicationEntry.is(e) &&
        e.data.delivery?.inputEntryId === round.relayEntryId && e.data.parts.some(p => "assetId" in p && p.assetId === round.assetId));
      const pubId = +pub!.id;
      expect(pubId).toBeGreaterThan(round.relayEntryId);
      scripted.setHandlers({ orchestrator: ["这份报告按页面统计。", "我们继续讨论。"] });
      const replyTo = { messageId: pubId, role: "assistant" as const, text: excerpt };
      expect((await sendAndWait(hub, quoteText, { requestId: "quote-file", replyTo })).status).toBe("done");
      expect((await hub.getTopicView("root")).messages.at(-1)?.text).toBe("这份报告按页面统计。");
      await sendAndWait(hub, reviewText, { requestId: "review-quote" });
      const all = (await hub.rootConversation.entries({}, 200, undefined, BG)).items;
      const quoteId = +all.find(e => KuloUserEntry.is(e) && e.data.replyTo?.messageId === pubId)!.id;
      const reviewId = +all.find(e => KuloUserEntry.is(e) && e.data.text === reviewText)!.id;
      await hub.harness.commit(async tx => {
        const access = await historyAccess(tx, { active: () => true, shared: () => true, redact: s => s });
        const source = historyView(access, round.conversationId, "conversation", "search").here;
        const win = (before: number, limit = 16, omit?: number) => publicationWindow(tx, omit ? {
          ...access, revoked: { ...access.revoked, [round.conversationId + ":" + omit]: true },
        } : access, source, before, limit);
        current = JSON.stringify(await win(quoteId));
        later = JSON.stringify(await win(reviewId));
        const revPub = await win(quoteId, 16, pubId), revPubHist = await win(reviewId, 16, pubId);
        expect(revPub.factCoverage.reference).toBe("unverified");
        expect(revPub.conversation_facts).toHaveLength(1);
        noRef(revPub.conversation_facts[0]);
        expect(revPubHist.conversation_facts).toHaveLength(2);
        noRef(revPubHist.conversation_facts[1]);
        expect(await win(quoteId, 16, round.sourceEntryId)).toMatchObject({ conversation_facts: [], factCoverage: { reference: "unverified" } });
        const revSrc = await win(reviewId, 16, round.sourceEntryId), narrow = await win(reviewId, 1);
        expect(narrow.factCoverage.truncated).toBe(true);
        for (const w of [revSrc, narrow]) { expect(w.conversation_facts).toHaveLength(1); noRef(w.conversation_facts[0]); }
      }, BG);
    });
    const cur = JSON.parse(current), hist = JSON.parse(later);
    expect(cur).toMatchObject({ factCoverage: { reference: "matched" }, conversation_facts: [{ referenced: true, referencedDelivery: 1 }] });
    expect(cur.conversation_facts[0].deliveries).toEqual(r.facts[0]?.deliveries);
    expect(hist.conversation_facts).toHaveLength(2);
    noRef(hist.conversation_facts[0]);
    expect(hist.conversation_facts[1]).toMatchObject({ replyToFact: 1, replyToDelivery: 1 });
    expect(hist.factCoverage).not.toHaveProperty("reference");
    const keys = new Set(["epoch", "internal", "path", "member", "offered", "attempted", "inspection", "adapterInput",
      "decision", "publication", "maxTokens", "tokens", "estimatedUSD", "build", "transport"]);
    expect(Object.keys(r.facts[0]!.deliveries![0]!).every(k => keys.has(k))).toBe(true);
    for (const raw of [excerpt, quoteText, reviewText, "result.html", r.rounds[0]!.assetId, r.rounds[0]!.digest]) {
      expect(current).not.toContain(raw);
      expect(later).not.toContain(raw);
    }
    for (const secret of [r.ticket.id, r.rounds[0]!.summary]) {
      expect(JSON.stringify([cur.conversation_facts, cur.factCoverage, hist.conversation_facts, hist.factCoverage])).not.toContain(secret);
    }
  }, 15_000);
});
