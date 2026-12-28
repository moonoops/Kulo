import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTO_RECALL_MS, RAW_RAG_AUTO_RECALL_MS, autoRecallPlan } from "../packages/hub/src/auto-recall-budget.js";
import type { BuiltinMemoryRecallHit } from "../packages/hub/src/builtin-memory-store.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createMainBrainAutoRecall, type MainBrainAutoRecallDeps } from "../packages/hub/src/main-brain-auto-recall.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { createHubFixture, contentText, sendAndWait } from "./helpers/hub-harness.js";

afterEach(() => { vi.useRealTimers(); });

const ordinary = "Summarize the Cedar Beacon deployment checklist.";
const memory = "Cedar Beacon deployment checklist requires a green health check.";
const recalled = { id: "m", mergedIds: ["m"], content: memory, updatedAt: 1 } as BuiltinMemoryRecallHit;
function acpHarness(snapshot: (doc: unknown) => Promise<undefined> = async () => undefined) {
  return {
    snapshot, conversation: async () => ({
      entries: async ({ minEntryId }: { minEntryId: number }) => ({
        items: [{ kind: KuloUserEntry.kind, id: minEntryId, data: { text: ordinary } }],
      }),
    }),
  } as unknown as MainBrainAutoRecallDeps["harness"];
}
const turn = (id: number) => ({ topicId: "root", conversationId: 1, inputEntryIds: [id] });

describe("Memory deadlines on interactive chat", () => {
  it("uses a short ordinary budget and reserves semantic recall for personal or historical context", () => {
    expect(autoRecallPlan(ordinary, true)).toMatchObject({ semantic: false, totalBudget: AUTO_RECALL_MS });
    expect(autoRecallPlan("How does Python code formatting work?", true).semantic).toBe(false);
    expect(autoRecallPlan("可以帮我把这段话翻译成英语吗？", true).totalBudget).toBe(AUTO_RECALL_MS);
    expect(autoRecallPlan("Could you help me format this paragraph?", true).semantic).toBe(false);
    expect(autoRecallPlan("我上次把证书放在哪儿了？", true)).toMatchObject({ semantic: true, totalBudget: RAW_RAG_AUTO_RECALL_MS });
    expect(autoRecallPlan("Can you suggest accessories for my photography setup?", true).semantic).toBe(true);
    expect(autoRecallPlan("我上次把证书放在哪儿了？", false).totalBudget).toBe(AUTO_RECALL_MS);
  });

  it("keeps fast lexical matches while a stalled reranker and history lookup cannot delay chat or inject late text", async () => {
    const prompts: string[] = [];
    const { hub } = await createHubFixture({ orchestrator: ctx => {
      prompts.push(ctx.messages.filter(m => m.role === "user").map(m => contentText(m.content)).join("\n"));
      return "Done.";
    } });
    const bm = hub.memoryRuntime.builtinMemory;
    await bm.store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "flush", sourceId: "budget",
      evidenceLevel: "user_decision", category: "fact", durability: "permanent", content: memory, now: Date.now(),
    });
    const quote = Promise.withResolvers<string>();
    const rerank = Promise.withResolvers<BuiltinMemoryRecallHit[]>();
    bm.history.evidence = vi.fn().mockReturnValueOnce(quote.promise).mockResolvedValue(undefined);
    bm.rawRag.isEnabled = () => true;
    bm.rawRag.embedQueryForRecall = vi.fn().mockResolvedValue(undefined);
    bm.rawRag.rerankMemoryHits = vi.fn().mockReturnValueOnce(rerank.promise).mockResolvedValue([]);
    await sendAndWait(hub, ordinary);
    expect(prompts[0]).toContain(memory);
    expect(bm.rawRag.embedQueryForRecall).not.toHaveBeenCalled();
    expect(bm.rawRag.rerankMemoryHits).toHaveBeenCalledTimes(1);
    quote.resolve("Late private evidence");
    rerank.resolve([{ ...recalled, content: "Late reranking result" }]);
    await sendAndWait(hub, "Explain this in three lines.");
    expect(prompts.at(-1)).not.toMatch(/Late private evidence|Late reranking result/);
  });

  it("caps automatic ACP retrieval at one ordinary budget even when semantic search is enabled", async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<BuiltinMemoryRecallHit[]>();
    const lookup = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([recalled]);
    const recall = createMainBrainAutoRecall({
      harness: acpHarness(),
      builtinMemory: { isEffectiveActive: () => true, recallForTool: lookup, rawRag: { isEnabled: () => true } },
    });
    const first = recall(turn(1));
    await vi.advanceTimersByTimeAsync(AUTO_RECALL_MS);
    expect(await first).toBeUndefined();
    expect(lookup.mock.calls[0]![0]).toMatchObject({ embedTimeoutMs: 0, rerankTimeoutMs: 0 });
    pending.resolve([recalled]);
    expect(await recall(turn(2))).toContain(memory);
  });

  it("keeps a timely ACP text match when a parallel history preview stalls", async () => {
    vi.useFakeTimers();
    const recall = createMainBrainAutoRecall({
      harness: acpHarness(),
      builtinMemory: {
        isEffectiveActive: () => true, rawRag: { isEnabled: () => true },
        history: { evidence: async () => new Promise(() => {}) },
        recallForTool: async () => [recalled],
      },
    });
    const pending = recall({ ...turn(1), visibleEntryIds: new Set([1]) });
    await vi.advanceTimersByTimeAsync(AUTO_RECALL_MS);
    expect(await pending).toContain(memory);
  });

  it("does not deduplicate against an undelivered result when scope revalidation finishes late", async () => {
    vi.useFakeTimers();
    const delayed = Promise.withResolvers<undefined>();
    let fetched = false;
    const harness = acpHarness(async doc => {
      if (fetched && doc === BuiltinMemoryDoc) {
        fetched = false;
        return delayed.promise;
      }
    });
    const recall = createMainBrainAutoRecall({
      harness, builtinMemory: { isEffectiveActive: () => true, recallForTool: async () => {
        fetched = true;
        return [recalled];
      } },
    });
    const first = recall(turn(1));
    await vi.advanceTimersByTimeAsync(AUTO_RECALL_MS);
    expect(await first).toBeUndefined();
    delayed.resolve(undefined);
    await vi.advanceTimersByTimeAsync(1);
    expect(await recall(turn(2))).toContain(memory);
    expect(await recall(turn(3))).toBeUndefined();
  });
});
