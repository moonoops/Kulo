import path from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationId, createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { MAIN_BRAIN_MCP_TOOL_NAMES } from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createMainBrainMcpDispatcher, type MainBrainMcpDispatchDeps } from "../packages/hub/src/main-brain-wiring.js";
import { KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { externalChatTools, workspaceToolConfig } from "../packages/hub/src/workspace-context.js";
import {
  cancelWorkspaceWatches, cancelWorkspaceWaitInTx, publishWorkspaceChange, purgeWorkspaceWatches, recordWorkspaceChange, updateWorkspaceWatch,
  WORKSPACE_WATCH_SILENT, workspaceWatchCursor, workspaceWatches, workspaceWatchId, workspaceWatchInTx,
  workspaceWatchRef, createWorkspaceWatchTool,
} from "../packages/hub/src/workspace-watch.js";
import { allToolResults, createScriptedModels, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { autoCleanup, useTempDir } from "./helpers/temp-env.js";

const cid = 5;
const workspaceWatchTool = createWorkspaceWatchTool();
const a = workspaceWatchRef(10, "a"), b = workspaceWatchRef(11, "b"), c = workspaceWatchRef(12, "c");
const watch = (ref: string, after?: number) => ({ action: "watch", ref, ...(after !== undefined && { after }) });
const cancel = (ref: string) => ({ action: "cancel", ref });
const run = (sourceEntryId: number, memberId: string, submissionId = 9) => ({ groupCid: cid, sourceEntryId, memberId, submissionId });

function fixture(): KuloDurableState {
  const st: KuloDurableState = KuloStateDoc.definition.initial();
  const members = ["a", "b", "c"];
  st.workspaceAgents = Object.fromEntries(members.map(id => [id, {
    id, name: id, topicId: "private-" + id, instructions: "", memory: "unshared-" + id, revision: 1,
  }]));
  st.topics!.team = { id: "team", conversationId: cid, title: "讨论", createdAt: 1, updatedAt: 1,
    collaboration: { kind: "topic", members, revision: 1 } };
  st.conversationToTopic![cid] = "team";
  st.workspaceRuns = { 5: run(10, "a"), 6: run(11, "b"), 7: run(12, "c") };
  return st;
}

describe("one-shot group watches", () => {
  it("preserves the exact request across reuse, accepts a selected request before its first turn, and ignores other publications", () => {
    const st = fixture();
    delete st.workspaceRuns![cid];
    st.workspaceInbox = { [cid]: [{
      topicId: "team", conversationId: cid, entryId: 10, selected: ["a"], binding: "binding", requestKey: "request",
      principalId: "owner", receivedAt: 1, attachmentIds: [], targetDeviceId: "local", whenBusy: "followUp",
    }] };
    const input = { ...watch(a), note: "按现场人数核价" };
    const result = updateWorkspaceWatch(st, 6, input);
    expect(result).toMatchObject({ status: "watching", ref: a, silent: WORKSPACE_WATCH_SILENT, cursor: 0 });
    expect(updateWorkspaceWatch(st, 6, input)).toEqual(result);
    updateWorkspaceWatch(st, 6, { ...input, note: "含志愿者" });
    expect(workspaceWatches(st, cid)).toHaveLength(1);
    st.workspaceRuns![6] = run(13, "b");
    expect(publishWorkspaceChange(st, cid, workspaceWatchRef(14, "a"), 20, true)).toEqual([]);
    expect(publishWorkspaceChange(st, cid, a, 21, false)).toEqual([
      { laneCid: 6, sourceEntryId: 11, memberId: "b", ref: a, after: 0, note: "含志愿者" },
    ]);
    expect(publishWorkspaceChange(st, cid, a, 21, false)).toEqual([]);
    expect(workspaceWatches(st, cid)).toEqual([]);
    expect(JSON.stringify(st.workspaceWatches)).not.toContain("unshared-");
  });

  it("returns newer information immediately, re-arms only from the seen cursor and treats a terminal publication as final", () => {
    const st = fixture();
    expect(publishWorkspaceChange(st, cid, a, 22, false)).toEqual([]);
    expect(updateWorkspaceWatch(st, 6, watch(a))).toEqual({ status: "changed", ref: a, terminal: false, cursor: 22 });
    expect(workspaceWatches(st, cid)).toEqual([]);
    expect(() => updateWorkspaceWatch(st, 6, watch(a, 23))).toThrow(/cursor/);
    expect(updateWorkspaceWatch(st, 6, watch(a, 22))).toMatchObject({ status: "watching" });
    expect(publishWorkspaceChange(st, cid, a, 21, true)).toEqual([]);
    expect(publishWorkspaceChange(st, cid, a, 22, false)).toEqual([]);
    expect(publishWorkspaceChange(st, cid, a, 23, true)).toHaveLength(1);
    expect(publishWorkspaceChange(st, cid, a, 23, true)).toHaveLength(0);
    expect(workspaceWatchCursor(st, cid, a)).toBe(23);
    expect(updateWorkspaceWatch(st, 6, watch(a, 23))).toMatchObject({ status: "changed", cursor: 23, terminal: true });
    expect(workspaceWatches(st, cid)).toEqual([]);
  });

  it("lets the same member cancel a previous request without cancelling another person's work or the wrong watch", () => {
    const st = fixture();
    updateWorkspaceWatch(st, 6, watch(a));
    const id = workspaceWatchId(workspaceWatches(st, cid)[0]!);
    updateWorkspaceWatch(st, 7, watch(a));
    expect(updateWorkspaceWatch(st, 7, cancel(id))).toEqual({ status: "not_watching" });
    st.workspaceRuns![6] = run(16, "b");
    updateWorkspaceWatch(st, 6, watch(a));
    st.workspaceRuns![6] = run(17, "b");
    expect(updateWorkspaceWatch(st, 6, cancel(a))).toMatchObject({ status: "ambiguous" });
    expect(updateWorkspaceWatch(st, 6, cancel(id))).toMatchObject({ status: "cancelled", watch_id: id });
    expect(updateWorkspaceWatch(st, 6, cancel(id))).toEqual({ status: "not_watching" });
    expect(cancelWorkspaceWatches(st, cid, "b", 11)).toBe(0);
    expect(cancelWorkspaceWatches(st, cid, "b", 16)).toBe(1);
    expect(publishWorkspaceChange(st, cid, a, 26, true)).toMatchObject([{ memberId: "c", sourceEntryId: 12 }]);
  });

  it("withdraws an unclaimed wake when the user changes plans during publication", () => {
    const st = fixture();
    updateWorkspaceWatch(st, 6, watch(a));
    const waiting = workspaceWatches(st, cid)[0]!;
    st.workspaceRuns![6] = run(15, "b");
    st.workspaceWakes = publishWorkspaceChange(st, cid, a, 26, true).map(w => ({ ...w, groupCid: cid, cursor: 26, revision: 1 }));
    for (let i = 100; i < 200; i++) publishWorkspaceChange(st, cid, workspaceWatchRef(i, "c"), i + 100, true);
    expect(workspaceWatchCursor(st, cid, a)).toBe(26);
    expect(st.workspaceWatches![cid]!.latest.length).toBeLessThanOrEqual(65);
    expect(updateWorkspaceWatch(st, 6, cancel(workspaceWatchId(waiting)))).toMatchObject({ status: "cancelled" });
    expect(st.workspaceWakes).toEqual([]);
  });

  it("avoids a second wake when the same turn retries and receives the already published answer in the tool", () => {
    const st = fixture();
    updateWorkspaceWatch(st, 6, watch(a));
    updateWorkspaceWatch(st, 7, watch(a));
    recordWorkspaceChange(st, cid, "a", 10, 23, true);
    expect(st.workspaceWakes).toHaveLength(2);
    st.workspaceRuns![6] = run(13, "b");
    expect(updateWorkspaceWatch(st, 6, watch(a))).toMatchObject({ status: "changed", cursor: 23 });
    expect(st.workspaceWakes).toHaveLength(2);
    st.workspaceRuns![6] = run(11, "b");
    expect(updateWorkspaceWatch(st, 6, watch(a))).toMatchObject({ status: "changed", cursor: 23 });
    expect(st.workspaceWakes).toMatchObject([{ sourceEntryId: 12, memberId: "c" }]);
  });

  it("keeps partial watches distinct by recipient and cursor even when one message mentions everyone", () => {
    const st = fixture();
    st.workspaceRuns![7] = run(11, "c");
    updateWorkspaceWatch(st, 6, watch(a));
    updateWorkspaceWatch(st, 7, watch(a));
    const ids = workspaceWatches(st, cid).map(workspaceWatchId);
    expect(new Set(ids).size).toBe(2);
    expect(publishWorkspaceChange(st, cid, a, 50, false)).toHaveLength(2);
    updateWorkspaceWatch(st, 6, watch(a, 50));
    updateWorkspaceWatch(st, 6, watch(workspaceWatchRef(11, "c")));
    const [current, other] = workspaceWatches(st, cid).map(workspaceWatchId);
    expect(current).not.toBe(ids[0]);
    expect(cancelWorkspaceWatches(st, cid, "b", 11, ids[0])).toBe(0);
    expect(cancelWorkspaceWatches(st, cid, "b", 11, current)).toBe(1);
    expect(workspaceWatches(st, cid).map(workspaceWatchId)).toEqual([other]);
  });

  it("rejects self, circular, forged, revoked and cross-group requests without making other work unavailable", () => {
    const st = fixture();
    expect(() => updateWorkspaceWatch(st, 5, watch(a))).toThrow(/循环/);
    updateWorkspaceWatch(st, 5, watch(b));
    updateWorkspaceWatch(st, 6, watch(c));
    expect(() => updateWorkspaceWatch(st, 7, watch(a))).toThrow(/循环/);
    expect(() => updateWorkspaceWatch(st, 7, { ...watch(b), memberId: "a" })).toThrow();
    const other = workspaceWatchRef(99, "a");
    publishWorkspaceChange(st, 9, other, 101, true);
    expect(() => updateWorkspaceWatch(st, 7, watch(other))).toThrow(/不可用/);
    expect(() => updateWorkspaceWatch(st, 123, watch(a))).toThrow(/当前群/);
    st.workspaceAgents!.b!.enabled = false;
    expect(publishWorkspaceChange(st, cid, c, 103, true)).toEqual([]);
    expect(() => updateWorkspaceWatch(st, 6, cancel(c))).toThrow(/当前群/);
    purgeWorkspaceWatches(st, cid, "b");
    st.workspaceAgents!.b!.enabled = true;
    expect(publishWorkspaceChange(st, cid, b, 104, true)).toEqual([]);
    purgeWorkspaceWatches(st, cid);
    expect(workspaceWatchCursor(st, cid, b)).toBe(0);
  });

  it("restores after SQLite reopen and rolls consumption back when continuation admission fails", async () => {
    const db = path.join(useTempDir("kulo-group-watch-"), "test.sqlite");
    const open = async () => {
      const h = await Harness.open(await openNodeSqliteStorage(db), { models: createModels(), registry: createRegistry() }, BG);
      const close = autoCleanup(() => h.close(BG));
      const write = <T>(fn: (st: KuloDurableState) => T) => h.commit(async tx => fn(await tx.doc(KuloStateDoc)), BG);
      return { close, write };
    };
    const one = await open();
    await one.write(st => { Object.assign(st, fixture()); updateWorkspaceWatch(st, 6, watch(a)); });
    await one.close();
    const two = await open();
    await expect(two.write(st => {
      expect(publishWorkspaceChange(st, cid, a, 24, false)).toHaveLength(1);
      throw new Error("inbox unavailable");
    })).rejects.toThrow("inbox unavailable");
    const resume = () => two.write(st => publishWorkspaceChange(st, cid, a, 24, false));
    const results = await Promise.all([resume(), resume()]);
    expect(results.flat()).toMatchObject([{ memberId: "b", sourceEntryId: 11 }]);
    await two.close();
    const three = await open();
    await expect(three.write(st => updateWorkspaceWatch(st, 6, watch(a)))).resolves.toMatchObject({ status: "changed", cursor: 24 });
  });
});

async function toolFixture(builtin: boolean) {
  let ref = "";
  const script = createScriptedModels({ fallback: [() => toolTurn("kulo_watch", watch(ref)), "ok"] });
  const registry = createRegistry(), ext = defineExtension({ name: "group-watch", tools: [workspaceWatchTool], docs: [KuloStateDoc] });
  registry.install(ext);
  const h = await Harness.open(new MemoryStorage(), { models: script.models, registry }, BG);
  autoCleanup(() => h.close(BG));
  const agent = { extensions: [ext], model: { provider: "openai", modelId: "test-model" },
    ...workspaceToolConfig(fixture().topics!.team, [workspaceWatchTool]) };
  const team = await h.root(BG);
  const lane = await h.createConversation({ ownership: { kind: "ownerless" }, agent }, BG);
  const groupCid = Number(team.id);
  const { target, source } = await h.commit(async tx => {
    const question = (id: string, text: string) => tx.appendEntry(KuloUserEntry, team.id, {
      data: { kuloContentVersion: 1, text, attachments: [], workspaceAuthor: { id, name: id } },
    });
    const target = Number((await question("a", "核实到场人数")).id);
    const source = Number((await question("b", "按人数核价")).id);
    return { target, source };
  }, BG);
  ref = workspaceWatchRef(target, "a");
  const input = await h.commit(async tx => {
    const st = await tx.doc(KuloStateDoc);
    const input = await lane.admit(tx, builtin ? { type: "input", content: "按人数核价" }
      : { type: "write", entry: { kind: KuloUserEntry.kind, data: { kuloContentVersion: 1, text: "按人数核价", attachments: [] } } });
    Object.assign(st, fixture());
    st.topics!.team!.conversationId = groupCid;
    st.conversationToTopic = { [groupCid]: "team", [lane.id]: "team" };
    st.workspaceRuns = {
      [groupCid]: { groupCid, sourceEntryId: target, memberId: "a", submissionId: 1 },
      [lane.id]: { groupCid, sourceEntryId: source, memberId: "b", submissionId: Number(input) },
    };
    st.workspaceLanes = { [lane.id]: { topicId: "team", memberId: "b", groupCid, revision: 0,
      assistant: { defaultModel: "test-model", thinkingLevel: "off" } } };
    st.workspaceReplies = { [lane.id]: { author: { id: "b", name: "B" }, sourceSubmissionId: Number(input), revision: 1, remaining: [], cursor: 0 } };
    return input;
  }, BG);
  const entry = await h.commit(async tx => Number((await tx.submission(input))!.entry), BG);
  return { h, lane, groupCid, target, source, ref, entry, script };
}

describe("group-only watch tool surface", () => {
  it("ends a request only after its last independent watch is cancelled from the UI", async () => {
    const { h, lane, groupCid, source, ref } = await toolFixture(false);
    const watches = await h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.workspaceRuns![101] = { ...run(50, "c"), groupCid };
      updateWorkspaceWatch(st, +lane.id, watch(ref));
      updateWorkspaceWatch(st, +lane.id, watch(workspaceWatchRef(50, "c")));
      delete st.workspaceRuns![lane.id];
      return workspaceWatches(st, groupCid).map(workspaceWatchId);
    }, BG);
    const stop = (id: string) => h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const stopped = await cancelWorkspaceWaitInTx(tx, st, groupCid, "b", source, id);
      return { stopped, cursor: workspaceWatchCursor(st, groupCid, workspaceWatchRef(source, "b")) };
    }, BG);
    await expect(stop(watches[0]!)).resolves.toEqual({ stopped: 1, cursor: 0 });
    const ended = await stop(watches[1]!);
    expect(ended.stopped).toBe(1);
    expect(ended.cursor).toBeGreaterThan(source);
    await expect(stop(watches[1]!)).resolves.toEqual({ stopped: 0, cursor: ended.cursor });
  });

  it("offers the same watch to built-in and ACP group members without adding it to private or legacy chats", () => {
    const t = fixture().topics!.team!;
    const direct = { ...t, collaboration: { kind: "direct" as const, members: ["a"], revision: 1 } };
    const disabled = { ...t, collaboration: { ...t.collaboration!, enabled: false } };
    const list = [workspaceWatchTool];
    const tools = (scoped: boolean, topic = t) => externalChatTools(MAIN_BRAIN_MCP_TOOL_NAMES, scoped, false, topic, "a");
    expect(workspaceToolConfig(t, list)).toMatchObject({ tools: list, modelTools: { add: list } });
    expect(workspaceToolConfig(direct, list).tools).toEqual([]);
    expect(workspaceToolConfig(disabled, list).tools).toEqual([]);
    expect(workspaceToolConfig({ ...t, id: "root" }, list).tools).toEqual([]);
    expect(workspaceToolConfig(undefined, list).tools).toEqual([]);
    expect(tools(true)).toContain("kulo_watch");
    expect(tools(false)).not.toContain("kulo_watch");
    expect(tools(true, direct)).not.toContain("kulo_watch");
    expect(tools(true, disabled)).not.toContain("kulo_watch");
    expect(validateMainBrainToolArguments("kulo_watch", { ...watch(a, 0), note: "继续" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_watch", { ...watch(a), memberId: "b" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_watch", watch(a, -1))).toBe(false);
  });

  it("authorizes an ACP watch against the actual lane input, including when the lane was just reassigned", async () => {
    const { h, lane, entry, ref, groupCid, target } = await toolFixture(false);
    const turn = { conversationId: Number(lane.id), topicId: "team", inputEntryIds: [entry], envId: "local", scopedTools: ["kulo_watch"], markPrivateHealth() {} };
    const dispatch = createMainBrainMcpDispatcher({
      authorizeToolCall: () => turn, redact: (s: string) => s,
      watch: (actor, raw) => h.commit(tx => workspaceWatchInTx(tx, Number(lane.id), actor, raw), BG),
    } as MainBrainMcpDispatchDeps);
    const call = () => dispatch({ name: "kulo_watch", args: watch(ref), envId: "local", scopeKind: "main", conversationId: +lane.id,
      taskId: "main", runId: "run", runEpoch: 1, turnToken: "test", cwd: ".", allowSubagents: false });
    await expect(call()).resolves.toMatchObject({ status: "watching" });
    await h.commit(async tx => {
      const mem = await tx.doc(BuiltinMemoryDoc);
      mem.historyFloors = { [groupCid]: target };
    }, BG);
    await expect(call()).rejects.toMatchObject({ code: "workspace_watch_unavailable" });
    turn.inputEntryIds = [target];
    await expect(call()).rejects.toMatchObject({ code: "workspace_scope_denied" });
    turn.scopedTools.length = 0;
    await expect(call()).rejects.toMatchObject({ code: "workspace_scope_denied" });
  });

  it("binds a real built-in tool call to its running Pi task and admitted submission", async () => {
    const { h, lane, script, groupCid, source } = await toolFixture(true);
    await lane.waitForIdle(BG);
    const result = allToolResults(script.calls.at(-1)!.ctx, "kulo_watch").at(-1);
    expect(toolResultText(result)).toContain('"watching"');
    expect(workspaceWatches((await h.snapshot(KuloStateDoc, BG))!, groupCid)).toMatchObject([{ memberId: "b", sourceEntryId: source }]);
  });

  it("rechecks access to a published answer and keeps only its cursor when the answer is later withdrawn", async () => {
    const { h, lane, entry, ref, groupCid, target } = await toolFixture(false);
    const cursor = await h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const row = await tx.appendEntry(groupCid as ConversationId, { kind: AssistantEntry.kind, data: {
        workspaceParallel: true, workspaceSourceEntryId: target, workspaceAuthor: { id: "a", name: "a" },
        workspaceText: "36 人，内部编号", projectScope: null, createdAt: Date.now(),
      } });
      publishWorkspaceChange(st, groupCid, ref, +row.id, true);
      return +row.id;
    }, BG);
    const call = () => h.commit(tx => workspaceWatchInTx(tx, +lane.id, { inputEntryIds: [entry] }, watch(ref),
      s => s.replace("内部编号", "已隐藏")), BG);
    await expect(call()).resolves.toMatchObject({ status: "changed", cursor, terminal: true, excerpt: "36 人，已隐藏" });
    expect(JSON.stringify((await h.snapshot(KuloStateDoc, BG))!.workspaceWatches)).not.toContain("36 人");
    await h.commit(async tx => {
      const mem = await tx.doc(BuiltinMemoryDoc);
      mem.preferences = { revision: 1, entries: [], proposals: [], dismissed: {}, revokedSources: { [groupCid + ":" + cursor]: true } };
    }, BG);
    await expect(call()).rejects.toMatchObject({ code: "workspace_watch_unavailable" });
  });
});
