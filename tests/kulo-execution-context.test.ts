import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry, defineExtension, defineTask, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { updateHistoryBoundary } from "../packages/hub/src/authorized-history-access.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { bindExecutionContextInTx, readExecutionContextInTx } from "../packages/hub/src/execution-context.js";
import { memberToolNames } from "../packages/hub/src/member-execution-tools.js";
import { isWorkerRelayOriginCurrent, memberInputsCurrent, workerRelayKey } from "../packages/hub/src/scheduler-relay.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { ensureDefaultRootTopic, KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { projectHandoff } from "../packages/hub/src/ticket-handoff.js";
import { memberGrantKey } from "../packages/hub/src/workspace-binding.js";
import { workspaceMemoryForExecution, workspaceMemoryGrantCurrent } from "../packages/hub/src/workspace-memory-grant.js";

describe("execution-context permissions", () => {
  it("offers a task-bound read instead of global chat memory", () => {
    const ticket = { executionRoute: { kind: "own", version: 1, sourceEntryIds: [11], revision: 1, requiredMemberIds: [] },
      role: "kulo", executionDomain: "computer", executionVersion: "member-v2",
      memberExecution: { version: 1, memberId: "kulo", authorId: "kulo", mode: "self",
        grantKey: "valid", scope: "private", sourceEntryId: 11 } } as unknown as TicketRecord;
    const tools = memberToolNames(ticket, false);
    expect(tools.has("kulo_context")).toBe(true);
    expect(tools.has("kulo_memory")).toBe(false);
  });

  it("never replays a revoked context merely because a shared rule is still readable", () => {
    const st = KuloStateDoc.definition.initial(), memory = BuiltinMemoryDoc.definition.initial();
    st.workspacePreferences = { revision: 1, text: "写报告按日期排序" };
    const prior = workspaceMemoryForExecution(st, "kulo", "写报告", true).grant!;
    const member = { memberId: "kulo", memoryGrant: { ...prior, history: [{ cid: 1, entryId: 8, revision: 1, policy: "old", scope: null }] } };
    memory.historyConsent = { revision: 2, grants: { "1": { through: 10, floor: 10, revision: 2 } } };
    expect(workspaceMemoryGrantCurrent(st, member, memory)).toBe(false);
  });
});
const redact = (text: string) => text.replace("sensitive-sample", "[redacted]");
const assistant = { defaultModel: "test-model", defaultProvider: "openai", thinkingLevel: "high" as const };

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(BG); });
const workerTask = defineTask<JsonObject, { phase: "wait" }, null>({
  name: "test.task-context", version: 1, initial: () => ({ phase: "wait" }),
  phases: { wait: async (_, rt, c) => { await rt.sleepUntil(rt.now() + 60_000, { phase: "wait" }, c); } },
  abort: async (_, rt, c) => { await rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), c); },
});

