import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import type { MemoryHistoryResult } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { MAIN_BRAIN_MCP_TOOLS, startMainBrainMcp, validateMainBrainToolArguments, type MainBrainMcpInvocation } from "../packages/env/src/loopback-mcp-server.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createMainBrainMemoryBridge } from "../packages/hub/src/main-brain-memory-bridge.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import { buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { classifyToolAction } from "../packages/hub/src/tool-surface.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { registerCleanup } from "./helpers/temp-env.js";

const name = "kulo_memory";
const action = "history_recent";
const missingQuery = { action: "history_search", limit: 10, sort: "chronological" };
const valid = (args: unknown) => validateMainBrainToolArguments(name, args);

async function fixture() {
  const { hub } = await createHubFixture();
  const memory = hub.memoryRuntime.builtinMemory, history = memory.history;
  const cid = hub.rootConversation.id, other = await hub.createTopic("Unrelated");
  const request = await hub.harness.commit(async tx => {
    const append = (text: string, id: ConversationId = cid, excludeFromMemory = false) =>
      tx.appendEntry(KuloUserEntry, id, {
        data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: 100, excludeFromMemory },
        model: [{ role: "user", content: text, timestamp: 100 }],
      });
    await append("Oldest message");
    await append("Confirm the meeting time. " + "A long message. ".repeat(140));
    await tx.appendEntry(defineEntry<JsonObject>(AssistantEntry.kind), cid, {
      data: {}, model: [{ ...textTurn("Tuesday at noon."), timestamp: 100 }],
    });
    await append("Omitted turn", cid, true);
    await append("Other chat", other.conversationId as ConversationId);
    // Call storage alone does not grant permission to index the transcript.
    await tx.appendEntry(VoiceTranscriptEntry, cid, {
      data: { callId: "video", role: "user", text: "Private transcript", createdAt: 110, projectScope: null },
      model: [{ role: "user", content: "Private transcript", timestamp: 110 }],
    });
    const first = await tx.appendEntry(defineEntry<JsonObject>("kulo.voice.delegation"), cid, {
      data: { rawUserText: "What were we discussing?", projectScope: null },
      model: [{ role: "user", content: "What were we discussing?", timestamp: 120 }],
    });
    await append("Second input in the same request");
    return +first.id;
  }, BG);
  await history.drain();
  const bridge = createMainBrainMemoryBridge({ harness: hub.harness, builtinMemory: memory, history: hub.history, authorizedHistory: history });
  const assertScope = vi.fn(async () => {});
  const dispatch = createMainBrainMcpDispatcher({
    authorizeToolCall: () => ({ conversationId: +cid, topicId: "root", envId: "local", scopedTools: [name],
      inputEntryIds: [request + 1, request], markPrivateHealth: () => {}, assertScope }),
    dispatchTicketForModel: async () => { throw new Error("unexpected"); },
    stopTicket: async () => { throw new Error("unexpected"); },
    listTickets: async () => ({ tickets: [] }), ...bridge, redact: s => s,
  });
  const context = { runId: "run", taskId: "chat", runEpoch: 1, cwd: "/tmp", conversationId: +cid, turnToken: "turn" };
  const call = (args: Record<string, unknown>) => dispatch({
    ...context, scopeKind: "main", name, envId: "local", allowSubagents: false, args,
  }) as Promise<MemoryHistoryResult>;
  return { history, cid: +cid, request, call, assertScope, dispatch, context };
}

