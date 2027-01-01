import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { checkedNativeAnswer } from "../packages/hub/src/attachment-delivery.js";
import { historyAccess, historyView } from "../packages/hub/src/authorized-history-access.js";
import { publicationWindow } from "../packages/hub/src/authorized-history-facts.js";
import { AuthorizedHistoryIndex } from "../packages/hub/src/authorized-history-index.js";
import { buildContinuousFlushBatch } from "../packages/hub/src/memory-flush.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { cloneDurable } from "../packages/hub/src/ticket-card-view.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import {
  allToolResults, createHubFixture, lastUserText, reportTurn, sendAndWait, textTurn, toolResultText, toolTurn, waitForTopicSettled, type HubFixture,
} from "./helpers/hub-harness.js";

const config = { roles: {}, externalClients: {} };
const first = "first.csv", second = "second.csv";
const body = ["id,total\nA,82\n", "id,total\nB,37\n"];
const request = "请把 first.csv 和 second.csv 两份清单都作为附件发给我。";
const claim = "两份附件都已发送，请查收。";
const files = [{ path: first }, { path: second }];
const worker = [
  toolTurn("write", { path: first, content: body[0] }), toolTurn("write", { path: second, content: body[1] }),
  reportTurn("两份清单已核对。", { files }),
];
const launch = () => toolTurn("kulo_dispatch", { inline_wait_ms: 0 });
const publish = (asset_id: string) => toolTurn("kulo_publish_asset", { asset_id });
const manifest = (input: string): Array<{ asset_id: string; name: string }> =>
  JSON.parse(input.split("\n").find(line => line.startsWith('[{"asset_id"')) ?? "[]");
const entries = async (hub: HubFixture["hub"]) =>
  [...(await hub.rootConversation.entries({}, 200, undefined, BG)).items].sort((a, b) => +a.id - +b.id);

it("can recover the verbatim answer from the correct same-named original and publish each file once", async () => {
  const name = "表.csv", answer = "名称,备注\n绿茶,\"第一行\n第二行\"";
  let items: ReturnType<typeof manifest> = [], prompt = "", read = "";
  const { hub } = await createHubFixture({
    config, enableLocalEnv: true,
    worker: [
      toolTurn("write", { path: first, content: body[0] }), toolTurn("write", { path: second, content: answer }),
      reportTurn("两份原件已提交。", { deliverable: answer, files: [{ path: first, name }, { path: second, name }] }),
    ],
    orchestrator: [
      launch(), "开始整理。",
      ctx => {
        prompt = lastUserText(ctx);
        items = manifest(prompt);
        return toolTurn("kulo_inspect_asset", { asset_id: items[1]?.asset_id });
      },
      ctx => {
        read = JSON.parse(toolResultText(allToolResults(ctx, "kulo_inspect_asset").at(-1))).text;
        return publish(items[1]!.asset_id);
      },
      () => publish(items[0]!.asset_id),
      () => read,
    ],
  });
  await sendAndWait(hub, "将两份同名清单作为附件发给我。请你再读一遍第二份，并在聊天里逐字附上它的全文。");
  const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === answer));
  expect(items.map(item => item.name)).toEqual([name, name]);
  expect(items[0]!.asset_id).not.toBe(items[1]!.asset_id);
  expect(prompt).not.toContain(answer);
  expect(prompt).toMatch(/#2 .*逐字相同|#2 .*exact copy/);
  expect(read).toBe(answer);
  expect(view.messages.flatMap(m => m.parts ?? []).filter(p => "assetId" in p))
    .toMatchObject([...items].reverse().map(({ asset_id }) => ({ assetId: asset_id })));
  expect(items.map(({ asset_id }) => hub.uploads.readUploadBytes(hub.uploads.getUpload(asset_id)!).toString()))
    .toEqual([body[0], answer]);
});

