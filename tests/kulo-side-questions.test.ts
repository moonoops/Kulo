import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { AssistantEntry, ToolResultEntry, UserEntry, type ConversationId, type EntryId, type EntryRecord } from "@earendil-works/pi-durable";
import { SIDE_QUESTION_MAX_USER_TURNS, SIDE_QUESTION_TTL_MS, formatSideQuestionInsertDraft, parseBtwCommand } from "@kulo/protocol";
import { SideQuestionService, SideQuestionsDoc, findSafeForkBoundary, selectSafeForkBoundaryFromDescending } from "../packages/hub/src/side-questions.js";
import { KuloStateDoc, isOrchestratorConversation } from "../packages/hub/src/state.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { createHubFixture, textTurn, toolTurn, type HubFixture } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

type SqRes = { sideQuestion: { record: { id: string; userTurnCount: number } } | null };

async function sideHub(replies: string[], opts: { capture?: TranscriptContext[]; http?: boolean } = {}) {
  let i = 0;
  return createHubFixture({
    prefix: "kulo-sq-",
    http: opts.http,
    respond: (req) => {
      const sys = req.messages.filter((m) => m.role === "system").map((m) => JSON.stringify(m)).join("\n");
      if (sys.includes("working-memory ledger entries")) return textTurn('{"items":[]}');
      opts.capture?.push(structuredClone(req));
      return textTurn(replies[i++] ?? `r#${i}`);
    },
  });
}

async function chatWait(f: HubFixture, topicId: string, text: string, reply: string) {
  await f.hub.sendUserMessage(text, { topicId }, ctx);
  await waitFor(async () => {
    const v = await f.hub.getTopicView(topicId, ctx);
    return !v.live.busy && v.messages.some((m) => m.text.includes(reply)) ? v : null;
  });
}

const waitSide = (f: HubFixture, topicId: string, reply: string) =>
  waitFor(async () => {
    const v = await f.hub.sideQuestions.getActiveSideQuestion(topicId, ctx);
    const ok = v?.messages.some((m) => m.role === "assistant" && m.text.includes(reply));
    return v && !v.live.busy && ok ? v : null;
  });

const makeSvc = (f: HubFixture, extra: { now?: () => number; isArchivingRoot?: () => boolean } = {}) =>
  new SideQuestionService({
    harness: f.hub.harness,
    runtimeGates: {
      isClosed: () => false, isRecovering: () => false, isHandoverBarrierActive: () => false,
      resumeIfNotRecovering: () => f.hub.harness.resume(),
    },
    redactionExt: { name: "test-noop" },
    isArchivingRoot: extra.isArchivingRoot ?? (() => false),
    resolveOrchestratorAgent: () => ({ model: { provider: "openai", modelId: "test-model" }, thinkingLevel: "off" }),
    redact: (t) => f.hub.connectionManager.redact(t),
    ...extra,
  });

const entry = (id: number, kind: string, model?: unknown[]) =>
  ({ id: id as EntryId, conversationId: 1 as ConversationId, kind, data: {}, ...(model ? { model } : {}) }) as unknown as EntryRecord;
const asst = (id: number, stopReason: string, content: unknown[] = []) =>
  entry(id, AssistantEntry.kind, [{ role: "assistant", stopReason, content }]);
const res = (id: number, toolCallId: string) =>
  entry(id, ToolResultEntry.kind, [{ role: "toolResult", toolCallId, content: [{ type: "text", text: toolCallId }] }]);

