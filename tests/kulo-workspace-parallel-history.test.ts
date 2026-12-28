import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { KuloUserEntry, WorkspaceReceived } from "../packages/hub/src/chat-submissions.js";
import { GROUP_CONTEXT_PREFIX, MemoryContextEntry, stripChatPromptMetadata } from "../packages/hub/src/builtin-memory-entries.js";
import { buildMainBrainDeltaContext } from "../packages/hub/src/main-brain-delta-sync.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { withoutRevokedEntries, withoutRevokedMessages, WORKSPACE_WATCH_SILENT } from "../packages/hub/src/workspace-memory-replay.js";
import { groupContext } from "../packages/hub/src/workspace-publication.js";
import { publishWorkspaceChange, workspaceWatchRef } from "../packages/hub/src/workspace-watch.js";
import type { WorkspaceWake } from "../packages/hub/src/workspace-run-state.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";

async function fixture() {
  const { hub } = await createHubFixture();
  const { collaboration } = hub;
  const a = await collaboration.saveAgent({ name: "Alice", instructions: "", memory: "" });
  const b = await collaboration.saveAgent({ name: "Bob", instructions: "", memory: "" });
  const group = await collaboration.saveTopic({ title: "周六活动", members: [a.id, b.id] });
  const cid = group.conversationId as ConversationId;
  const history = hub.memoryRuntime.builtinMemory.history;
  const author = (m: typeof a) => ({ id: m.id, name: m.name });
  let time = 100;
  const ask = (m: typeof a, text: string, data: JsonObject = {}, conv = cid) => hub.harness.commit(tx =>
    tx.appendEntry(KuloUserEntry, conv, {
      data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: ++time,
        workspaceAuthor: author(m), workspaceParallel: m === b, ...data },
      model: m === b && conv === cid ? undefined : [{ role: "user", content: text, timestamp: time }],
    }), BG);
  const reply = (text: string, source?: EntryRecord, data: JsonObject = {}) => hub.harness.commit(tx =>
    tx.appendEntry(cid, {
      kind: AssistantEntry.kind,
      ...(source ? { data: { workspaceAuthor: author(b), workspaceParallel: true, workspaceSourceEntryId: +source.id,
        workspaceText: text, createdAt: ++time, ...data } } : { model: [{ ...textTurn(text), timestamp: ++time }] }),
    }), BG);
  const find = async (query: string, caller: number = +hub.rootConversation.id) =>
    (await history.search(caller, { query, mode: "phrase" })).matches;
  const context = (omit?: number, wake?: WorkspaceWake, project: string | null = null) => hub.harness.commit(async tx =>
    groupContext(tx, await tx.doc(KuloStateDoc), +cid, b.id, project, s => s, omit, wake), BG);
  return { hub, a, b, cid, group, history, author, ask, reply, find, context };
}