it.each([
  "文件列出三项，报告说四项。稍后核实差异，暂缓交付。",
  "The totals differ. I will wait for the reconciled figures.",
])("keeps a decision to withhold a completed task's files without pushing a resend (%s)", async reply => {
  let continuations = 0;
  const { hub } = await createHubFixture({
    config, enableLocalEnv: true, worker,
    orchestrator: [launch(), "正在核对。", reply, () => { continuations++; return reply; }],
  });
  await sendAndWait(hub, request);
  const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === reply || m.text.includes("未送达")));
  const log = await entries(hub);
  const relay = log.find(WorkerRelayEntry.is)!;
  const turn = { conversationId: +hub.rootConversation.id, inputEntryIds: [+relay.id] };
  const deps = { harness: hub.harness, uploads: hub.uploads };
  expect.soft(view.messages.at(-1)?.text).toBe(reply);
  expect.soft(continuations).toBe(0);
  expect.soft(await checkedNativeAnswer(deps, turn, reply)).toBe(reply);
  expect(await checkedNativeAnswer(deps, turn, claim)).toContain("未送达");
  expect(log.filter(e => ContentPublicationEntry.is(e))).toHaveLength(0);
});

it.each([
  { scenario: "corrects an unsupported complete claim", both: false, reply: claim },
  { scenario: "preserves the explanation of a partial result", both: false,
    reply: "first.csv 已发送。second.csv 尚未发送，第二行金额需再次核对。" },
  { scenario: "accepts a complete claim once both are readable", both: true, reply: claim },
])("$scenario and counts a repeated publication only once", async ({ both, reply }) => {
  let ids: string[] = [], attempted = false;
  const { hub, api } = await createHubFixture({
    config, http: true, enableLocalEnv: true, worker,
    orchestrator: [
      launch(), "正在核对。",
      ctx => {
        ids = manifest(lastUserText(ctx)).map(f => f.asset_id);
        return publish(ids[0]!);
      },
      () => publish(ids[0]!),
      ...(both ? [() => publish(ids[1]!)] : []),
      () => { attempted = true; return reply; },
    ],
  });
  await sendAndWait(hub, request);
  const view = await waitForTopicSettled(hub, "root", () => attempted);
  const all = await entries(hub);
  const relay = all.find(e => WorkerRelayEntry.is(e))!;
  const sent = all.filter(e => ContentPublicationEntry.is(e));
  const [ticket] = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  expect(ids).toHaveLength(2);
  expect(ids).toEqual(ticket!.latestReport!.attachments!.map(f => f.id));
  const published = ids.slice(0, both ? 2 : 1);
  expect(sent).toMatchObject(published.map(assetId => ({ data: { parts: [{ assetId }], delivery: {
    ticketId: ticket!.id, inputEntryId: relay.id, runEpoch: ticket!.runEpoch,
  } } })));
  for (const [i, id] of published.entries()) expect((await api!.get("/api/uploads/" + id)).text).toBe(body[i]);
  const turn = { conversationId: +hub.rootConversation.id, inputEntryIds: [+relay.id] };
  const native = await checkedNativeAnswer({ harness: hub.harness, uploads: hub.uploads }, turn, reply);
  const pi = view.messages.findLast(m => m.role === "assistant" && m.text)?.text;
  for (const answer of [pi, native]) {
    if (!both && reply === claim) {
      expect.soft(answer).toMatch(/1\s*份附件/);
      expect.soft(answer).not.toContain(claim);
    } else expect.soft(answer).toBe(reply);
  }
  const facts = await hub.harness.commit(async tx => {
    const access = await historyAccess(tx, { active: () => true, shared: () => true, redact: s => s });
    const source = historyView(access, turn.conversationId, "conversation", "search").here;
    return (await publicationWindow(tx, access, source, Number.MAX_SAFE_INTEGER, 16)).conversation_facts;
  }, BG);
  expect(facts).toMatchObject([{ deliveries: [
    { inspection: "none", decision: "publish", publication: "recorded" },
    { inspection: "none", publication: both ? "recorded" : "unverified" },
  ] }]);
});

