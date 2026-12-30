import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import type { BackgroundQuery } from "../packages/hub/src/background-evidence.js";
import { KuloUserEntry, WorkspaceReceived } from "../packages/hub/src/chat-submissions.js";
import { PersonalityDoc } from "../packages/hub/src/personality-doc.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { groupContext } from "../packages/hub/src/workspace-publication.js";
import { workspaceRoutingEvidence } from "../packages/hub/src/workspace-routing-evidence.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";

const ref = (row: EntryRecord) => "msg:" + row.id;
const read = (row: EntryRecord): BackgroundQuery => ({ op: "read", ref: ref(row) });
const redact = (s: string) => s.replaceAll("遮盖样本", "[filtered]");

async function setup() {
  const { hub } = await createHubFixture();
  const member = async (name: string) => {
    const { id } = await hub.collaboration.saveAgent({ name, instructions: "私人提示", memory: "私人记忆" });
    return { id, name };
  };
  const a = await member("Alice"), b = await member("Bob");
  const topic = await hub.collaboration.saveTopic({ title: "讨论", members: [a.id, b.id] });
  const cid = topic.conversationId as ConversationId;
  let at = 100;
  const ask = (text: string, data: JsonObject = {}, conv = cid) => hub.harness.commit(tx =>
    tx.appendEntry(KuloUserEntry, conv, {
      data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: ++at, workspaceAuthor: a, ...data },
      model: [{ role: "user", content: text, timestamp: at }],
    }), BG);
  const receive = (text: string) => hub.harness.commit(tx => tx.appendEntry(WorkspaceReceived, cid, {
    data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: ++at, workspaceRecipients: [] },
  }), BG);
  const reply = (text: string, data: JsonObject = {}) => hub.harness.commit(tx => tx.appendEntry(cid, {
    kind: AssistantEntry.kind, data, model: [{ ...textTurn(text), timestamp: ++at }],
  }), BG);
  const mirror = (text: string, source: EntryRecord) => hub.harness.commit(tx => tx.appendEntry(cid, {
    kind: AssistantEntry.kind, data: { createdAt: ++at, workspaceAuthor: b, workspaceParallel: true,
      workspaceSourceEntryId: +source.id, workspaceText: text },
  }), BG);
  const evidence = (trigger: EntryRecord, query?: BackgroundQuery, project: string | null = null) =>
    hub.harness.commit(async tx => workspaceRoutingEvidence(tx, await tx.doc(KuloStateDoc), +cid, project, +trigger.id, redact, query), BG);
  const filler = (count: number, label = "无关消息") => hub.harness.commit(async tx => {
    for (let i = 0; i < count; ++i) await tx.appendEntry(WorkspaceReceived, cid, {
      data: { kuloContentVersion: 1, text: label + i, attachments: [], projectScope: null, createdAt: ++at },
    });
  }, BG);
  return { hub, topic, cid, a, b, ask, receive, reply, mirror, evidence, filler };
}