async function fixture(opts: { direct?: boolean; padding?: number; firstText?: string } = {}) {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "test-context", tasks: [workerTask] }));
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, BG);
  open.push(harness);
  const root = (await harness.root(BG)).id;
  const direct = (await harness.createConversation({ ownership: { kind: "ownerless" } }, BG)).id;
  const neon = { id: "neon", topicId: "neon", name: "Neon", assistant, instructions: "", memory: "", revision: 1 };
  await harness.commit(async tx => {
    const st = await tx.doc(KuloStateDoc);
    ensureDefaultRootTopic(st);
    st.workspaceAgents = { neon };
    st.topics!.neon = { id: neon.topicId, title: "Neon", conversationId: +direct, createdAt: 1, updatedAt: 1,
      collaboration: { kind: "direct", members: [neon.id], revision: 1 } };
    st.conversationToTopic![+direct] = neon.topicId;
    const cfg = await tx.doc(KuloSettingsDoc);
    Object.assign(cfg.model, assistant);
    delete cfg.model.mainBrain;
    await updateHistoryBoundary(tx, await tx.doc(BuiltinMemoryDoc), true);
  }, BG);
  const ask = async (text: string, data: JsonObject = {}, cid = root) => +(await harness.commit(tx =>
    tx.appendEntry(KuloUserEntry, cid, { data: { kuloContentVersion: 1, attachments: [], text, projectScope: null, ...data },
      model: [{ role: "user", content: text, timestamp: 9 }] }), BG)).id;
  const first = await ask(opts.firstText ?? "我喜欢绿色的鹈鹕");
  const unrelated = await ask("私聊中另一只鹈鹕", {}, direct);
  const masked = await ask("健康状态与鹈鹕", { privateContext: true });
  const sensitive = await ask("sensitive-sample 鹈鹕");
  const withheld = await ask("不应检索的鹈鹕", { requestId: "kulo:coordinator" });
  if (opts.padding) await harness.commit(async tx => {
    for (let i = 0; i < opts.padding!; i++) {
      await tx.appendEntry(KuloUserEntry, root, { data: { kuloContentVersion: 1, attachments: [], text: "稍后再聊", projectScope: null },
        model: [{ role: "user", content: "稍后再聊", timestamp: 10 }] });
    }
  }, BG);
  const origin = opts.direct ? direct : root;
  const original = await ask("画个鹈鹕吧", {}, origin);
  const later = await ask("后面才发的鹈鹕");
  const make = async (assignment = false, ids?: number[]) => {
    const id = assignment ? "member" : "owner";
    const role = assignment || opts.direct ? neon.id : "kulo";
    return harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const cfg = await tx.doc(KuloSettingsDoc);
      const t: TicketRecord = {
        id, commandId: id, title: "制作", scope: "测试", goal: "画个鹈鹕吧", role, envId: "local",
        status: "running", runEpoch: 1, workerConversationId: 0, workspaceDir: "/work",
        executionDomain: "computer", createdAt: 1, updatedAt: 1, originTopicId: opts.direct ? neon.topicId : "root", originConversationId: +origin,
        executionVersion: "member-v2", agentAssignment: { agentId: role, source: "orchestrator" },
        executionRoute: assignment ? { version: 1, kind: "assignment", parentId: "owner", parentEpoch: 1, revision: 1 }
          : { version: 1, kind: "own", sourceEntryIds: [original], revision: 1, requiredMemberIds: [] },
        memberExecution: { version: 1, memberId: role, authorId: opts.direct ? neon.id : "kulo", name: role, assistant, sourceEntryId: original,
          grantKey: memberGrantKey(assistant, cfg.externalClients, cfg.model)!, instructions: "",
          mode: assignment ? "delegated" : "self", scope: "private" },
      };
      const references = ids && await bindExecutionContextInTx(tx, t, ids, redact);
      t.workerConversationId = +(await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
      t.activeTaskId = +(await tx.createTask(workerTask, { ticketId: id }, { ownership: { kind: "conversation" }, conversationId: origin, background: true }));
      await captureDelegation(tx, t, "freeze");
      st.conversationToTicket[t.workerConversationId] = id;
      st.tickets[id] = t;
      st.slots.holders.push(id);
      return references;
    }, BG);
  };
  const run = <T>(f: (t: TicketRecord, tx: Tx) => Promise<T> | T, id = "owner") => harness.commit(async tx => {
    const t = (await tx.doc(KuloStateDoc)).tickets[id]!;
    return f(t, tx);
  }, BG);
  const read = (args: Record<string, unknown>, id = "owner") =>
    run((t, tx) => readExecutionContextInTx(tx, t, args, redact), id);
  const live = (id = "owner") => run((t, tx) => isWorkerRelayOriginCurrent(tx, t), id);
  return { harness, root, direct, neon, ask, first, original, unrelated, masked, sensitive, withheld, later, make, run, read, live };
}

