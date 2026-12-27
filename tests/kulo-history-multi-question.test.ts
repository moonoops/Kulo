import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { compactionIntent, historyQuestions } from "../packages/hub/src/history-questions.js";
import type { RawRagHistoryCandidateInput } from "../packages/hub/src/rawrag-service.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";

async function setup() {
  const { hub } = await createHubFixture();
  const root = +hub.rootConversation.id, history = hub.memoryRuntime.builtinMemory.history;
  let now = Date.now();
  const append = (text: string, cid = root, assistant?: string, hidden = false) => hub.harness.commit(async tx => {
    const createdAt = ++now;
    const entry = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
      data: { kuloContentVersion: 1, text, createdAt, attachments: [], projectScope: null, ...(hidden && { privateContext: true }) },
      model: [{ role: "user", content: text, timestamp: createdAt }],
    });
    if (assistant) await tx.appendEntry(cid as ConversationId, { kind: AssistantEntry.kind, model: [textTurn(assistant)] });
    return +entry.id;
  }, BG);
  const ask = async (raw: string, visible: number[] = [], expired = () => false) => {
    const entry = await append(raw);
    return history.evidence(root, entry, raw, expired, BG, new Set([entry, ...visible]));
  };
  return { hub, root, history, append, ask };
}

const intro = "只根据本次会话整理当前的交接清单，按次序核实。" +
  Array.from({ length: 35 }, (_, i) => "第" + i + "处需要几张桌子、谁来布置").join("，") + "。";
const checklist = intro + "北区印章当时为什么选石墨？南区印章选珊瑚的原因呢？展架不能靠暖气的理由是什么？";