describe("Parallel group history", () => {
  it("keeps only the current Pi group snapshot and strips stale task states from summaries", () => {
    const prefix = GROUP_CONTEXT_PREFIX + '{"recent":[],"requests":[{"status":"running"}]}\n\n';
    const marker = "<!--kulo-attachments:[]-->\n";
    const input = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
    const first = input(prefix + "先算预算", 1);
    const attachment = { role: "user" as const, timestamp: 2, content: [
      { type: "text" as const, text: marker + prefix + "补充名单" }, { type: "text" as const, text: "附件内容" },
    ] };
    const current = input(prefix + "继续", 3);
    const after = withoutRevokedMessages([first, attachment, current], undefined, 7);
    expect(after).toEqual([input("先算预算", 1), { ...attachment, content: [
      { type: "text", text: marker + "补充名单" }, attachment.content[1],
    ] }, current]);
    expect(after?.[2]).toBe(current);
    expect(withoutRevokedMessages([current], undefined, 7)).toBeUndefined();
    expect(stripChatPromptMetadata(prefix + "本轮目标\n\n[KULO_MESSAGE_SOURCE]\n{}")).toBe("本轮目标");
    expect(stripChatPromptMetadata("引用示例\n" + prefix + "内容")).toContain(prefix);
    const prefs = { entries: [], proposals: [], revision: 1, dismissed: {}, revokedSources: { "7:2": true }, revokedSourceTimes: { "7:2": 2 } };
    expect(withoutRevokedMessages([first, attachment, current], prefs, 7)).toEqual([input("先算预算", 1), current]);
  });

  it("scopes a lane to its public group and real member across read, recent, local search and retirement", async () => {
    const f = await fixture();
    const { harness, rootConversation } = f.hub;
    const lane = +(await harness.createConversation({ ownership: { kind: "ownerless" } }, BG)).id;
    await f.ask(f.a, "行程标记私人讨论", {}, rootConversation.id);
    await f.ask(f.a, "行程标记公开讨论");
    const request = await f.ask(f.b, "行程标记本轮问题");
    const internal = await f.ask(f.b, "行程标记内部执行", { workspaceParallel: false, workspaceSourceEntryId: +request.id }, lane as ConversationId);
    await harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const revision = st.topics![f.group.id]!.assistantRevision ?? 0;
      st.conversationToTopic![lane] = f.group.id;
      st.workspaceLanes ??= {};
      st.workspaceLanes[lane] = {
        groupCid: +f.cid, topicId: f.group.id, memberId: f.b.id, revision,
        assistant: { defaultModel: "test", thinkingLevel: "off" },
      };
      st.workspaceRuns ??= {};
      st.workspaceRuns[lane] = { groupCid: +f.cid, sourceEntryId: +request.id, memberId: f.b.id, submissionId: 4 };
      st.workspaceReplies ??= {};
      st.workspaceReplies[lane] = { author: f.author(f.b), revision, cursor: 0, remaining: [], sourceSubmissionId: 4 };
      st.workspaceReplies[f.cid] = { author: f.author(f.a), revision, cursor: 0, remaining: [], sourceSubmissionId: 3 };
    }, BG);
    await f.history.drain();
    expect((await harness.snapshot(KuloStateDoc, BG))?.workspaceLanes?.[lane]).toMatchObject({ groupCid: +f.cid, memberId: f.b.id });
    const recent = await f.history.recent(lane, +internal.id);
    expect(recent.matches.map(m => m.excerpt)).toEqual(["行程标记公开讨论"]);
    expect((await f.find("行程标记", lane)).map(m => m.excerpt).sort()).toEqual(["行程标记公开讨论", "行程标记本轮问题"]);
    const local = await f.history.searchLocal(lane, { query: "行程标记", scope: "conversation" }, BG);
    expect(local.matches.map(m => m.excerpt).sort()).toEqual(["行程标记公开讨论", "行程标记本轮问题"]);
    const ref = recent.matches[0]!.ref;
    expect((await f.history.read(lane, { ref })).text).toBe("行程标记公开讨论");
    await expect(f.history.read(+f.cid, { ref })).rejects.toMatchObject({ status: 403 });
    await harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      delete st.workspaceRuns![lane];
      delete st.workspaceLanes![lane];
      delete st.conversationToTopic![lane];
    }, BG);
    await expect(f.history.read(lane, { ref })).rejects.toMatchObject({ status: 403 });
    expect((await f.history.original({ ref }, f.group.id)).text).toBe("行程标记公开讨论");
    await harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const scope = st.topics![f.group.id]!.collaboration!;
      scope.members = [f.a.id];
      scope.revision++;
    }, BG);
    await expect(f.history.original({ ref }, f.group.id)).rejects.toMatchObject({ status: 403 });
  });

  it("never replays Bob's public mirror as Alice's input, author or retry candidate", async () => {
    const f = await fixture();
    const a = await f.ask(f.a, "@Alice 核实人数");
    const b = await f.ask(f.b, "@Bob 计算预算");
    const rb = await f.reply("预算充足", b);
    const ra = await f.reply("现场三十六人");
    const waiting = await f.reply(WORKSPACE_WATCH_SILENT);
    const entries = [a, b, rb, ra, waiting];
    expect(withoutRevokedEntries(entries, undefined).map(e => +e.id)).toEqual([+a.id, +ra.id, +waiting.id]);
    const delta = buildMainBrainDeltaContext({ orderedEntries: entries, excludeEntryIds: new Set(), queuedInputEntryIds: new Set(),
      resetSession: true, envs: [], redact: text => text, handover: true, conversationId: +f.cid });
    expect(delta.deltaPrefix).toContain("[Alice] 现场三十六人");
    expect(delta.deltaPrefix).not.toMatch(/Bob|预算|kulo:watching/);
  });

  it.each([true, false])("keeps each answer tied to its own user request when Bob finishes first = %s", async bFirst => {
    const f = await fixture();
    await f.ask(f.a, "@Alice 请核实人数");
    const b = await f.ask(f.b, "@Bob 计算餐费");
    if (bFirst) await f.reply("周六安排餐费", b);
    await f.reply("周六安排人数");
    if (!bFirst) await f.reply("周六安排餐费", b);
    await f.history.drain();
    const rows = await f.find("周六安排");
    expect(rows.map(m => [m.excerpt, m.source?.author]).sort()).toEqual([
      ["周六安排人数", "Alice"], ["周六安排餐费", "Bob"],
    ]);
    for (const row of rows) {
      const page = await f.history.read(+f.hub.rootConversation.id, { ref: row.ref });
      expect(page.source).toEqual(row.source);
      expect(page.text).toBe(row.excerpt);
      const question = row.source?.author === "Alice" ? "@Alice 请核实人数" : "@Bob 计算餐费";
      expect(row.prevContext?.text).toBe(question);
      expect(page.prevContext?.text).toBe(question);
      expect(page.nextContext).toBeUndefined();
    }
    expect(await f.find("请核实人数")).toHaveLength(1);
    expect(await f.find("计算餐费")).toHaveLength(1);
  });

  it("passes only a verified public request and update to a waiting member, including revocation after publication", async () => {
    const f = await fixture();
    const a = await f.ask(f.a, "@Alice 现场人数");
    const b = await f.ask(f.b, "@Bob 算一下餐费");
    const ref = workspaceWatchRef(+a.id, f.a.id);
    const revision = await f.hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.workspaceRuns = { [f.cid]: { memberId: f.a.id, groupCid: +f.cid, sourceEntryId: +a.id, submissionId: 1 } };
      return st.topics![f.group.id]!.assistantRevision ?? 0;
    }, BG);
    const before = await f.context(+b.id);
    expect(JSON.parse(before.split("\n")[1]!).requests).toEqual([
      { ref, member: "Alice", cursor: 0, status: "running", request: "@Alice 现场人数" },
    ]);
    expect(before).not.toContain("餐费");
    expect(await f.context(+b.id, undefined, "other-project")).toBe("");
    const reply = await f.reply("现场三十六人");
    const wake = { groupCid: +f.cid, laneCid: 123, sourceEntryId: +b.id, ref, memberId: f.b.id,
      cursor: +reply.id, revision, after: 0, note: "按现场人数核算" };
    await f.hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      publishWorkspaceChange(st, +f.cid, ref, +reply.id, false);
    }, BG);
    const context = JSON.parse((await f.context(+b.id, wake)).split("\n")[1]!);
    expect(context.requests[0]).toMatchObject({ ref, cursor: +reply.id, update: "现场三十六人" });
    expect(context.change).toMatchObject({ ref, cursor: +reply.id, update: "现场三十六人", note: wake.note });
    await f.hub.harness.commit(async tx => {
      const memory = await tx.doc(BuiltinMemoryDoc);
      memory.preferences = { revision: 1, entries: [], proposals: [], dismissed: {}, revokedSources: { [f.cid + ":" + a.id]: "scoped" } };
    }, BG);
    expect(await f.context(+b.id)).toBe("");
    await expect(f.context(+b.id, wake)).rejects.toThrow();
  });

  it("keeps a parallel receipt visible through a private host turn, drops stale and unrelated text, and clears late answers", async () => {
    const f = await fixture();
    const a = await f.ask(f.a, "@Alice 查询资料");
    const b = await f.ask(f.b, "@Bob 准备资料");
    await f.hub.harness.commit(tx => tx.appendEntry(MemoryContextEntry, f.cid,
      { data: { sourceId: "fixture", targetEntryId: +a.id, text: "仅 Alice 可见" } }), BG);
    await f.reply("群内公开结果", b);
    await f.reply("不得转述的资料");
    await f.reply("错误接话人", a);
    await f.ask(f.b, "错误授权", { projectScope: "old" });
    await f.ask(f.a, "撤回前的旧模型", { apiMemoryScope: "outdated" });
    const before = await f.context();
    expect(before).toContain("群内公开结果");
    expect(before).toContain("@Bob 准备资料");
    expect(before).not.toMatch(/仅 Alice|不得转述|错误接话人|错误授权|旧模型/);
    await f.hub.harness.commit(async tx => {
      const memory = await tx.doc(BuiltinMemoryDoc);
      memory.historyFloors = { [f.cid]: Number(await tx.latestEntryId(f.cid)) };
    }, BG);
    await f.reply("清除后才到的过期答复", b);
    expect(await f.context()).toBe("");
    await f.ask(f.a, "新话题");
    expect(await f.context()).toContain("新话题");
    await f.hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![f.group.id]!.collaboration!.members = [f.a.id];
    }, BG);
    expect(await f.context()).toBe("");
  });

  it("binds an answer to its authorized receipt even without a current speaker or model payload", async () => {
    const f = await fixture();
    const receipt = await f.hub.harness.commit(tx => tx.appendEntry(WorkspaceReceived, f.cid, {
      data: { kuloContentVersion: 1, text: "@Bob 队列原话", attachments: [], projectScope: null, createdAt: 10,
        workspaceRecipients: [f.b.id] },
    }), BG);
    await f.reply("队列原话的公开结论", receipt);
    expect(await f.context()).toContain("队列原话的公开结论");
    await f.history.drain();
    expect((await f.find("队列原话的公开结论"))[0]?.source?.author).toBe("Bob");
  });

  it("keeps one addressed entry for a routed receipt and enforces revocation at its original id", async () => {
    const f = await fixture();
    const text = "原始分拣问题";
    const receipt = await f.hub.harness.commit(tx => tx.appendEntry(WorkspaceReceived, f.cid, {
      data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: 10, workspaceRecipients: [] },
    }), BG);
    await f.ask(f.a, text, { workspaceReceivedId: +receipt.id });
    await f.reply("分拣问题的结论");
    const context = JSON.parse((await f.context()).split("\n")[1]!);
    expect(context.recent).toEqual([
      { id: +receipt.id, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), from: "user", to: "Alice", text },
      { id: expect.any(Number), at: expect.any(String), from: "Alice", in_reply_to: +receipt.id, text: "分拣问题的结论" },
    ]);
    await f.history.drain();
    expect(await f.find(text)).toHaveLength(1);
    const ref = (await f.find("分拣问题的结论"))[0]!.ref;
    await f.hub.harness.commit(async tx => {
      const memory = await tx.doc(BuiltinMemoryDoc);
      memory.preferences = { revision: 1, entries: [], proposals: [], dismissed: {}, revokedSources: { [f.cid + ":" + receipt.id]: "scoped" } };
    }, BG);
    expect(await f.context()).toBe("");
    await expect(f.history.read(+f.hub.rootConversation.id, { ref })).rejects.toMatchObject({ status: 403 });
  });

  it("retains the signed recipients and question of a delayed answer outside the recent transcript", async () => {
    const f = await fixture();
    const question = await f.ask(f.b, "@Alice @Bob 共同核对预算", {
      workspaceAuthor: null, workspaceRecipients: [f.a.id, f.b.id],
    });
    await f.hub.harness.commit(async tx => {
      for (let i = 0; i < 135; ++i) await tx.appendEntry(f.cid, { kind: "test.filler", data: { i } });
    }, BG);
    await f.reply("预算共同核对结果", question);
    expect(await f.context()).toContain("预算共同核对结果");
    await f.history.drain();
    const row = (await f.find("预算共同核对结果"))[0]!;
    expect(row.source?.author).toBe("Bob");
    expect(row.prevContext?.text).toBe("@Alice @Bob 共同核对预算");
  });

  it("checks the original public request even when an answer arrives after indexing or a consent gap", async () => {
    const f = await fixture();
    const a = await f.ask(f.a, "@Alice 核人数");
    const b = await f.ask(f.b, "@Bob 计算预算");
    await f.reply("总人数三十六");
    await f.history.drain();
    await f.ask(f.a, "@Alice 继续");
    await f.reply("晚到的预算", b);
    await f.reply("错误的来源", a);
    const wrong = await f.ask(f.b, "@Bob 错误项目", { projectScope: "different-project" });
    await f.reply("不应出现的项目", wrong);
    const hidden = await f.ask(f.b, "@Bob 隐藏内容", { excludeFromMemory: true });
    await f.reply("不应出现的回复", hidden);
    await f.reply("不应出现的工具", b, { excludeFromMemory: true });
    await f.history.drain();
    expect((await f.find("晚到的预算"))[0]?.source?.author).toBe("Bob");
    expect(await f.find("错误的来源")).toEqual([]);
    expect(await f.find("不应出现")).toEqual([]);
    await f.history.setEnabled(false, (await f.history.options()).revision);
    const omitted = await f.ask(f.b, "@Bob 关闭期间");
    await f.history.setEnabled(true, (await f.history.options()).revision);
    await f.reply("关闭期间的回音", omitted);
    await f.history.drain();
    expect(await f.find("关闭期间")).toEqual([]);
  });
});
