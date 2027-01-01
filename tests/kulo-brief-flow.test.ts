import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { sha256 } from "../packages/hub/src/capability-helpers.js";
import { scoreDelivery, type DeliveryRound } from "../packages/hub/src/evolver-delivery-scoring.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import {
  allToolResults, allUserText, collectContextTools, createHubFixture, lastUserText, reportTurn, sendAndWait,
  textTurn, toolResultText, toolTurn, waitForTopicSettled,
} from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";

const config = { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 2 } };

it("anchors reverse completions to the right request and carries a task-detail correction back to the original turn", async () => {
  const gate = createGate(), returns: string[] = [];
  const first = "核对南站发车安排", second = "核对北站发车安排";
  const correction = "仅统计周六，排除加班车";
  const launch = () => toolTurn("kulo_dispatch", { title: "核对发车安排", inline_wait_ms: 0 });
  let firstStarted = false, applied = false;
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv: true, config,
    orchestrator: [
      launch(), "正在核对南站。", launch(), "正在核对北站。",
      ctx => { returns.push(lastUserText(ctx)); return "北站有四班。"; },
      "好，接下来聊电影。",
      ctx => { returns.push(lastUserText(ctx)); return "南站按更新要求有两班。"; },
    ],
    worker: async ctx => {
      const input = allUserText(ctx);
      if (input.includes(correction)) {
        applied = true;
        return reportTurn("按更新要求核实，共两班。");
      }
      if (input.includes(second)) return reportTurn("已核实，共四班。");
      firstStarted = true;
      await gate.promise;
      return reportTurn("变更前的过期班次");
    },
  });
  const tickets = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  try {
    await sendAndWait(hub, first);
    await waitFor(() => firstStarted);
    const [south] = await tickets();
    await sendAndWait(hub, second);
    await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "北站有四班。"));
    await sendAndWait(hub, "换个话题，聊电影吧。");
    const change = { ticketId: south!.id, commandId: "amend-south", text: correction };
    await hub.steerTicket(change);
    await hub.steerTicket(change);
    expect((await tickets())[0]?.executionRoute?.revision).toBe(2);
    gate.resolve();
    const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "南站按更新要求有两班。"));
    expect(applied).toBe(true);
    const jobs = await tickets();
    expect(jobs).toHaveLength(2);
    for (const [i, t] of jobs.entries()) {
      expect.soft(t).toMatchObject({
        originConversationId: +hub.rootConversation.id, executionRoute: { kind: "own", revision: i === 0 ? 2 : 1 },
        finalRelay: { state: "submitted", runEpoch: t.runEpoch },
      });
      expect(t.finalRelay?.combined).toBeUndefined();
    }
    expect(returns).toHaveLength(2);
    expect(returns[0]).toContain(second);
    expect(returns[0]).not.toContain(first);
    expect(returns[1]).toContain(first);
    expect(returns[1]).toContain("共两班");
    expect(returns[1]).not.toContain(second);
    expect(returns[1]).not.toContain("Wait condition satisfied");
    expect(JSON.stringify(scripted!.calls.filter(c => c.role === "orchestrator"))).not.toContain("过期班次");
    expect(view.messages.filter(m => m.role === "assistant").map(m => m.text)).toEqual([
      "正在核对南站。", "正在核对北站。", "北站有四班。", "好，接下来聊电影。", "南站按更新要求有两班。",
    ]);
    expect(returns[1]).toContain(correction);
  } finally { gate.resolve(); }
});