it("reconciles durable receipts after the reply fails between two attachments", async () => {
  let ids: string[] = [];
  const { hub } = await createHubFixture({
    config, enableLocalEnv: true, worker,
    orchestrator: [
      launch(), "正在核对。",
      ctx => {
        ids = manifest(lastUserText(ctx)).map(f => f.asset_id);
        return publish(ids[0]!);
      },
      textTurn("", { stopReason: "error", errorMessage: "response interrupted" }),
      () => publish(ids[0]!), () => publish(ids[1]!), claim,
    ],
  });
  await sendAndWait(hub, request);
  await waitForTopicSettled(hub, "root", v => !!v.live.runFailure, 5_000);
  const sent = async () => (await entries(hub)).filter(e => ContentPublicationEntry.is(e));
  const before = await sent();
  expect(before).toHaveLength(1);
  expect(await hub.retryTurn("root", "recover-delivery")).toEqual({ retried: true });
  await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === claim), 5_000);
  const after = await sent();
  expect(after.map(e => e.data.parts)).toMatchObject(ids.map(assetId => [{ assetId }]));
  expect(after[0]!.id).toBe(before[0]!.id);
  expect(after.map(e => e.data.delivery?.inputEntryId)).toEqual(ids.map(() => before[0]!.data.delivery!.inputEntryId));
  expect(Object.keys((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)).toHaveLength(1);
});

it("keeps a private completion note out of both recent quotes and the searchable transcript", async () => {
  const note = "内部结算单已发给客户";
  const answer = "目前只有结算数字，尚无发送回执。";
  const { hub, scripted, stateDir } = await createHubFixture({
    config, enableLocalEnv: true, worker: reportTurn(note), orchestrator: [launch(), "我核对一下。", answer, "收到。"],
  });
  await sendAndWait(hub, "核算最新的结算数字。");
  await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === answer));
  expect(lastUserText(scripted!.calls.filter(c => c.role === "orchestrator")[2]!.ctx)).toContain(note);
  await sendAndWait(hub, "之后再说。");
  await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "收到。"));
  const all = await entries(hub);
  const history = hub.memoryRuntime.builtinMemory.history;
  await history.drain();
  const cid = +hub.rootConversation.id;
  const next = (await hub.getTopicView("root", BG)).messages.find(m => m.text === "之后再说。")!;
  const recent = await history.recent(cid, next.id, 8);
  expect(recent.coverage).toMatchObject({ indexed: 1, pending: false });
  const lookup = (query: string) => history.search(cid, { query, mode: "phrase", scope: "conversation" });
  const flush = buildContinuousFlushBatch(all, 1, 0, 24_000, s => s);
  expect(flush.items.map(item => item.text)).toContain(answer);
  expect(JSON.stringify(flush)).not.toContain(note);
  expect.soft(recent.matches.map(m => m.excerpt)).not.toContain(note);
  expect.soft(recent.matches.map(m => m.excerpt)).toContain(answer);
  expect.soft((await lookup(note)).matches.map(m => m.excerpt)).toEqual([]);
  const relay = all.find(e => WorkerRelayEntry.is(e))!;
  expect.soft((await hub.history.search(cid, { query: note, scope: "conversation" })).matches).toHaveLength(0);
  await expect.soft(hub.history.read(cid, { entryId: +relay.id })).rejects.toMatchObject({ status: 404 });
  const hit = (await lookup(answer)).matches.find(m => m.excerpt === answer);
  expect(hit?.role).toBe("assistant");
  expect((await history.read(cid, { ref: hit!.ref })).text).toBe(answer);

  // Seed the stale rows as they were written before the public reply was
  // indexed. Even an existing valid citation must recheck the entry role.
  const old = new AuthorizedHistoryIndex(stateDir);
  try {
    const policy = old.resolve(hit!.ref).policy;
    const here = await hub.harness.commit(async tx => {
      const access = await historyAccess(tx, { active: () => true, shared: () => true, redact: s => s });
      return cloneDurable(historyView(access, cid, "conversation", "search").here);
    }, BG);
    const row = { id: +relay.id, start: +relay.id, end: +all.find(e => e.id > relay.id && e.model?.[0]?.role === "assistant")!.id,
      text: note, role: "assistant" as const, createdAt: (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[relay.data.ticketId]!.updatedAt };
    old.write(here, old.positions().get(cid)!.last, [row]);
    const stale = old.recent(here, next.id, 8).hits.find(h => h.eid === row.id)!;
    const ref = old.link(stale, cid, "conversation", policy, 0);
    await expect(history.read(cid, { ref })).rejects.toMatchObject({ status: 403 });
    expect((await lookup(note)).matches).toHaveLength(0);
    expect(JSON.stringify(await history.recent(cid, next.id, 8))).not.toContain(note);
    const legacy = new DatabaseSync(join(stateDir, "conversation-history.sqlite"));
    try {
      legacy.prepare("INSERT INTO history_entries(conversation_id, entry_id, created_at, normalized) VALUES(?,?,?,?)")
        .run(cid, row.id, row.createdAt, note);
    } finally { legacy.close(); }
    await expect(hub.history.read(cid, { entryId: row.id })).rejects.toMatchObject({ status: 404 });
    expect((await hub.history.search(cid, { query: note, scope: "conversation" })).matches).toHaveLength(0);
  } finally { old.close(); }
  await hub.harness.commit(async tx => {
    const memory = await tx.doc(BuiltinMemoryDoc);
    memory.preferences = { entries: [], proposals: [], dismissed: {}, revision: 1,
      revokedSources: { [cid + ":" + relay.data.sourceEntryId]: "scoped" } };
  }, BG);
  await expect(history.read(cid, { ref: hit!.ref })).rejects.toMatchObject({ status: 403 });
  expect((await lookup(answer)).matches).toHaveLength(0);
});