describe("Side Question (/btw) protocol & Hub integration", () => {
  it("parses /btw commands, formats drafts, and picks safe fork boundaries", () => {
    const cmds: Array<[string, unknown]> = [
      ["/btw 这个公式怎么推导？", { matched: true, question: "这个公式怎么推导？" }],
      ["  /BTW\t解释一下", { matched: true, question: "解释一下" }],
      ["/btw ", { matched: true, question: "" }],
      ["/btw", { matched: true, question: "" }],
      ["/btwfoo bar", { matched: false }],
      ["hello /btw world", { matched: false }],
    ];
    for (const [inp, exp] of cmds) expect(parseBtwCommand(inp)).toEqual(exp);
    expect(formatSideQuestionInsertDraft("结论1\n结论2")).toBe("> 结论1\n> 结论2\n\n");
    expect(formatSideQuestionInsertDraft("结论", "原草稿")).toBe("原草稿\n\n> 结论\n\n");
    const u10 = entry(10, UserEntry.kind, [{ role: "user", content: "hi" }]);
    const s11 = asst(11, "stop", [{ type: "text", text: "ok" }]);
    const t12 = asst(12, "toolUse", [
      { type: "toolCall", id: "c1", name: "read", arguments: {} },
      { type: "toolCall", id: "c2", name: "bash", arguments: {} },
    ]);
    const r13 = res(13, "c1");
    const r14 = res(14, "c2");
    const a15 = asst(15, "aborted");
    const cases: Array<[EntryRecord[], number | undefined]> = [
      [[t12, s11, u10], 11],
      [[r13, t12, s11, u10], 11],
      [[r14, r13, t12, s11, u10], 14],
      [[a15, s11, u10], 11],
      [[], undefined],
      [[entry(1, "pi.system")], undefined],
    ];
    for (const [list, exp] of cases) expect(selectSafeForkBoundaryFromDescending(list)).toBe(exp);
  });

  it("forks safely across interleaved topics, handles empty parents, and isolates zero-tool runs", async () => {
    const cap: TranscriptContext[] = [];
    const f = await sideHub(["主答A", "B答1", "主答B", "B答2", "支线只读答", "空父答"], { capture: cap });
    const sq = f.hub.sideQuestions;
    const topicB = await f.hub.createTopic("B", ctx);
    await chatWait(f, "root", "主问A", "主答A");
    await chatWait(f, topicB.id, "B问1", "B答1");
    await chatWait(f, "root", "主问B", "主答B");
    await chatWait(f, topicB.id, "B问2", "B答2");
    const bound = await findSafeForkBoundary(f.hub.rootConversation, ctx);
    expect(bound).toBeDefined();
    await f.hub.harness.commit(
      (tx) => tx.appendEntry(f.hub.rootConversation.id, { kind: AssistantEntry.kind, data: {}, model: [toolTurn("read", {}, "u1")] }),
      ctx,
    );
    const rootCount = (await f.hub.getTopicView("root", ctx)).messages.length;
    const wmBefore = await f.hub.harness.snapshot(KuloWorkingMemoryDoc, ctx);
    const created = await sq.createSideQuestion("root", { question: "总结主问B", quoteSnippet: "主答B" }, ctx);
    expect(created.record).toMatchObject({ forkedAtEntryId: Number(bound), parentTopicId: "root", userTurnCount: 1 });
    expect(created.remainingTurns).toBe(SIDE_QUESTION_MAX_USER_TURNS - 1);
    const done = await waitSide(f, "root", "支线只读答");
    expect(done.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(done.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    const sideId = created.record.conversationId as ConversationId;
    const sideConv = (await f.hub.harness.conversation(sideId, ctx))!;
    const agent = await sideConv.agent(ctx);
    expect(agent).toMatchObject({ tools: [], maxTurns: 1 });
    expect(agent.cwd).toBeUndefined();
    expect(agent.modelTools ?? []).toEqual([]);
    const lastReq = cap.at(-1)!;
    expect(getCurrentTools(lastReq.messages)).toEqual([]);
    const sys = getCurrentSystemPrompt(lastReq.messages);
    expect(sys).toContain("Zero tools are available");
    expect(sys).toContain("主答B");
    expect(JSON.stringify(lastReq.messages)).toContain("主问B");
    const st = await f.hub.harness.snapshot(KuloStateDoc, ctx);
    expect(isOrchestratorConversation(sideConv.id, st)).toBe(false);
    expect(st?.conversationToTopic?.[String(sideId)]).toBeUndefined();
    expect((await f.hub.getTopicView("root", ctx)).messages.length).toBe(rootCount);
    expect(await f.hub.harness.snapshot(KuloWorkingMemoryDoc, ctx)).toEqual(wmBefore);
    const empty = await f.hub.createTopic("Empty", ctx);
    const pConv = (await f.hub.harness.conversation(empty.conversationId as ConversationId, ctx))!;
    expect(await findSafeForkBoundary(pConv, ctx)).toBeUndefined();
    const blank = await sq.createSideQuestion(empty.id, { quoteSnippet: "引文", question: "解释" }, ctx);
    expect(blank.record.forkedAtEntryId).toBeUndefined();
    expect(blank.record.quoteSnippet).toBe("引文");
    expect((await waitSide(f, empty.id, "空父答")).messages.some((m) => m.text.includes("空父答"))).toBe(true);
  });

  it("enforces single-active, 12-turn limit, idempotency, 24h TTL, and secret redaction", async () => {
    const f = await sideHub(Array.from({ length: 20 }, (_, i) => `r-${i + 1}`));
    const sq = f.hub.sideQuestions;
    const sqDoc = () => f.hub.harness.snapshot(SideQuestionsDoc, ctx);
    const s1 = await sq.createSideQuestion("root", { title: "s1" }, ctx);
    const s2 = await sq.createSideQuestion("root", { title: "s2" }, ctx);
    expect(s2.record.id).not.toBe(s1.record.id);
    expect((await sq.getActiveSideQuestion("root", ctx))?.record.id).toBe(s2.record.id);
    expect((await sqDoc())?.records[s1.record.id]?.status).toBe("closed");
    expect((await sqDoc())?.activeByTopic.root).toBe(s2.record.id);
    for (let t = 1; t <= SIDE_QUESTION_MAX_USER_TURNS; t++) {
      const req = { question: `q#${t}`, requestId: `turn-${t}` };
      expect((await sq.sendMessage(s2.record.id, req, ctx)).record.userTurnCount).toBe(t);
      if (t === 1) expect((await sq.sendMessage(s2.record.id, req, ctx)).record.userTurnCount).toBe(1);
    }
    expect(await sq.getSideQuestion(s2.record.id, ctx)).toMatchObject({ remainingTurns: 0, limitReached: true });
    await expect(sq.sendMessage(s2.record.id, { question: "q#13", requestId: "turn-13" }, ctx))
      .rejects.toMatchObject({ status: 409, code: "side_question_turn_limit_reached" });
    let now = 1_770_000_000_000;
    const ttlSvc = makeSvc(f, { now: () => now });
    const ttlSq = await ttlSvc.createSideQuestion("root", { title: "ttl" }, ctx);
    expect(ttlSq.record.expiresAt).toBe(now + SIDE_QUESTION_TTL_MS);
    now += SIDE_QUESTION_TTL_MS - 1_000;
    expect((await ttlSvc.getActiveSideQuestion("root", ctx))?.record.id).toBe(ttlSq.record.id);
    now += 2_000;
    await expect(ttlSvc.sendMessage(ttlSq.record.id, { question: "late" }, ctx))
      .rejects.toMatchObject({ status: 410, code: "side_question_expired" });
    expect((await sqDoc())?.activeByTopic.root).toBeUndefined();
    expect((await sqDoc())?.records[ttlSq.record.id]).toBeUndefined();
    expect(await ttlSvc.getActiveSideQuestion("root", ctx)).toBeNull();
    const vaultSec = "KULO_VAULT_SENTINEL_SECRET_774411";
    const keySec = "sk-proj-sentinel0123456789abcdefABCDEF012345";
    f.hub.connectionManager.rememberSecrets([vaultSec]);
    const red = await sq.createSideQuestion("root", {
      title: `check ${vaultSec} ${keySec}`, quoteSnippet: `Bearer ${keySec}\nVault=${vaultSec}`,
    }, ctx);
    const rawDoc = JSON.stringify(await sqDoc());
    for (const sec of [vaultSec, keySec]) {
      expect(rawDoc).not.toContain(sec);
      expect(red.record.title).not.toContain(sec);
      expect(red.record.quoteSnippet).not.toContain(sec);
    }
  });

  it("handles lifecycle closure (archive, delete, failover) and HTTP endpoints", async () => {
    const f = await sideHub(["http-1", "http-2", "main-reply"], { http: true });
    const sq = f.hub.sideQuestions;
    const api = f.api!;
    const hdr = { headers: { origin: f.server!.url } };
    const expectOffline = async (topicId: string, sqId: string, status: string) => {
      expect(await sq.getActiveSideQuestion(topicId, ctx)).toBeNull();
      expect((await f.hub.harness.snapshot(SideQuestionsDoc, ctx))?.records[sqId]?.status).toBe(status);
    };
    expect(await api.get("/api/topics/root/side-questions/active", hdr))
      .toMatchObject({ status: 200, data: { sideQuestion: null } });
    const cRes = await api.post<SqRes>("/api/topics/root/side-questions", { question: "q1", quoteSnippet: "qt" }, hdr);
    expect(cRes.status).toBe(200);
    const created = cRes.data.sideQuestion!;
    expect(created.record.userTurnCount).toBe(1);
    expect(await api.get<SqRes>("/api/topics/root/side-questions/active", hdr))
      .toMatchObject({ status: 200, data: { sideQuestion: { record: { id: created.record.id } } } });
    const id = encodeURIComponent(created.record.id);
    expect(await api.post<SqRes>(`/api/side-questions/${id}/messages`, { question: "q2" }, hdr))
      .toMatchObject({ status: 200, data: { sideQuestion: { record: { userTurnCount: 2 } } } });
    expect(await api.del(`/api/side-questions/${id}`, undefined, hdr))
      .toMatchObject({ status: 200, data: { closed: true, id: created.record.id, status: "closed" } });
    expect((await api.get("/api/topics/root/side-questions/active", hdr)).data).toEqual({ sideQuestion: null });
    let archiving = true;
    const gated = makeSvc(f, { isArchivingRoot: () => archiving });
    await expect(gated.createSideQuestion("root", { title: "blk" }, ctx))
      .rejects.toMatchObject({ status: 409, code: "main_archive_in_progress" });
    archiving = false;
    await chatWait(f, "root", "before-archive", "main-reply");
    const rootSq = await sq.createSideQuestion("root", { title: "root-sq" }, ctx);
    const oldRoot = Number(f.hub.rootConversation.id);
    expect((await f.hub.archiveMainConversation({ expectedConversationId: oldRoot }, ctx)).archived).toBe(true);
    await expectOffline("root", rootSq.record.id, "closed");
    const actions: Array<[string, (tid: string) => Promise<unknown>]> = [
      ["ArchT", (tid) => f.hub.patchTopic(tid, { archived: true }, ctx)],
      ["DelT", (tid) => f.hub.deleteTopic(tid, ctx)],
    ];
    for (const [name, act] of actions) {
      const t = await f.hub.createTopic(name, ctx);
      const s = await sq.createSideQuestion(t.id, { title: name }, ctx);
      await act(t.id);
      await expectOffline(t.id, s.record.id, "closed");
    }
    const sqF = await sq.createSideQuestion("root", { title: "failover" }, ctx);
    expect(await sq.interruptActiveOnFailover(ctx)).toBe(1);
    await expectOffline("root", sqF.record.id, "interrupted");
  });
});