describe("group routing evidence before recipient selection", () => {
  it("never treats the current receipt or later queued messages as initial context", async () => {
    const f = await setup();
    const first = await f.receive("第一条");
    const later = await f.receive("第二条");
    expect(await f.evidence(first)).toBeUndefined();
    expect(await f.evidence(first, read(later))).toMatchObject({ unavailable: true });
  });

  it("shares the real public speakers, threaded replies and final questions, without a Kulo member", async () => {
    const f = await setup();
    const original = await f.receive("怎么验证表现？");
    await f.ask("怎么验证表现？", { workspaceReceivedId: +original.id });
    const other = await f.ask("顺带看报价", { workspaceParallel: true, workspaceAuthor: f.b });
    const answer = await f.reply("初步结论" + "🎉".repeat(1500) + "遮盖样本，是因为感觉变笨了吗？");
    const interrupt = await f.mirror("报价已到", other);
    const confirmation = await f.ask("先看表现", { replyTo: { messageId: +answer.id, role: "assistant", text: "伪造引用" } });
    const trigger = await f.receive("当前输入，你试试看");
    await f.filler(90, "未来消息");
    const result = await f.evidence(trigger);
    expect(result).toMatchObject({ recent: [
      { ref: ref(original), id: +original.id, from: "user", to: "Alice", at: expect.any(String) },
      { ref: ref(other), from: "user", to: "Bob" },
      { ref: ref(answer), from: "Alice", authorId: f.a.id, in_reply_to: +original.id, truncated: true,
        text: expect.stringMatching(/^初步结论🎉+…🎉+\[filtered\]，是因为感觉变笨了吗？$/u) },
      { ref: ref(interrupt), from: "Bob", authorId: f.b.id, in_reply_to: +other.id },
      { ref: ref(confirmation), in_reply_to: +answer.id },
    ] });
    expect(JSON.stringify(result)).not.toMatch(/当前输入|未来消息|遮盖样本|伪造引用|私人/);
    expect(await f.evidence(trigger, read(trigger))).toMatchObject({ unavailable: true });
    expect(await f.evidence(trigger, { op: "search", query: "未来消息" })).toMatchObject({ matches: [] });
  });

  it("finds and pages through evidence older than the initial scan, bounded by source and time", async () => {
    const f = await setup();
    const request = await f.ask("谁负责排练？");
    const answer = await f.reply("先安排" + "📝".repeat(1120) + "排练负责人是 Bob。");
    const next = await f.ask("明白了");
    await f.filler(95);
    const trigger = await f.receive("排练的事呢");
    expect(await f.evidence(trigger)).toMatchObject({ truncated: true });
    expect(JSON.stringify(await f.evidence(trigger))).not.toContain("排练");
    expect(await f.evidence(trigger, { op: "search", query: "排练负责人" })).toMatchObject({
      matches: [{ ref: ref(answer), parent: { ref: ref(request), text: "谁负责排练？" } }],
    });
    expect(await f.evidence(trigger, { op: "search", query: "谁负责排练" })).toMatchObject({
      matches: [{ ref: ref(request), replies: [{ ref: ref(answer), authorId: f.a.id }] }],
    });
    expect(await f.evidence(trigger, { op: "search", query: "排练负责人", sources: ["history"], before: 103, after: 101 }))
      .toMatchObject({ matches: [{ ref: ref(answer), in_reply_to: +request.id, text: expect.stringContaining("排练负责人") }] });
    expect(await f.evidence(trigger, { op: "search", query: "排练负责人", after: 103 })).toMatchObject({ matches: [] });
    expect(await f.evidence(trigger, { op: "search", query: "排练负责人", sources: ["work"] })).toMatchObject({ matches: [] });
    expect(await f.evidence(trigger, { op: "search", query: "排练负责人", sources: ["personal"] })).toMatchObject({ unavailable: true });
    expect(await f.evidence(trigger, { op: "read", ref: ref(request), include: ["replies"] })).toMatchObject({
      message: { text: "谁负责排练？" }, replies: [{ ref: ref(answer) }],
    });
    expect(await f.evidence(trigger, { op: "read", ref: ref(answer), include: ["context"] })).toMatchObject({
      message: { truncated: true, nextOffset: 1799 }, context: [{ ref: ref(request) }, { ref: ref(next) }],
    });
    expect(await f.evidence(trigger, { op: "read", ref: ref(answer), offset: 1799 }))
      .toMatchObject({ message: { text: expect.stringMatching(/^📝+排练负责人是 Bob。$/u) } });
  });

  it("rejects invalid scopes and shields forgotten, private, masked and revoked turns on every read", async () => {
    const f = await setup();
    const other = await f.ask("不可见 私聊", {}, f.hub.rootConversation.id);
    await f.ask("不可见 旧项目", { projectScope: "different" });
    await f.ask("不可见 私密健康问题");
    await f.reply("不可见 健康答复", { privateHealth: true });
    await f.ask("不可见 遗忘词");
    await f.reply("不可见 对应回答");
    await f.ask("不可见 内部任务", { requestId: "kulo:internal" });
    await f.ask("不可见 私人上下文", { privateContext: true });
    await f.ask("不可见 旧授权", { apiMemoryScope: "old" });
    const publicRow = await f.ask("公开问题");
    const response = await f.reply("公开回答");
    const trigger = await f.receive("你继续");
    await f.hub.harness.commit(async tx => {
      (await tx.doc(PersonalityDoc)).forgottenTerms = [{ term: "遗忘词", normalized: "遗忘词", addedAt: 1 }];
    }, BG);
    expect(await f.evidence(trigger)).toMatchObject({ recent: [{ text: "公开问题" }, { text: "公开回答" }] });
    expect(await f.evidence(trigger, { op: "search", query: "不可见" })).toMatchObject({ matches: [] });
    expect(await f.evidence(trigger, read(other))).toMatchObject({ unavailable: true });
    expect(await f.evidence(other)).toBeUndefined();
    expect(await f.evidence(trigger, undefined, "different")).toBeUndefined();
    expect(await f.evidence(trigger, read(response))).toMatchObject({ message: { text: "公开回答" } });
    await f.hub.harness.commit(async tx => {
      (await tx.doc(BuiltinMemoryDoc)).preferences = {
        revision: 1, entries: [], proposals: [], dismissed: {}, revokedSources: { [f.cid + ":" + publicRow.id]: "scoped" },
      };
    }, BG);
    expect(await f.evidence(trigger)).toBeUndefined();
    expect(await f.evidence(trigger, read(response))).toMatchObject({ unavailable: true });
  });

  it("joins privacy turns across scan pages and marks truncated search results", async () => {
    const f = await setup();
    const hidden = await f.ask("跨页敏感请求");
    await f.reply("敏感答复", { privateHealth: true });
    await f.filler(79);
    const trigger = await f.receive("看看之前的事");
    expect(await f.evidence(trigger, read(hidden))).toMatchObject({ unavailable: true });
    expect(await f.evidence(trigger, { op: "search", query: "敏感" })).toMatchObject({ matches: [] });
    expect(await f.evidence(trigger, { op: "search", query: "无关消息" })).toMatchObject({ truncated: true });
  });

  it("projects only open work with a valid public request, without private notes or ticket internals", async () => {
    const f = await setup();
    const request = await f.ask("准备预算");
    const other = await f.ask("检查排期", { workspaceAuthor: f.b });
    const privateTask = await f.ask("房间安排");
    const pending = await f.ask("待排队处理");
    const trigger = await f.receive("还在做吗？");
    const later = await f.ask("不可见 未来工作");
    await f.hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.workspaceRuns = { [f.cid]: { groupCid: +f.cid, memberId: f.b.id, sourceEntryId: +other.id, submissionId: 11 } };
      st.workspaceWatches = { [f.cid]: { latest: [], watching: [
        { sourceEntryId: +request.id, laneCid: +f.cid, memberId: f.a.id, ref: "w" + other.id + ":" + f.b.id, after: 0, note: "不可见 备注" },
      ] } };
      const ticket = (id: string, source: EntryRecord, privateTask: boolean) => ({
        id, status: "blocked", runEpoch: 1, role: f.a.id, title: "不可见 标题", goal: "不可见 私人提示",
        originConversationId: +f.cid, originTopicId: f.topic.id, latestReport: { state: "blocked", summary: "不可见 报告" },
        memberExecution: { memberId: f.a.id, authorId: f.a.id, scope: privateTask ? "private" : "topic", sourceEntryId: +source.id },
      }) as TicketRecord;
      st.tickets.open = ticket("open", request, false);
      st.tickets.private = ticket("private", privateTask, true);
      st.tickets.pending = { ...ticket("pending", pending, false), status: "queued" };
      st.tickets.later = ticket("later", later, false);
    }, BG);
    const status = await f.evidence(trigger, { op: "status" });
    expect(status).toMatchObject({ work: [
      { ref: ref(request), memberId: f.a.id, request: "准备预算", status: "blocked" },
      { ref: ref(pending), memberId: f.a.id, request: "待排队处理", status: "accepted" },
      { ref: ref(other), memberId: f.b.id, request: "检查排期", status: "running" },
    ] });
    expect(await f.evidence(trigger, { op: "status", ref: ref(request) })).toMatchObject({ work: [{ ref: ref(request) }] });
    expect(await f.evidence(trigger, { op: "status", ref: ref(later) })).toMatchObject({ unavailable: true });
    expect(await f.evidence(trigger, { op: "status", ref: ref(privateTask) })).toMatchObject({ work: [] });
    expect(await f.evidence(trigger, { op: "search", query: "预算", sources: ["work"] })).toMatchObject({ matches: [{ ref: ref(request) }] });
    expect(JSON.stringify([status, await f.evidence(trigger)])).not.toContain("不可见");
  });

  it("keeps direct group context consistent while honoring lookup switches and history gaps", async () => {
    const f = await setup();
    const gap = await f.ask("停用期间");
    const msg = await f.ask("普通问题");
    const reply = await f.reply("开头" + "长".repeat(1500) + "最后一个问题？");
    const trigger = await f.receive("继续");
    await f.hub.harness.commit(async tx => {
      const consent = (await tx.doc(BuiltinMemoryDoc)).historyConsent!;
      consent.disabled = true;
      consent.grants[f.cid] = { floor: 0, through: 0, revision: 1, gaps: [[+gap.id - 1, +gap.id]] };
    }, BG);
    expect(await f.evidence(trigger, read(msg))).toMatchObject({ unavailable: true });
    const context = await f.hub.harness.commit(async tx =>
      groupContext(tx, await tx.doc(KuloStateDoc), +f.cid, f.b.id, null, redact, +trigger.id), BG);
    const history = JSON.parse(context.split("\n")[1]!).recent;
    expect(history).toMatchObject([{ id: +msg.id }, { id: +reply.id, text: expect.stringMatching(/^开头.*….*最后一个问题？$/) }]);
    expect(await f.evidence(trigger)).toMatchObject({ recent: history });
    await f.hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).topics![f.topic.id]!.archived = true; }, BG);
    expect(await f.evidence(trigger)).toBeUndefined();
  });
});