it("requires each original input before showing a merged task's answer in history", async () => {
  const answer = "已核实周六有两班。";
  const { hub } = await createHubFixture({
    config, enableLocalEnv: true, orchestrator: ["收到。", "我来查。", answer], worker: reportTurn("核对完毕。"),
  });
  const a = await sendAndWait(hub, "核对南站发车表。");
  const b = await sendAndWait(hub, "只看周六。");
  const cid = +hub.rootConversation.id;
  const inputs = [Number(a.entry), Number(b.entry)];
  const { ticket: task } = await hub._rt.ticketDispatch.dispatchTicketForModel({
    commandId: "table", title: "核实班次", goal: "核实", scope: "只读", inlineWaitMs: 0,
    originConversationId: cid, originTurn: { conversationId: cid, inputEntryIds: inputs },
  }, BG);
  await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === answer), 4_000);
  const ticket = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[task.id]!;
  expect(ticket.executionRoute).toMatchObject({ kind: "own", sourceEntryIds: inputs });
  const history = hub.memoryRuntime.builtinMemory.history;
  await history.drain();
  const lookup = () => history.search(cid, { query: answer, mode: "phrase", scope: "conversation" });
  expect((await lookup()).matches.map(m => m.excerpt)).toContain(answer);
  const other = inputs.find(id => id !== ticket.memberExecution?.sourceEntryId)!;
  await hub.harness.commit(async tx => {
    const memory = await tx.doc(BuiltinMemoryDoc);
    memory.preferences = { entries: [], proposals: [], dismissed: {}, revision: 1,
      revokedSources: { [cid + ":" + other]: "scoped" } };
  }, BG);
  await history.drain();
  expect((await lookup()).matches).toHaveLength(0);
});