it("finds multiple distinct reasons late in a long checklist without crossing conversations or quoting generated answers", async () => {
  const { hub, history, root, append, ask } = await setup();
  const seals = "北区印章选石墨，原因是和银卡反差大。南区印章用珊瑚，原因是疏散牌已经用了蓝色。";
  const racks = "不要把展架放在暖气旁，木板遇热会开裂。";
  await append(seals, root, "展架不能靠暖气的理由是助理猜测会冒烟。");
  await append(racks);
  const other = await hub.createTopic("别处");
  await append("北区印章当时为什么选石墨？原因是其他项目另有要求。", other.conversationId);
  const visible = await append("南区印章选珊瑚的原因是这条已在原文窗口。");
  await append("展架不能靠暖气的理由是私密决定。", root, undefined, true);
  await history.drain();
  const related = vi.spyOn(history.index, "related");
  const evidence = await ask(checklist, [visible]);
  expect(evidence).toContain(seals);
  expect(evidence).toContain(racks);
  expect(evidence?.split(seals)).toHaveLength(2);
  expect(evidence).not.toMatch(/其他项目|私密决定|已在原文|助理猜测/);
  expect(evidence!.length).toBeLessThanOrEqual(800);
  expect(related.mock.calls.length).toBeLessThanOrEqual(5);
  const ref = evidence!.match(/#kulo-source-([a-f0-9]{40})/)![1]!;
  const page = await history.read(root, { ref });
  expect(page.role).toBe("user");
  expect(page.nextContext).toBeUndefined();
  await history.setEnabled(false, (await history.options()).revision);
  await expect(history.read(root, { ref })).rejects.toMatchObject({ status: 403 });
  expect(await ask(checklist)).toBeUndefined();
});

it("uses the latest matching cancellation and conditional decision with no extra semantic requests", async () => {
  const { history, append, ask } = await setup();
  await append("西门游园会原来约在周末。");
  await append("西门游园会彻底取消，后来改成室内展。旧约失效。");
  await append("临时摆渡车发车的条件是积水超过脚踝。");
  await history.drain();
  const enhanceHistoryHits = vi.fn(async () => []);
  history.setRawRag({ isEnabled: () => true, scheduleIndexing: () => {}, enhanceHistoryHits });
  const text = await ask(intro + "最早的西门游园会取消了吗？临时摆渡车的发车条件是什么？");
  expect(text).toContain("旧约失效");
  expect(text).toContain("积水超过脚踝");
  expect(enhanceHistoryHits).not.toHaveBeenCalled();
});

it("does no supplemental work for chat, ordinary single questions, declined history, or an expired lookup", async () => {
  const { history, ask } = await setup();
  const lookup = vi.spyOn(history.index, "related");
  expect(await ask("收到，谢谢")).toBeUndefined();
  expect(await ask(checklist, [], () => true)).toBeUndefined();
  expect(await ask("不要翻历史记录，" + checklist)).toBeUndefined();
  expect(await ask("别查历史，之前的游园会取消了吗？当时为什么换了展架？")).toBeUndefined();
  expect(await ask("Do not use my chat history. Why did we choose saffron? Was the tour cancelled?")).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  await ask("当时为什么换了展架？");
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("distinguishes declining history from a local-only request and avoids broadening non-questions", () => {
  expect(compactionIntent("不用联网或调用工具，之前为什么取消培训？取代它的条件是什么？"))
    .toMatchObject({ declined: false, cause: true, change: true, question: true, condition: true, past: true });
  expect(compactionIntent("别看之前的消息，只用我这次给的信息").declined).toBe(true);
  expect(compactionIntent("不要查资料，只根据当前对话，最早那场还要办吗？")).toMatchObject({ declined: false, change: true });
  expect(compactionIntent("Don't browse or use tools. Why did we change rooms?")).toMatchObject({ declined: false, cause: true, change: true });
  expect(historyQuestions("这次取消会议，原因是天气不好。")).toBeUndefined();
  expect(historyQuestions("之前为什么改了会址？")).toBeUndefined();
  expect(historyQuestions("谢谢。好呀。继续。现在几点？")).toBeUndefined();
});

it("does not mistake a shared verb for the requested subject or return a visible or newer turn", async () => {
  const { history, append, root } = await setup();
  await append("采风日期改到这个周末。");
  const visible = await append("小班讲座改到下个月。");
  const raw = "之前小班讲座改到哪一天？小班讲座取消的条件呢？";
  const target = await append(raw);
  await append("小班讲座改到下周三，赶不上就取消。");
  await history.drain();
  expect(await history.evidence(root, target, raw, () => false, BG, new Set([visible, target]))).toBeUndefined();
});

it("filters a semantic window to authorized user messages and reuses it when it covers the questions", async () => {
  const { history, append, ask } = await setup();
  const source = await append("We chose poplar because the school needed a darker finish. The patio concert was cancelled after the storm.");
  await history.drain();
  const rerank = vi.fn(async (request: RawRagHistoryCandidateInput) => {
    expect(request.role).toBe("user");
    expect(request.sources).toHaveLength(1);
    return request.ftsHits.filter(m => m.eid === source).map(m => ({ ...m, position: 0, semantic: true }));
  });
  history.setRawRag({ isEnabled: () => true, scheduleIndexing: () => {}, enhanceHistoryHits: rerank });
  const lookup = vi.spyOn(history.index, "related");
  const frame = await ask("Why did we choose poplar? Was the patio concert cancelled?");
  expect(frame).toContain("darker finish");
  expect(frame).toContain("after the storm");
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(rerank).toHaveBeenCalledTimes(1);
});

it("decomposes compound historical questions even when visibleEntryIds is omitted (external ACP Main Brain recall path)", async () => {
  const { history, root, append } = await setup();
  await append("云屋选月白是为了避免与紫外线警告牌混淆。");
  await append("铜片箱不能放在通风口旁，因为铜片会发绿。");
  await history.drain();
  const q = intro + "云屋当时为什么选月白？铜片箱为什么不能放在通风口旁？";
  const target = await append(q);
  const evidence = await history.evidence(root, target, q, () => false, BG, undefined);
  expect(evidence).toContain("紫外线警告牌");
  expect(evidence).toContain("铜片会发绿");
});
