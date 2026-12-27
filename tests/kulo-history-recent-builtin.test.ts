import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import type { MemoryHistoryResult } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { createHistoryToolsExtension } from "../packages/hub/src/tools-history.js";
import { createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";

describe("Built-in conversation history routing", () => {
  it("skips automatic evidence for capability questions but keeps explicit follow-ups", async () => {
    const { hub } = await createHubFixture({ orchestrator: ["可以查已授权的历史。", "我会核对时间。"] });
    const lookup = vi.spyOn(hub.memoryRuntime.builtinMemory.history, "evidence");
    await sendAndWait(hub, "你能读取我们的聊天记录吗？");
    expect(lookup).not.toHaveBeenCalled();
    await sendAndWait(hub, "你能读取我们的聊天记录吗？上次会议是几点？");
    expect(lookup).toHaveBeenCalled();
  });

  it("reads the previous exchange without a keyword or the current question, then opens its citation", async () => {
    let page: MemoryHistoryResult | undefined, original: { text: string } | undefined;
    const read = "kulo_history_read";
    const { hub } = await createHubFixture({ orchestrator: [
      "记下了。",
      toolTurn(read, { recent: 8 }),
      ctx => {
        page = JSON.parse(toolResultText(toolResults(ctx, read).at(-1)));
        return toolTurn(read, { ref: page?.matches?.[0]?.ref });
      },
      ctx => {
        original = JSON.parse(toolResultText(toolResults(ctx, read).at(-1)));
        return "聊过旅行预算。";
      },
    ] });
    const text = "这次旅行预算是 1800 元。";
    await sendAndWait(hub, text);
    await waitForTopicSettled(hub);
    await hub.memoryRuntime.builtinMemory.history.drain();
    await sendAndWait(hub, "我们最近聊了什么？");
    expect(page?.matches?.map(m => m.excerpt)).toEqual([text, "记下了。"]);
    expect(page?.coverage.scope).toBe("conversation");
    expect(original?.text).toBe(text);
  });

  it("keeps targeted search nonblank and recent reads bounded, standalone and tied to a live run", async () => {
    const resolve = vi.fn(() => { throw new Error("unexpected history access"); });
    const extension = createHistoryToolsExtension(resolve, resolve);
    const search = compile(extension.tools!.find(t => t.name === "kulo_history_search")!.parameters).check;
    const read = extension.tools!.find(t => t.name === "kulo_history_read")!;
    const valid = compile(read.parameters).check;
    expect(search({ query: "预算", limit: 20 })).toBe(true);
    for (const input of [{}, { query: "   " }, { query: "预算", limit: 21 }]) expect(search(input)).toBe(false);
    for (const recent of [1, 8, 20]) expect(valid({ recent })).toBe(true);
    for (const recent of [0, 21, 1.5, "8"]) expect(valid({ recent })).toBe(false);
    const api = (settings = false, first?: number) => ({
      conversationId: ROOT_CONVERSATION_ID,
      snapshot: async (doc: unknown) => doc === LiveDoc ? { run: { first } }
        : doc === SettingsAssistantDoc && settings ? { conversationId: Number(ROOT_CONVERSATION_ID) } : undefined,
    }) as never;
    for (const extra of [{ ref: "ref" }, { entry_id: 1 }, { conversation_id: 1 }, { offset: 0 }, { limit: 3 }]) {
      const result = await read.execute({ recent: 8, ...extra } as never, api(false, 12), BG);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.output)).toContain("invalid_memory_history");
    }
    for (const caller of [api(), api(true, 12)]) {
      expect((await read.execute({ recent: 8 } as never, caller, BG)).isError).toBe(true);
    }
    const legacy = createHistoryToolsExtension(resolve).tools!.find(t => t.name === "kulo_history_read")!;
    expect((await legacy.execute({ recent: 8 } as never, api(false, 12), BG)).isError).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each(["en", "zh-CN"] as const)("guides capability, recap and subject questions according to consent (%s)", async lang => {
    const sections = createOrchestratorSections({
      getIdentityDir: () => "", getLanguage: () => lang, getEnvs: () => [],
      getBuiltinMemoryState: () => ({ active: true, sharedActive: true }),
    });
    const guide = sections.find(s => s.key === "kulo_memory")!;
    const render = (disabled?: boolean, settings = false) => guide.render({
      conversationId: ROOT_CONVERSATION_ID,
      read: { snapshot: async (doc: unknown) => {
        if (doc === SettingsAssistantDoc && settings) return { conversationId: Number(ROOT_CONVERSATION_ID) };
        if (doc === BuiltinMemoryDoc && disabled !== undefined) return { enabled: true, historyConsent: { disabled } };
      } },
    } as never, BG);
    const on = await render(false);
    expect(on).toMatch(/capabilit|能力/i);
    expect(on).toContain("kulo_history_read(recent=8)");
    expect(on).toContain("query");
    const off = await render(true);
    expect(off).toMatch(/History search is off|历史检索关闭/);
    expect(off).not.toMatch(/kulo_history_(search|read)/);
    expect(off).toContain("kulo_memory_recall");
    expect(await render()).toMatch(/History status unknown|历史检索状态未知/);
    expect(await render(false, true)).toBeUndefined();
  });
});
