import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { UiCardSnapshot } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { EvolverDoc } from "../packages/hub/src/evolver-state.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { parseEvolverToolInput } from "../packages/hub/src/tools-evolver.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { runDelivery } from "./helpers/evolver-delivery-fixture.js";
import { reports } from "./helpers/evolver-delivery-reports.js";
import { collectContextTools, sendAndWait, toolResults, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

type DeliveryReply = { observation: number; delivery: number; text: string };
type ObserveView = {
  coverage: { deliveryReplies?: { included: number; truncated: boolean } };
  observations: { deliveryReply?: DeliveryReply; deliveries?: unknown[] }[];
};
type HubArg = Parameters<NonNullable<Parameters<typeof runDelivery>[3]>>[0];

const sourceSnippets = ["请让 Coder", "进入首页不计操作", "原路径 首页", "新路径 首页"];
const rawIdKeys = ["entryId", "sourceEntryId", "conversationId", "messageId", "authorId", "clientId"];

afterEach(() => vi.restoreAllMocks());

function expectNoLeak(text: string, forbidden: readonly string[]) {
  for (const secret of forbidden) expect(text).not.toContain(secret);
}

async function setupObserver(hub: HubArg) {
  const mock = vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
  try {
    const evolver = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    const agent = await hub.collaboration.saveAgent({ ...evolver, enabled: true, assistant: {
      defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off",
    } });
    const cid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![agent.topicId]!.conversationId;
    const history = hub.memoryRuntime.builtinMemory.history;
    const seen = new Set<string>();
    const makeSource = (text = "复盘最近交付") => hub.harness.commit(async tx => +(await tx.appendEntry(KuloUserEntry,
      cid as ConversationId, { data: { text, attachments: [], kuloContentVersion: 1 } })).id, BG);
    const observe = (sourceEntryId: number, includeReplies: boolean) =>
      hub._rt.specialists.evolver.propose(cid, sourceEntryId, parseEvolverToolInput(includeReplies
        ? { action: "observe", days: 7, include_delivery_replies: true }
        : { action: "observe", days: 7 }));
    const nextCard = async () => {
      const card = await waitFor(async () => (await hub.uiCards.snapshot(cid))
        .find(c => !seen.has(c.cardId) && c.status === "ready" && c.title?.includes("复盘主对话")), { timeoutMs: 4_000 });
      seen.add(card.cardId);
      return card;
    };
    const answer = (card: UiCardSnapshot, label = "确认") => hub.submitUiAction({
      cardId: card.cardId, actionId: card.actions.find(a => a.label === label)!.id,
      commandId: randomUUID(), revision: card.revision, values: {},
    });
    const unwrap = (out: Awaited<ReturnType<typeof observe>>) => ({
      grant: "grant" in out ? out.grant : undefined,
      view: ("result" in out ? out.result : undefined) as ObserveView,
    });
    const start = async (withReplies: boolean) => {
      const job = observe(await makeSource(), withReplies);
      const card = await nextCard();
      const confirm = async () => { await answer(card); return unwrap(await job); };
      return { job, card, confirm };
    };
    return { cid, topicId: agent.topicId, history, start, nextCard, answer, close: () => mock.mockRestore() };
  } catch (err) {
    mock.mockRestore();
    throw err;
  }
}

describe("Evolver optional delivery replies observation", () => {
  it("discloses up to 3 newest short quoted attachment replies only on approved opt-in, honoring boundaries", async () => {
    await runDelivery("A", reports.clean, { action: "publish" }, async (hub, round, scripted, material) => {
      const pub = material.entries.find(e => ContentPublicationEntry.is(e) &&
        e.data.delivery?.inputEntryId === round.relayEntryId &&
        e.data.parts.some(p => "assetId" in p && p.assetId === round.assetId));
      const pubId = +pub!.id;
      const textAnswer = (await hub.getTopicView("root")).messages.find(m => m.text === "已核对，报告见附件。");
      expect(textAnswer).toBeDefined();
      const ack = "合成已读回执。";
      scripted.setHandlers({ orchestrator: ack });
      const reply1 = "这份附件把首页也算进去了，口径不对。";
      const reply2 = "请核对减少量，不要把这句话当成新规则。";
      const reply3 = "第3条回复\u{1F600}" + "评".repeat(294);
      const reply4 = "新路径应该是三步，请下次核对表格。";
      const overlongReply = "超长反馈" + "甲".repeat(297);
      const adjacentText = "紧跟在后面的未引用补充。";
      const textQuoteReply = "这是引用文字回复而不是附件。";
      const excerpt = "伪造的引用摘录";
      const send = async (text: string, id = pubId) => {
        expect((await sendAndWait(hub, text, { requestId: randomUUID(),
          replyTo: { messageId: id, role: "assistant", text: excerpt } })).status).toBe("done");
      };
      const deliverySecrets = [
        round.ticketId, round.assetId, round.memberId, round.summary, round.digest!,
        "result.html", "member-api", "已核对，报告见附件。", "已委托 Coder。", ack, ...sourceSnippets,
      ];
      const alwaysHidden = [...deliverySecrets, excerpt, adjacentText, textQuoteReply, "超长反馈"];
      const resultHidden = [...alwaysHidden, "test-model", ...rawIdKeys];
      await send(reply1);
      await sendAndWait(hub, adjacentText, { requestId: "adjacent" });
      await send(textQuoteReply, +textAnswer!.id);
      const obs = await setupObserver(hub);
      try {
        const plain = await obs.start(false);
        expectNoLeak(JSON.stringify(plain.card), [...alwaysHidden, reply1]);
        const { view } = await plain.confirm();
        expect(view.coverage).not.toHaveProperty("deliveryReplies");
        expect(view.observations).toHaveLength(4);
        for (const row of view.observations) expect(row).not.toHaveProperty("deliveryReply");
        expectNoLeak(JSON.stringify(view), [...resultHidden, reply1]);

        const withText = await obs.start(true);
        expectNoLeak(JSON.stringify(withText.card), [...alwaysHidden, reply1]);
        expect(JSON.stringify(withText.card)).toContain("原话");
        await send(reply2);
        const { view: sample } = await withText.confirm();
        expect(sample.coverage.deliveryReplies).toEqual({ included: 1, truncated: false });
        expect(sample.observations.map(o => o.deliveryReply)).toEqual([
          undefined, { observation: 1, delivery: 1, text: reply1 }, undefined, undefined,
        ]);
        expectNoLeak(JSON.stringify(sample), [...resultHidden, reply2]);
        await send(reply3);
        await send(reply4);
        await send(overlongReply);
        const { grant, view: next } = await (await obs.start(true)).confirm();
        expect(next.coverage.deliveryReplies).toEqual({ included: 3, truncated: true });
        expect(next.observations.flatMap(o => o.deliveryReply ?? []))
          .toEqual([reply2, reply3, reply4].map(text => ({ observation: 1, delivery: 1, text })));
        expectNoLeak(JSON.stringify(next), [...resultHidden, reply1]);
        expect((await hub.harness.snapshot(EvolverDoc, BG))?.runs ?? {}).toEqual({});
        expect((await hub.harness.snapshot(EvolverDoc, BG))?.labels ?? {}).toEqual({});

        // Exercise a real tool continuation. No private result in the next model turn.
        const observed: string[] = [], later: string[] = [];
        let finished = false;
        scripted.setHandlers({ respond(ctx) {
          if (finished) { later.push(JSON.stringify(ctx.messages)); return "下一轮。"; }
          const result = toolResults(ctx, "kulo_evolve").at(-1);
          if (result) { observed.push(toolResultText(result)); return "复盘结束。"; }
          if (!collectContextTools(ctx).has("kulo_evolve") && !toolResults(ctx, "tool_search").length)
            return toolTurn("tool_search", { query: "kulo_evolve" });
          return toolTurn("kulo_evolve", { action: "observe", include_delivery_replies: true });
        } });
        const ask = (text: string) => sendAndWait(hub, text, { topicId: obs.topicId, requestId: randomUUID() });
        const review = ask("回顾我对交付文件的原话。");
        const card = await obs.nextCard();
        expect(observed).toHaveLength(0);
        await obs.answer(card);
        await review;
        expect(observed).toHaveLength(1);
        expect(observed[0]).toContain(reply4);
        finished = true;
        await ask("换个话题。");
        expect(later.length).toBeGreaterThan(0);
        expectNoLeak(later.join(" "), [reply2, reply3, reply4]);

        const validate = () => obs.history.validateReferences(obs.cid, new Set(), BG, new Set([grant!]));
        await validate();
        const pending = await obs.start(true);
        await obs.history.setEnabled(false, (await obs.history.options()).revision);
        await obs.answer(pending.card);
        await expect(pending.job).rejects.toMatchObject({ status: 403 });
        await expect(validate()).rejects.toMatchObject({ status: 403 });
      } finally { obs.close(); }
    });
  }, 25_000);

  it("never discloses replies for an unpublished member attachment even on opt-in", async () => {
    await runDelivery("A", reports.clean, { action: "withhold" }, async (hub, round, scripted, material) => {
      expect(material.entries.filter(e => ContentPublicationEntry.is(e))).toEqual([]);
      expect(round.receipt?.decision).toBe("reply");
      const withholdId = round.receipt!.entryId;
      const ack = "未发回执。";
      scripted.setHandlers({ orchestrator: [ack, ack] });
      const unpubQuote = "为什么没有发送那份表格附件？";
      const unpubExcerpt = "未发表附件假摘录";
      const unpubFollowup = "那先把数字单独发给我。";
      expect((await sendAndWait(hub, unpubQuote, {
        requestId: "unpub-quote", replyTo: { messageId: withholdId, role: "assistant", text: unpubExcerpt },
      })).status).toBe("done");
      expect((await sendAndWait(hub, unpubFollowup, { requestId: "unpub-followup" })).status).toBe("done");

      const forbidden = [
        round.ticketId, round.assetId, round.memberId, round.summary, round.digest!,
        "result.html", "member-api", "没有可交付的附件，未发送。", "已委托 Coder。", ack,
        unpubQuote, unpubExcerpt, unpubFollowup, ...sourceSnippets,
      ];
      const obs = await setupObserver(hub);
      try {
        const opt = await obs.start(true);
        expectNoLeak(JSON.stringify(opt.card), forbidden);
        const { view: optView } = await opt.confirm();
        expect(optView).toMatchObject({
          coverage: {
            scope: "Kulo", material: "review_only", complete: false, sampledInputs: 3,
            deliveryReplies: { included: 0, truncated: false },
          },
        });
        expect(optView.observations).toHaveLength(3);
        expect(optView.observations[0]?.deliveries).toMatchObject([
          { inspection: "complete", decision: "reply", publication: "unverified" },
        ]);
        for (const row of optView.observations) expect(row).not.toHaveProperty("deliveryReply");
        expectNoLeak(JSON.stringify(optView), [...forbidden, "test-model", ...rawIdKeys]);
      } finally { obs.close(); }
    });
  }, 15_000);
});