describe("execution task context in durable transactions", () => {
  it("uses the trusted MCP budget only for referenced worker history, including escaped text and Unicode", async () => {
    const body = '🌊 海边鹈鹕 "海风"\n'.repeat(2400);
    const f = await fixture({ firstText: body });
    await f.make();
    const page = await f.read({ action: "history_search", query: "海边鹈鹕" });
    if (!("results" in page)) throw new Error("Missing results");
    const ref = page.results[0]!.ref;
    const read = (inlineTextBytes: number, offset = 0, limit?: number) => f.run((t, tx) => readExecutionContextInTx(tx, t,
      { action: "history_read", ref, offset, limit }, redact, inlineTextBytes));
    const first = await read(48 * 1024);
    if (!("nextOffset" in first)) throw new Error("Missing cursor");
    expect(first).toMatchObject({ contentProvided: true, offset: 0, totalLength: body.length });
    expect(first.nextOffset).toBe(first.text.length);
    expect(first.text.length).toBeGreaterThan(6000);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(48 * 1024);
    expect(first.text).not.toMatch(/[\uD800-\uDBFF]$/);
    const second = await read(48 * 1024, first.nextOffset!, 131_072);
    expect(second).toMatchObject({ nextOffset: null, text: body.slice(first.nextOffset!) });
    expect(await read(128 * 1024, 0, 131_072)).toMatchObject({ text: body, nextOffset: null });
    expect(await read(128 * 1024, 0, 2)).toMatchObject({ text: "🌊", nextOffset: 2 });
    await expect(read(8192, 1)).rejects.toMatchObject({ status: 400 });
    await expect(read(8192, 0, 1)).rejects.toMatchObject({ status: 400 });
    await expect(read(8192, 0, 131_073)).rejects.toMatchObject({ status: 400 });
    await expect(read(1)).rejects.toMatchObject({ status: 413 });
    const local = await f.read({ action: "history_read", ref });
    expect(local).toMatchObject({ nextOffset: 3000 });
    expect(local).not.toHaveProperty("contentProvided");
  });

  it("omits private source refs, closed-loop assignments and grant fingerprints from ticket detail projections", async () => {
    const f = await fixture();
    await f.make(false, [f.first]);
    await f.make(true);
    await f.read({ action: "history_search", query: "鹈鹕" });
    const state = (await f.harness.snapshot(KuloStateDoc, BG))!;
    expect(state.tickets.owner!.executionContextGrant?.history?.length).toBe(1);
    for (const t of Object.values(state.tickets)) {
      const projected = projectHandoff(structuredClone(t));
      expect(projected).not.toHaveProperty("executionContextGrant");
      expect(projected).not.toHaveProperty("executionRoute");
      expect(projected).not.toHaveProperty("memberExecution");
    }
  });

  it("denies a read from an earlier intent before the model turn has been replaced", async () => {
    const f = await fixture();
    await f.make();
    const previous = (await f.harness.snapshot(KuloStateDoc, BG))!.tickets.owner!;
    await f.run(t => { t.executionRoute!.revision++; });
    await expect(f.run((_, tx) => readExecutionContextInTx(tx, previous, { action: "history_search", query: "鹈鹕" }, redact)))
      .rejects.toMatchObject({ code: "execution_context_denied" });
  });

  it("allows an explicit earlier context beyond the bounded search window, then honors consent gaps", async () => {
    const f = await fixture({ padding: 257 });
    expect(await f.make(false, [f.first])).toEqual(["我喜欢绿色的鹈鹕"]);
    expect(await f.read({ action: "history_search", query: "绿色" })).toMatchObject({ truncated: true, results: [] });
    expect(await f.live()).toBe(true);
    await f.run(async (_, tx) => {
      const consent = (await tx.doc(BuiltinMemoryDoc)).historyConsent!;
      consent.grants[f.root] = { through: f.original, floor: 0, selected: true, scope: null,
        revision: consent.revision, gaps: [[f.first - 1, f.first]] };
    });
    expect(await f.live()).toBe(false);
  });

  it("an ordinary member in its own conversation can use that history only, even on the same model", async () => {
    const f = await fixture({ direct: true });
    await expect(f.make(false, [f.first])).rejects.toThrow();
    expect(await f.make(false, [f.unrelated])).toEqual(["私聊中另一只鹈鹕"]);
    expect(await f.read({ action: "history_search", query: "鹈鹕" })).toMatchObject({ results: [{ excerpt: "私聊中另一只鹈鹕" }] });
    const earlier = (await f.harness.snapshot(KuloStateDoc, BG))!.tickets.owner!;
    await f.run(t => { t.runEpoch += 1; });
    await expect(f.run((_, tx) => readExecutionContextInTx(tx, earlier, { action: "recall", query: "工作" }, redact)))
      .rejects.toMatchObject({ code: "execution_context_denied" });
    await f.run(async (_, tx) => { (await tx.doc(BuiltinMemoryDoc)).pendingRevokeAll = true; });
    expect(await f.live()).toBe(false);
  });

  it("pins only explicitly selected, earlier user messages, and invalidates the handoff after revocation", async () => {
    const f = await fixture();
    for (const id of [f.unrelated, f.masked, f.sensitive, f.withheld, f.original, f.later]) {
      await expect(f.make(false, [f.first, id])).rejects.toMatchObject({ code: "execution_context_denied" });
    }
    expect(await f.make(false, [f.first, f.first])).toEqual(["我喜欢绿色的鹈鹕"]);
    expect(await f.live()).toBe(true);
    await f.run(async (_, tx) => {
      const m = await tx.doc(BuiltinMemoryDoc);
      m.preferences = { entries: [], proposals: [], dismissed: {}, revision: 1, revokedSources: { [f.root + ":" + f.first]: "scoped" } };
    });
    expect(await f.live()).toBe(false);
  });

  it("searches only earlier authorized user turns, pins results without changing executor identity, and pages from a task reference", async () => {
    const f = await fixture();
    await f.make();
    const before = await f.run(t => workerRelayKey(t));
    const page = await f.read({ action: "history_search", query: "鹈鹕" });
    expect(page).toMatchObject({ results: [{ excerpt: "我喜欢绿色的鹈鹕" }] });
    if (!("results" in page)) throw new Error("Missing results");
    const ref = page.results[0]!.ref;
    expect(await f.read({ action: "history_read", ref, limit: 3 })).toMatchObject({ text: "我喜欢", nextOffset: 3 });
    expect(await f.read({ action: "history_read", ref, offset: 3 })).toMatchObject({ text: "绿色的鹈鹕", nextOffset: null });
    expect(await f.run(t => workerRelayKey(t))).toBe(before);
    expect((await f.run(t => JSON.stringify(t.executionContextGrant)))).not.toMatch(/绿色|鹈鹕/);
    expect((await f.run(t => t.executionContextGrant?.history?.length))).toBe(1);
    await expect(f.read({ action: "history_read", ref: "made-up" })).rejects.toThrow();
    await expect(f.read({ action: "history_search", query: "鹈鹕", cid: +f.direct })).rejects.toThrow();
    await expect(f.read({ action: "history_read", ref, limit: 6001 })).rejects.toThrow();
    await expect(f.read({ action: "retain", text: "添加" })).rejects.toThrow();
    expect(await f.live()).toBe(true);
    await f.run(async (_, tx) => { (await tx.doc(BuiltinMemoryDoc)).unverifiedReplica = "pending"; });
    expect(await f.live()).toBe(false);
    await expect(f.read({ action: "history_read", ref })).rejects.toThrow();
  });

  it("cannot transfer private history or another member's work habits through an assignment", async () => {
    const f = await fixture();
    await f.make();
    await f.make(true);
    const surface = await f.run(t => [...memberToolNames(t, false)], "member");
    expect(surface).toContain("kulo_context_recall");
    expect(surface).not.toContain("kulo_context");
    expect(surface).not.toContain("kulo_work");
    await f.run(async (_, tx) => {
      const st = await tx.doc(KuloStateDoc);
      const row = { kind: "work" as const, subject: "report",
        source: { cid: +f.direct, authorId: f.neon.id, speaker: "user" as const, at: 1, submissionId: 4, version: 1 }, previous: [] };
      st.workspaceMemory = { receipts: {}, entries: [
        { ...row, id: "1", owner: f.neon.id, text: "写报告用表格" },
        { ...row, id: "2", owner: f.neon.id, text: "报告中我的私人习惯", kind: "private" },
        { ...row, id: "3", owner: "kulo", text: "写报告用英文" },
      ] };
    });
    expect(await f.read({ action: "recall", query: "写报告" }, "member")).toEqual({
      kind: "authorized_work_preferences", text: "- 写报告用表格",
    });
    await expect(f.read({ action: "history_search", query: "鹈鹕" }, "member")).rejects.toThrow();
    expect(await f.live("member")).toBe(true);
    await f.run(t => {
      if (t.executionRoute?.kind === "assignment") {
        t.executionRoute.history = [{ runEpoch: 1, key: "q", at: 2, outcome: "revise", feedback: "改" }];
      }
    }, "member");
    expect(await f.live()).toBe(true);
    await f.run(async (_, tx) => { (await tx.doc(KuloStateDoc)).workspaceMemory!.entries.splice(0, 1); });
    expect(await f.live("member")).toBe(false);
    expect(await f.live()).toBe(false);
  });

  it("stops a child before resuming if the parent's history permission changed after dispatch", async () => {
    const f = await fixture();
    await f.make();
    await f.read({ action: "history_search", query: "鹈鹕" });
    await f.make(true);
    expect(await f.live("member")).toBe(true);
    await f.run(async (_, tx) => { (await tx.doc(BuiltinMemoryDoc)).historyConsent!.disabled = true; });
    expect(await f.live("member")).toBe(false);
    expect(await f.run((t, tx) => memberInputsCurrent(tx, t))).toBe(false);
  });

  it.each(["inspected", "history", "accepted", "receipt"])("retains only consumed grants after the user changes intent (%s)", async state => {
    const f = await fixture();
    await f.make();
    await f.make(true);
    await f.run(async (_, tx) => { (await tx.doc(KuloStateDoc)).workspacePreferences = { revision: 1, text: "写报告按日期排序" }; });
    expect(await f.read({ action: "recall", query: "写报告" }, "member")).toMatchObject({ text: "写报告按日期排序" });
    await f.run((t) => {
      const route = t.executionRoute!;
      if (route.kind !== "assignment") throw new Error("missing assignment");
      const snapshot = { runEpoch: 1, key: "received", at: 5, feedback: "需调整" };
      if (state === "receipt") route.receipt = { runEpoch: 1, key: "received", receivedAt: 4, deliveredAt: 5 };
      if (state === "inspected") route.inspected = { runEpoch: 1, key: "received" };
      if (state === "accepted") route.accepted = snapshot;
      if (state === "history") route.history = [{ ...snapshot, outcome: "revise" }, { ...snapshot, runEpoch: 2, outcome: "revise" }];
    }, "member");
    expect(await f.live()).toBe(true);
    await f.run((t) => { t.runEpoch++; });
    expect(await f.live()).toBe(false);
    await f.run(t => { if (t.executionRoute?.kind === "assignment") t.executionRoute.parentEpoch++; }, "member");
    expect(await f.live()).toBe(true);
    await f.run((t) => { t.executionRoute!.revision++; t.runEpoch++; });
    expect(await f.live("member")).toBe(false);
    expect(await f.live()).toBe(true);
    await f.run(async (_, tx) => { delete (await tx.doc(KuloStateDoc)).workspacePreferences; });
    expect(await f.live()).toBe(state === "receipt");
  });

  it("allows the owner to receive a user update after an unread stop signal, without reviving a consumed assignment", async () => {
    const f = await fixture();
    await f.make();
    await f.make(true);
    await f.run(t => {
      t.status = "waiting";
      t.waiting = { reason: "user", since: 3 };
    });
    await f.run(t => {
      t.status = "stopped";
      t.runEpoch++;
      t.latestReport = { state: "blocked", summary: "成员工作已停止。", at: 3 };
      if (t.executionRoute?.kind === "assignment") {
        t.executionRoute.receipt = { runEpoch: t.runEpoch, key: workerRelayKey(t), receivedAt: 3 };
      }
    }, "member");
    expect(await f.live("member")).toBe(false);
    expect(await f.live()).toBe(true);
    await f.run(t => {
      if (t.executionRoute?.kind === "assignment") t.executionRoute.inspected = { runEpoch: 1, key: "earlier" };
    }, "member");
    expect(await f.live()).toBe(false);
  });
});