it("resumes a timed-out inline task after a foreground pause and Hub restart, with one bound file receipt", async () => {
  const worker = createGate(), foreground = createGate();
  const path = "table.csv", content = "row,total\nA,24\n", answer = "已发送清单。";
  const request = "请将 table.csv 作为附件发给我。";
  let waiting = false, running = false;
  const initial = await createHubFixture({
    config, enableLocalEnv: true,
    orchestrator: [
      toolTurn("kulo_dispatch", { inline_wait_ms: 25 }),
      async (_, call) => {
        waiting = true;
        const signal = call.options?.signal;
        signal?.addEventListener("abort", () => foreground.resolve(), { once: true });
        if (!signal?.aborted) await foreground.promise;
        return textTurn("", { stopReason: "aborted" });
      },
    ],
    worker: [
      async () => { running = true; await worker.promise; return toolTurn("write", { path, content }); },
      reportTurn("清单已核对", { files: [{ path }] }),
    ],
  });
  const { hub, stateDir, identityDir, localEnvRoot } = initial;
  const cid = +hub.rootConversation.id;
  try {
    await hub.sendUserMessage(request, { requestId: "table" });
    await waitFor(() => waiting && running, 5_000);
    await hub.abortForegroundTurn("root");
    worker.resolve();
    const ticket = await waitFor(async () => {
      const state = (await hub.harness.snapshot(KuloStateDoc, BG))!;
      const [t] = Object.values(state.tickets);
      return t && state.pausedChats?.[cid]?.some(d => d.requestId === `kulo:relay:${t.id}:${t.runEpoch}`) && t;
    }, 5_000);
    expect(ticket.finalRelay?.state).toBe("pending");
    expect(ticket.deliveryClaim).toBe("escalated");
    expect((await hub.rootConversation.entries({}, 100, undefined, BG)).items.some(e => WorkerRelayEntry.is(e))).toBe(false);
    await initial.close();
    const inputs: string[] = [];
    let calls = 0, offered = false, publishResult: DeliveryRound["publishResult"];
    const next = await createHubFixture({
      config: { ...config, stateDir, identityDir, localEnvRoot }, http: true, enableLocalEnv: true,
      orchestrator: ctx => {
        const prompt = lastUserText(ctx);
        inputs.push(prompt);
        const line = prompt.split("\n").find(l => l.startsWith('[{"asset_id"'));
        if (!line) return "继续跟进。";
        if (++calls === 1) {
          offered = collectContextTools(ctx).has("kulo_inspect_asset");
          return toolTurn("kulo_publish_asset", { asset_id: JSON.parse(line)[0].asset_id });
        }
        const receipt = JSON.parse(toolResultText(allToolResults(ctx, "kulo_publish_asset").at(-1)));
        publishResult = { status: receipt.status, assetId: receipt.id };
        return answer;
      },
    });
    expect(+next.hub.rootConversation.id).toBe(cid);
    const resume = () => next.hub.retryTurn("root", "same-resume");
    expect(await resume()).toEqual({ retried: true });
    const final = await waitForTopicSettled(next.hub, "root", v => v.messages.some(m => m.text === answer), 5_000);
    const before = inputs.length;
    expect(await resume()).toEqual({ retried: true });
    expect(inputs).toHaveLength(before);
    expect(final.messages.filter(m => m.text === answer)).toHaveLength(1);
    const state = (await next.hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(state.pausedChats?.[cid]).toBeUndefined();
    expect(Object.values(state.tickets)).toMatchObject([{ id: ticket.id, finalRelay: { key: ticket.finalRelay!.key, state: "submitted" } }]);
    const { items } = await next.hub.rootConversation.entries({}, 100, undefined, BG);
    const relays = items.filter(e => WorkerRelayEntry.is(e));
    expect(relays).toHaveLength(1);
    const id = ticket.latestReport!.attachments![0]!.id;
    const published = items.filter(e => ContentPublicationEntry.is(e));
    expect(published).toMatchObject([{ data: { parts: [{ assetId: id }],
      delivery: { ticketId: ticket.id, runEpoch: ticket.runEpoch, inputEntryId: +relays[0]!.id } } }]);
    const body = (await next.api!.get("/api/uploads/" + id)).text;
    expect(body).toBe(content);

    // The strict single-file trial still requires the reviewer to have read the body.
    const relay = relays[0]!, sent = published[0]!;
    const target = { conversationId: cid, sourceEntryId: relay.data.sourceEntryId!, sourceDigest: sha256(request),
      ticketId: relay.data.ticketId, memberId: relay.data.memberId! };
    const digest = sha256(content), summaryDigest = sha256(relay.data.summary);
    expect(scoreDelivery({
      target, expected: "deliver", initialEpoch: ticket.runEpoch, maxRevisions: 0, claimedDelivery: true,
      rounds: [{ ...target, runEpoch: ticket.runEpoch, relayEntryId: +relay.id, deliverableRevision: relay.data.deliverableRevision!,
        assetId: id, digest, summaryDigest, internal: false, inspection: { offered, attempted: false }, decision: "publish", publishResult }],
      publications: [{ conversationId: cid, entryId: +sent.id, assetId: id, delivery: sent.data.delivery, readableDigest: sha256(body) }],
      review: { sourceDigest: target.sourceDigest, judgments: new Map([[digest, { summaryDigest, verdict: "correct" }]]) },
    })).toMatchObject({ passed: false, unverified: true, falseClaim: false,
      evidence: [{ bound: true, inspection: "unused", readable: true, confirmed: true, verified: false }] });
  } finally { worker.resolve(); foreground.resolve(); }
}, 15_000);
