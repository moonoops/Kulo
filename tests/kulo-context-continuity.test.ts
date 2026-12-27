import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxProvider, type Message } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { CompactionEntry, LiveDoc, MemoryStorage, ProviderDoc, UserEntry } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { computeContextThresholds, DEFAULT_COMPACTION_CONFIG } from "../packages/hub/src/config.js";
import { fitGenerationRequest } from "../packages/hub/src/context-request-budget.js";
import { verifyFlushExtraction } from "../packages/hub/src/memory-flush.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { fingerprint, TurnContextDoc } from "../packages/hub/src/turn-context.js";
import { KuloWorkingMemoryDoc, upsertWorkingMemoryRecord } from "../packages/hub/src/working-memory.js";
import { contentText, createHubFixture, createScriptedModels, sendAndWait, textTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

const obsolete = "旧时间周五必须发布公告。";
const correction = "改到周一，周五取消。";
const detail = "第 2 个为湖蓝，预算 137 元。待办是核对文案。";
const latest = correction + detail;
const summaryMarker = "You are a context summarization assistant.";
const evidenceTag = "<kulo_compacted_evidence>";

it.each([[512_000, 358_400, 409_600], [1_000_000, 700_000, 800_000]] as const)(
  "carries the original decision across the full Hub redaction and summary path at %i", async (contextWindow, softLimit, warnLimit) => {
    const secret = "synthetic-canary-hidden-from-summary";
    const summaryInputs: string[] = [];
    let serial = 0, followUp = "";
    const { hub } = await createHubFixture({
      hubInit: { storage: new MemoryStorage() },
      scripted: { models: [{ id: "large-window", contextWindow, maxTokens: 64_000 }] },
      respond: (req, call) => {
        if (JSON.stringify(req.messages[0]).includes(summaryMarker)) {
          const text = contentText(req.messages[1]?.content);
          summaryInputs.push(text);
          return text.includes(latest) ? latest : "缺少早期决定。";
        }
        if (call.role === "orchestrator") followUp = req.messages.filter(m => m.role === "user")
          .map(m => contentText(m.content)).filter(text => text.includes("<summary>")).join("");
        return "收到。";
      },
    });
    hub.connectionManager.rememberSecrets([secret]);
    const cv = hub.rootConversation;
    const fill = (n: number) => cv.commit(async tx => {
      for (let left = n; left > 0; left -= 15_000) {
        const index = ++serial;
        const text = (index === 1 ? latest : index === 9 || index === 23 ? secret : "")
          + "第" + index + "批 " + "project draft ".repeat(Math.floor(Math.min(left, 15_000) / 4));
        await tx.appendEntry(UserEntry, cv.id, { model: [{ role: "user", content: text, timestamp: index }] });
      }
    }, ctx);
    async function send(text: string) {
      expect((await sendAndWait(hub, text)).status).toBe("done");
      await cv.waitForIdle(ctx);
      await waitFor(async () => !(await hub.harness.snapshot(LiveDoc, cv.id, ctx))?.compactions?.length, 30_000);
      await cv.waitForIdle(ctx);
      return cv.context(ctx);
    }
    await fill(223_000);
    const middle = await send("首次校对");
    const measured = calculateContextTokens(middle.messages.findLast(m => m.role === "assistant")!.usage);
    expect(measured).toBeGreaterThan(190_000);
    expect(middle.head).toBeUndefined();
    expect(summaryInputs).toHaveLength(0);
    expect((await hub.getTopicView("root", ctx)).live.context).toMatchObject({ window: contextWindow, softLimit, warnLimit });
    await fill(softLimit - measured + 4_000);
    const { head } = await send("二次校对");
    expect(head && CompactionEntry.is(head) && head.data?.reason).toBe("threshold");
    expect(summaryInputs).toHaveLength(1);
    const text = summaryInputs[0]!;
    expect(text.length).toBeGreaterThan(contextWindow === 1_000_000 ? 1_700_000 : 850_000);
    expect(text).toContain(latest);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("消息过长");
    expect(text.match(/Additional focus:/g)).toHaveLength(1);
    const batches = [...text.matchAll(/第(\d+)批 /g)].map(m => Number(m[1]));
    expect(batches).toEqual(Array.from({ length: batches.length }, (_, i) => i + 1));
    expect(contentText(head!.model![0]!.content)).toContain(latest);
    await send("沿用哪天的排期？");
    expect(followUp).toContain(latest);
    expect(summaryInputs).toHaveLength(1);
  }, 90_000,
);

async function fixture(withMemory = false) {
  const chats: string[] = [], summaries: string[] = [];
  let fail = false, sequence = 0;
  const { hub } = await createHubFixture({
    ...(!withMemory && { hubInit: { storage: new MemoryStorage() } }),
    scripted: { models: [{ id: "continuity", contextWindow: 64_000, maxTokens: 4096 }] },
    respond: (req, call) => {
      const input = req.messages.filter(m => m.role !== "system").map(m => contentText(m.content)).join("\n");
      if (JSON.stringify(req.messages[0]).includes(summaryMarker)) {
        summaries.push(input);
        if (fail) return textTurn("", { stopReason: "error", errorMessage: "context length exceeded" });
        // This mock cannot recover a lost decision. It can only copy facts in its input.
        return input.includes(latest) ? latest : "继续核对文案。";
      }
      if (call.role === "orchestrator") chats.push(input);
      return "已收到。";
    },
  });
  const cv = hub.rootConversation, ref = (await cv.agent(ctx)).model!;
  const config = { keepRecentTokens: 1_600, reserveTokens: 8_192, backgroundTokens: 36_000 };
  await cv.configure({ compaction: { modelOverrides: { [ref.provider + "/" + ref.modelId]: config } } }, ctx);
  const fill = (n = 6) => cv.commit(async tx => {
    for (let i = 0; i < n; ++i) {
      await tx.appendEntry(UserEntry, cv.id, { model: [{ role: "user", timestamp: ++sequence,
        content: "资料" + sequence + " " + "sample note ".repeat(800) }] });
    }
  }, ctx);
  async function send(text: string, status = "done") {
    const result = await sendAndWait(hub, text);
    expect(result.status).toBe(status);
    await cv.waitForIdle(ctx);
    await waitFor(async () => !(await hub.harness.snapshot(LiveDoc, cv.id, ctx))?.compactions?.length, 10_000);
    await cv.waitForIdle(ctx);
    return (await cv.context(ctx)).head;
  }
  return { hub, cv, send, fill, chats, summaries, setFailure: (value: boolean) => { fail = value; } };
}

it("keeps the correction, reference, number and open task through 20 installed automatic summaries", async () => {
  const f = await fixture();
  await f.send(obsolete);
  expect(await f.send(latest)).toBeUndefined();
  expect(f.chats.at(-1)).toContain(latest);
  const ids = new Set<number>();
  for (let i = 1; i <= 20; i++) {
    await f.fill();
    const head = await f.send("校对排版 " + i);
    expect(head && CompactionEntry.is(head) && head.data?.reason).toBe("threshold");
    ids.add(+head!.id);
    const installed = contentText(head!.model![0]!.content);
    expect(installed.split("<summary>")).toHaveLength(2);
    expect(installed.split("</summary>")).toHaveLength(2);
    expect(installed).toContain(latest);
    expect(installed).not.toContain(obsolete);
    expect(installed).not.toMatch(/Outstanding constraint|Emergency checkpoint|^\/summary/m);
    expect(f.summaries.at(-1)).toContain(latest);
    if (i > 1) expect(f.summaries.at(-1)).not.toContain(obsolete);
    if ([1, 3, 5, 20].includes(i)) {
      await f.send("沿用第 2 个，排期、预算和待办呢？");
      expect(f.chats.at(-1)).toContain(latest);
      expect(f.chats.at(-1)).not.toContain(obsolete);
    }
  }
  expect(ids.size).toBe(20);
  expect(f.summaries).toHaveLength(20);
  const raw = await f.cv.entries({ order: "ascending" }, 16, undefined, ctx);
  expect(raw.items.some(e => KuloUserEntry.is(e) && e.data.text === obsolete)).toBe(true);
  expect(raw.items.some(e => KuloUserEntry.is(e) && e.data.text === latest)).toBe(true);
  const state = await f.hub.harness.snapshot(TurnContextDoc, f.cv.id, ctx);
  expect(state?.summaries).toHaveLength(8);
  expect(JSON.stringify(state?.summaries)).not.toContain(latest);
}, 60_000);

it("keeps a good head on background failure, blocks an unsafe request and resumes from the original history", async () => {
  const f = await fixture();
  await f.send(latest);
  await f.fill();
  const original = await f.send("建立第一个检查点");
  expect(original?.kind).toBe(CompactionEntry.kind);
  f.setFailure(true);
  await f.fill();
  const count = f.summaries.length;
  expect((await f.send("继续核对"))?.id).toBe(original?.id);
  expect(f.summaries.length).toBeGreaterThan(count);
  expect(f.chats.at(-1)).toContain(latest);
  await f.fill(20);
  const before = f.chats.length;
  expect((await f.send("超限时保留这一句", "unanswered"))?.id).toBe(original?.id);
  expect(f.chats).toHaveLength(before);
  const retained = (await f.cv.context(ctx)).messages.map(m => contentText(m.content)).join("\n");
  expect(retained).toContain("超限时保留这一句");
  expect(retained).not.toContain("Emergency checkpoint");
  f.setFailure(false);
  const restored = await f.send("服务恢复，继续处理");
  expect(restored?.kind).toBe(CompactionEntry.kind);
  expect(restored?.id).not.toBe(original?.id);
  expect(f.chats.at(-1)).toContain(latest);
  expect(f.chats.at(-1)).toContain("超限时保留这一句");
});

it("uses only active, fully covered, authorized user decisions and never stores the injected quote", async () => {
  const f = await fixture(true);
  const { cv, hub } = f;
  const old = "我决定样稿颜色用玫瑰红。", current = "我决定样稿颜色改用松石蓝。";
  await f.send(old);
  await f.send(current);
  const users = (await cv.context(ctx)).entries.filter(KuloUserEntry.is);
  const decisions = users.map(e => verifyFlushExtraction({
    rawJson: JSON.stringify({ items: [{ category: "decision", summary: e.data.text, anchorEntryId: +e.id }] }),
    batch: [{ entryId: +e.id, text: e.data.text, role: "user", timestamp: Date.now(), charOffset: 0, isPartial: false }],
    conversationId: +cv.id, topicId: "root", redact: t => t,
  })[0]!);
  expect(decisions.map(d => d.evidenceLevel)).toEqual(["user_decision", "user_decision"]);
  await f.fill();
  const head = await f.send("新阶段");
  expect(head?.kind).toBe(CompactionEntry.kind);
  const covered = +head!.head! - 1;
  const updateCursor = (id: number) => cv.commit(async tx => {
    (await tx.doc(KuloWorkingMemoryDoc)).cursors[cv.id] = { lastFlushedEntryId: id, lastObservedCompactionHeadId: +head!.id };
  }, ctx);
  await cv.commit(async tx => {
    const doc = await tx.doc(KuloWorkingMemoryDoc);
    upsertWorkingMemoryRecord(doc, decisions[0]!);
    upsertWorkingMemoryRecord(doc, { ...decisions[1]!, supersedesId: decisions[0]!.id });
  }, ctx);
  await updateCursor(+users[0]!.id);
  await f.send("稍等一下");
  expect(f.chats.at(-1)).not.toContain(evidenceTag);
  await updateCursor(covered);
  await f.send("继续排版");
  const prompt = f.chats.at(-1)!;
  expect(prompt).toContain(evidenceTag);
  expect(prompt).toContain("user entry#" + users[1]!.id);
  expect(prompt).toContain(current);
  expect(prompt).not.toContain(old);
  expect(prompt.indexOf(current)).toBeLessThan(prompt.indexOf("新阶段"));
  expect(JSON.stringify(await hub.harness.snapshot(TurnContextDoc, cv.id, ctx))).not.toContain(current);
  expect(JSON.stringify((await cv.context(ctx)).messages)).not.toContain(evidenceTag);
  const history = hub.memoryRuntime.builtinMemory.history;
  await history.drain();
  expect((await history.search(+cv.id, { query: "松石蓝" })).matches.some(m => m.excerpt.includes(current))).toBe(true);
  await cv.commit(async tx => {
    const consent = (await tx.doc(BuiltinMemoryDoc)).historyConsent!;
    consent.grants[cv.id] = { floor: 0, through: 0, revision: 1, gaps: [[+users[1]!.id - 1, +users[1]!.id]] };
  }, ctx);
  await f.send("再检查一遍");
  expect(f.chats.at(-1)).not.toContain(evidenceTag);
  expect(f.chats.at(-1)).not.toContain(current);
  await f.fill();
  await f.send("重新整理");
  expect(f.summaries.at(-1)).not.toContain(evidenceTag);
  expect(f.summaries.at(-1)).not.toContain(current);
});

it("uses measured usage only for the same projection and caps output without reserving twice", () => {
  const { models, providerId, modelId } = createScriptedModels({ models: [{ id: "sample", contextWindow: 512_000, maxTokens: 64_000 }] });
  const model = models.getModel(providerId, modelId)!;
  const budget = computeContextThresholds(DEFAULT_COMPACTION_CONFIG, model);
  const user = (n: number): Message => ({ role: "user", content: "x".repeat(Math.floor(3.5 * n)), timestamp: 1 });
  const prefix = [user(800)];
  const answer = { ...textTurn("ok"), model: model.id, provider: model.provider, api: model.api };
  answer.usage = { ...answer.usage, input: 1000, output: 20, cacheRead: 70, cacheWrite: 10, totalTokens: 1100 };
  const proof = fingerprint({ messages: prefix });
  const tail = user(120);
  const fit = (messages: Message[]) => fitGenerationRequest(messages, model, budget, 2, 88_000, proof);
  expect(fit([...prefix, answer, tail])).toEqual({ input: 1_340, maxTokens: 64_000 });
  const changed = [user(100), answer, tail];
  expect(fit(changed).input).toBe(changed.reduce((n, m) => n + estimateMessageTokens(m), 0) * 2);
  expect(fit([...prefix, Object.assign({}, answer, { kuloAggregatedUsage: true }), tail]).input).not.toBe(1340);
  expect(fitGenerationRequest([user(budget.blocking)], model, budget, 1).maxTokens).toBeUndefined();
  expect(() => fitGenerationRequest([user(budget.blocking + 1)], model, budget, 1)).toThrow("context_length_exceeded");
  expect(() => fitGenerationRequest([user(budget.window)], model, { ...budget, enabled: false }, 1)).toThrow("context_length_exceeded");
  const small = computeContextThresholds(DEFAULT_COMPACTION_CONFIG, 8_000);
  const system: Message = { role: "system", content: "x".repeat(7_500 * 3.5), timestamp: 0 };
  const fitted = fitGenerationRequest([system, user(200)], model, small, 1);
  expect(fitted).toEqual({ input: 7700, maxTokens: 150 });
  expect(() => fitGenerationRequest([system, user(579)], model, small, 1)).toThrow("context_length_exceeded");
});

it("does not leak stale working-memory entries when direct proof recall runs before flush catches up", async () => {
  const f = await fixture(true);
  const { cv } = f;
  const old = "我决定展板材质改用松木。";
  const current = "我决定展板材质最终改用胡桃木，原因是防潮。";
  await f.send(old);
  await f.send(current);
  const users = (await cv.context(ctx)).entries.filter(KuloUserEntry.is);
  const staleDecision = verifyFlushExtraction({
    rawJson: JSON.stringify({ items: [{ category: "decision", summary: old, anchorEntryId: +users[0]!.id }] }),
    batch: [{ entryId: +users[0]!.id, text: old, role: "user", timestamp: Date.now(), charOffset: 0, isPartial: false }],
    conversationId: +cv.id, topicId: "root", redact: t => t,
  })[0]!;
  await f.fill();
  const head = await f.send("进入验收阶段");
  expect(head?.kind).toBe(CompactionEntry.kind);
  // Simulate an incomplete flush cursor holding only the superseded decision,
  // while proof.sourceIds only points to the newer authoritative turn.
  await cv.commit(async tx => {
    const wm = await tx.doc(KuloWorkingMemoryDoc);
    upsertWorkingMemoryRecord(wm, staleDecision);
    wm.cursors[cv.id] = { lastFlushedEntryId: +users[0]!.id, lastObservedCompactionHeadId: +head!.id };
    const tc = await tx.doc(TurnContextDoc, cv.id);
    if (tc.summaries?.[0]) tc.summaries[0].sourceIds = [+users[1]!.id];
  }, ctx);
  await f.send("展板材质最终为什么改成这个方案？当前决定是什么？");
  const prompt = f.chats.at(-1)!;
  expect(prompt).toContain(evidenceTag);
  expect(prompt).toContain(current);
  expect(prompt).not.toContain(old);
});

it("preserves compaction head on signed-thinking models after ephemeral history recall and still fails closed on revocation", async () => {
  const requests: Message[][] = [];
  let seq = 0, call = 0;
  const fp = fauxProvider({
    provider: "google-ai-ultra", api: "google-interactions",
    models: [{ id: "gemini-signed", reasoning: true, contextWindow: 64_000, maxTokens: 4_096 }],
  });
  fp.setResponses(Array.from({ length: 24 }, () => (req) => {
    call++;
    if (JSON.stringify(req.messages[0]).includes(summaryMarker)) {
      return {
        role: "assistant", api: "google-interactions", provider: "google-ai-ultra", model: "gemini-signed",
        timestamp: Date.now(), stopReason: "stop", responseId: "sum-" + call,
        content: [{ type: "text", text: "## Goal\n展览筹备。\n## Constraints & Preferences\n- 保持记录\n## Progress\n### Done\n- [x] 首批登记\n### In Progress\n- [ ] 核对\n### Blocked\n- (none)\n## Key Decisions\n- 展台背景方案已登记\n## Next Steps\n1. 继续核对\n## Critical Context\n- ZQ-904" }],
        usage: { input: 20_000, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 20_120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
    }
    requests.push(structuredClone(req.messages));
    return {
      role: "assistant", api: "google-interactions", provider: "google-ai-ultra", model: "gemini-signed",
      timestamp: Date.now(), stopReason: "stop", responseId: "ans-" + call,
      content: [
        { type: "thinking", thinking: "signed thought " + call, thinkingSignature: "c2ln" + call },
        { type: "text", text: "signed-reply-" + call },
      ],
      usage: { input: 10_000, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 10_040, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
  }));
  const models = createModels();
  models.setProvider(fp.provider);
  const { hub } = await createHubFixture({
    provider: "google-ai-ultra", modelId: "gemini-signed", models,
    config: { model: { thinkingLevel: "medium" } },
  });
  const cv = hub.rootConversation;
  await cv.configure({
    compaction: { modelOverrides: { "google-ai-ultra/gemini-signed": { keepRecentTokens: 1_600, reserveTokens: 8_192, backgroundTokens: 36_000 } } },
  }, ctx);
  const send = async (text: string) => {
    expect((await sendAndWait(hub, text)).status).toBe("done");
    await cv.waitForIdle(ctx);
    await waitFor(async () => !(await hub.harness.snapshot(LiveDoc, cv.id, ctx))?.compactions?.length, 10_000);
    await cv.waitForIdle(ctx);
    return cv.context(ctx);
  };
  await send("展台背景主色定在青瓷绿，编号 ZQ-904。");
  await cv.commit(async tx => {
    for (let i = 0; i < 8; i++) {
      await tx.appendEntry(UserEntry, cv.id, {
        model: [{ role: "user", timestamp: ++seq, content: "归档材料" + seq + " " + "field survey note ".repeat(700) }],
      });
    }
  }, ctx);
  const compacted = await send("整理当前批次");
  expect(compacted.head?.kind).toBe(CompactionEntry.kind);
  const headId = compacted.head!.id;
  await hub.memoryRuntime.builtinMemory.history.drain();

  // Turn N: triggers ephemeral <recalled_memory source="user_history"> quote + signed thinking reply.
  const recallTurn = await send("之前展台背景主色和编号 ZQ-904 是什么？");
  expect(recallTurn.head?.id).toBe(headId);
  const recallReq = requests.at(-1)!;
  expect(recallReq.some(m => m.role === "user" && contentText(m.content).includes('<recalled_memory source="user_history"'))).toBe(true);
  const recallReplyText = contentText(recallTurn.messages.findLast(m => m.role === "assistant")?.content);
  expect(recallReplyText).toMatch(/^signed-reply-\d+$/);

  // Turn N+1: must keep CompactionEntry head and history, strip Turn N's opaque thinking/signature, and not leak recalled text into TurnContextDoc.
  const followUp1 = await send("继续核对下一项");
  expect(followUp1.head?.kind).toBe(CompactionEntry.kind);
  expect(followUp1.head?.id).toBe(headId);
  const req1 = requests.at(-1)!;
  expect(req1.some(m => m.role === "user" && contentText(m.content).includes("<summary>"))).toBe(true);
  const strippedReply = req1.find(m => m.role === "assistant" && contentText(m.content) === recallReplyText);
  expect(strippedReply).toBeDefined();
  expect(strippedReply?.role === "assistant" && strippedReply.content.some(b => b.type === "thinking")).toBe(false);
  const tc1 = await hub.harness.snapshot(TurnContextDoc, cv.id, ctx);
  expect(JSON.stringify(tc1)).not.toContain("青瓷绿");
  expect(JSON.stringify(tc1)).not.toContain("user_history");
  const sessionAfterFirstStrip = (await hub.harness.snapshot(ProviderDoc, cv.id, ctx))?.sessionId;

  // Turn N+2: warm follow-up must keep the same compaction head and not rotate sessionId again.
  const followUp2 = await send("再确认一下");
  expect(followUp2.head?.id).toBe(headId);
  expect((await hub.harness.snapshot(ProviderDoc, cv.id, ctx))?.sessionId).toBe(sessionAfterFirstStrip);
  const req2 = requests.at(-1)!;
  const latestSigned = req2.findLast(m => m.role === "assistant");
  expect(latestSigned?.role === "assistant" && latestSigned.content.some(b => b.type === "thinking" && !!b.thinkingSignature)).toBe(true);

  // Turn N+3: real authority revocation must still fail closed with Handover and retire revoked data & signatures.
  await hub.personality.addForgottenTerm("ZQ-904");
  const afterRevoke = await send("继续");
  expect(afterRevoke.head?.kind).toBe("kulo.topic.handover");
  const req3Json = JSON.stringify(requests.at(-1)!);
  expect(req3Json).not.toContain("ZQ-904");
  expect(req3Json).not.toContain("青瓷绿");
  expect(req3Json).not.toContain("thinkingSignature");
});

it("injects query-matched <kulo_compacted_evidence> at the tail on signed-thinking models across multiple compactions and angle-bracket text", async () => {
  const requests: Message[][] = [];
  let seq = 0, call = 0;
  const fp = fauxProvider({
    provider: "google-ai-ultra", api: "google-interactions",
    models: [{ id: "gemini-carbon", reasoning: true, contextWindow: 64_000, maxTokens: 4_096 }],
  });
  fp.setResponses(Array.from({ length: 48 }, () => (req) => {
    call++;
    if (JSON.stringify(req.messages[0]).includes(summaryMarker)) {
      return {
        role: "assistant", api: "google-interactions", provider: "google-ai-ultra", model: "gemini-carbon",
        timestamp: Date.now(), stopReason: "stop", responseId: "sum-c-" + call,
        content: [{ type: "text", text: "## Goal\n展览排期与布展。\n## Constraints & Preferences\n- 按最新排期推进\n## Progress\n### Done\n- [x] 已更新排期\n### In Progress\n- [ ] 现场核对\n### Blocked\n- (none)\n## Key Decisions\n- 新排期定在 11 月 20 日；云屋用月白；铜片箱放东厢\n## Next Steps\n1. 收尾检查\n## Critical Context\n- (none)" }],
        usage: { input: 18_000, output: 110, cacheRead: 0, cacheWrite: 0, totalTokens: 18_110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
    }
    requests.push(structuredClone(req.messages));
    return {
      role: "assistant", api: "google-interactions", provider: "google-ai-ultra", model: "gemini-carbon",
      timestamp: Date.now(), stopReason: "stop", responseId: "ans-c-" + call,
      content: [
        { type: "thinking", thinking: "thought " + call, thinkingSignature: "c2ln" + call },
        { type: "text", text: "ack-" + call },
      ],
      usage: { input: 9_000, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 9_030, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
  }));
  const models = createModels();
  models.setProvider(fp.provider);
  const { hub } = await createHubFixture({
    provider: "google-ai-ultra", modelId: "gemini-carbon", models,
    config: { model: { thinkingLevel: "medium" } },
  });
  const cv = hub.rootConversation;
  await cv.configure({
    compaction: { modelOverrides: { "google-ai-ultra/gemini-carbon": { keepRecentTokens: 1_200, reserveTokens: 8_192, backgroundTokens: 36_000 } } },
  }, ctx);
  const send = async (text: string) => {
    expect((await sendAndWait(hub, text)).status).toBe("done");
    await cv.waitForIdle(ctx);
    await waitFor(async () => !(await hub.harness.snapshot(LiveDoc, cv.id, ctx))?.compactions?.length, 10_000);
    await cv.waitForIdle(ctx);
    return cv.context(ctx);
  };
  const pad = () => cv.commit(async tx => {
    for (let i = 0; i < 7; i++) {
      await tx.appendEntry(UserEntry, cv.id, {
        model: [{ role: "user", timestamp: ++seq, content: "巡检日志" + seq + " " + "inspection row ".repeat(600) }],
      });
    }
  }, ctx);

  // Early cancellation & two reasons (including `<` and `->` characters), followed by 9 unrelated newer decisions and 2 compactions.
  await send("11 月 6 日那场彻底取消，原因是户外排水检修。");
  await send("云屋选月白是为了避免与紫外线警告牌混淆 <UV-tag>。");
  await send("铜片箱不能放在通风口旁，因为铜片会发绿 -> 改放东厢。");
  for (let i = 1; i <= 9; i++) {
    await send(`我决定第 ${i} 号展柜预算定为 ${100 + i} 元，负责人改由组员${i}确认。`);
  }
  await pad();
  const c1 = await send("完成第一轮压缩");
  expect(c1.head?.kind).toBe(CompactionEntry.kind);
  await pad();
  const c2 = await send("完成第二轮压缩");
  expect(c2.head?.kind).toBe(CompactionEntry.kind);
  expect(c2.head!.id).toBeGreaterThan(c1.head!.id);
  const retainedTurn = await send("建立带签名保留轮");
  const retainedReplyText = contentText(retainedTurn.messages.findLast(m => m.role === "assistant")?.content);

  // Ask compound historical question about the early cancellation and two reasons.
  const question = "最早那场还要办吗？云屋当时为什么选月白？铜片箱为什么不能放在通风口旁？";
  const afterAsk = await send(question);
  expect(afterAsk.head?.id).toBe(c2.head!.id);
  const askReq = requests.at(-1)!;
  const evIdx = askReq.findIndex(m => m.role === "user" && contentText(m.content).includes(evidenceTag));
  expect(evIdx).toBeGreaterThan(0);
  const retainedIdx = askReq.findIndex(m => m.role === "assistant" && contentText(m.content) === retainedReplyText);
  // Tail injection: evidence sits AFTER the retained signed assistant reply so its prefix signature remains intact!
  expect(retainedIdx).toBeGreaterThan(0);
  expect(evIdx).toBeGreaterThan(retainedIdx);
  const retainedMsg = askReq[retainedIdx]!;
  expect(retainedMsg.role === "assistant" && retainedMsg.content.some(b => b.type === "thinking" && !!b.thinkingSignature)).toBe(true);

  const evText = contentText(askReq[evIdx]!.content);
  expect(evText).toContain("11 月 6 日那场彻底取消");
  expect(evText).toContain("紫外线警告牌");
  expect(evText).toContain("‹UV-tag›");
  expect(evText).toContain("铜片会发绿 -› 改放东厢");

  // Warm follow-up preserves the compaction head and strips only the ephemeral turn's signature.
  const follow = await send("继续做收尾核对");
  expect(follow.head?.id).toBe(c2.head!.id);
});