describe("Main brain memory access", () => {
  it("advertises distinct paths for capability, recap and targeted search in both languages", () => {
    const tool = MAIN_BRAIN_MCP_TOOLS.find(t => t.name === name)!;
    expect(tool.description).toContain("history_recent");
    expect(tool.description).toMatch(/history_search\(query/);
    expect(tool.inputSchema.properties!.action!.enum).toContain(action);
    expect(tool.inputSchema.properties!.limit).toMatchObject({ minimum: 1, maximum: 20 });
    expect(tool.inputSchema.if?.properties.action.const).toBe("history_search");
    expect(tool.inputSchema.then?.required).toEqual(["query"]);
    expect(new RegExp(tool.inputSchema.then!.properties.query.pattern).test("   ")).toBe(false);
    expect(tool.description).toContain("history_recent(limit?) no scope");
    expect(tool.inputSchema.else).toMatchObject({
      if: { properties: { action: { const: "history_recent" } } },
      then: { propertyNames: { enum: ["action", "limit"] } },
    });
    expect(classifyToolAction({ name, args: { action } }).category).toBe("read");
    for (const language of ["zh", "en"]) for (const scoped of [false, true]) {
      const options = { agentName: "Kulo", language, kind: "antigravity" as const, scoped, enabledMcpTools: [name] };
      const prompt = buildMainBrainStaticPrompt(options);
      expect(prompt).toContain("history_search(query");
      expect(prompt).toMatch(/history_recent\(limit=8\)( without scope|，不传 scope)/);
      if (scoped) expect(prompt).toMatch(/Only history_search takes scope here|仅 history_search 在群聊和事项传 scope=conversation/);
      expect(prompt).toMatch(/能力|capabilit/i);
      const disabled = buildMainBrainStaticPrompt({ ...options, historyEnabled: false });
      expect(disabled).toMatch(/历史检索关闭|History search is off/);
      expect(disabled).not.toMatch(/history_search|history_recent|history_read/);
      if (scoped) expect(disabled).not.toContain("recall(");
    }
  });

  it("reports a missing index without guessing keywords, and uses eight messages by default", async () => {
    const { hub } = await createHubFixture();
    const history = hub.memoryRuntime.builtinMemory.history;
    const cid = hub.rootConversation.id;
    const request = await hub.harness.commit(async tx => {
      const append = (text: string, at: number) => tx.appendEntry(KuloUserEntry, cid, {
        data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: at },
        model: [{ role: "user", content: text, timestamp: at }],
      });
      for (let i = 1; i <= 10; i++) await append("Message " + i, i);
      return +(await append("Recap this conversation", 11)).id;
    }, BG);
    await history.drain();
    const search = vi.spyOn(history, "search");
    const index = vi.spyOn(history.index, "recent").mockReturnValueOnce({ hits: [], last: undefined });
    const cold = await history.recent(+cid, request);
    expect(cold.coverage).toMatchObject({ pending: true, indexed: 0 });
    expect(cold.matches).toEqual([]);
    expect(cold.hint).toContain("尚未索引");
    const ready = await history.recent(+cid, request);
    expect(ready.coverage).toMatchObject({ pending: false, indexed: 1 });
    expect(ready.matches.map(m => m.excerpt)).toEqual(Array.from({ length: 8 }, (_, i) => "Message " + (i + 3)));
    expect(index).toHaveBeenCalledTimes(2);
    expect(search).not.toHaveBeenCalled();
  });

  it("refuses a missing keyword locally, then explicitly recaps this chat in one MCP call", async () => {
    const { history, dispatch, context, cid } = await fixture();
    const handler = vi.fn((inv: MainBrainMcpInvocation) => dispatch({ ...inv, envId: "local" }));
    const mcp = await startMainBrainMcp({ ...context, handler });
    registerCleanup(() => mcp.close());
    const invoke = async (args: Record<string, unknown>) => {
      const r = await callMcpJsonRpc(mcp.server.url, mcp.server.headers[0]!.value,
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return r.body.result as { isError?: boolean; content: { text: string }[] };
    };
    const rejected = await invoke(missingQuery);
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0]!.text).toMatch(/query.*history_recent/);
    expect(handler).not.toHaveBeenCalled();
    const reply = await invoke({ action, limit: 2 });
    expect(reply.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledTimes(1);
    const page = JSON.parse(reply.content[0]!.text) as MemoryHistoryResult;
    expect(page.matches.map(m => m.role)).toEqual(["user", "assistant"]);
    const [first, last] = page.matches;
    expect(first!.excerpt).toMatch(/^Confirm the meeting time/);
    expect(first!.excerpt.length).toBeLessThan(first!.totalLength);
    expect(last!.excerpt).toBe("Tuesday at noon.");
    expect(JSON.stringify(page)).not.toMatch(/Other chat|Omitted turn|Oldest message|Private transcript|were we discussing|Second input/);
    expect((await history.read(cid, { ref: first!.ref })).text.length).toBe(first!.totalLength);
    await history.setEnabled(false, (await history.options()).revision);
    await expect(history.read(cid, { ref: first!.ref })).rejects.toMatchObject({ status: 403 });
    expect((await invoke({ action })).isError).toBe(true);
  });

  it("rejects mixed actions, forged boundaries and broad scopes at both boundaries", async () => {
    const { call, assertScope } = await fixture();
    for (const extra of [{ limit: 0 }, { limit: 21 }, { limit: 2.5 }, { query: "x" }, { sort: "chronological" },
      { role: "user" }, { scope: "personal" }, { cursor: "c" }, { inputEntryIds: [123] }, { ref: "a".repeat(40) }]) {
      expect(valid({ action, ...extra })).toBe(false);
      await expect(call({ action, ...extra })).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    }
    expect(valid({ action })).toBe(true);
    expect(valid(missingQuery)).toBe(false);
    expect(valid({ ...missingQuery, query: "会议" })).toBe(true);
    await expect(call(missingQuery)).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    assertScope.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("revoked during lookup"));
    await expect(call({ action })).rejects.toThrow("revoked during lookup");
  });
});
