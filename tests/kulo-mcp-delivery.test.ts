import { describe, expect, it, vi } from "vitest";
import { MCP_TEXT_MAX_BYTES } from "@kulo/protocol";
import { knownMcpClient, launchMcpClient, McpDelivery } from "../packages/env/src/mcp-delivery.js";
import { startExternalAgentMcp, startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { fitToolReply } from "../packages/env/src/mcp-result.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const tool = "kulo_tool_output_read", max = MCP_TEXT_MAX_BYTES;
const block = (text: string) => ({ type: "text", text });
const bytes = (o: unknown) => Buffer.byteLength(JSON.stringify(o));
const args = { tool_call_id: "sample" };

async function open(delivery?: McpDelivery, worker = false) {
  const handler = vi.fn(async (_inv: { inlineTextBytes?: number }): Promise<unknown> => ({ ok: true }));
  const options = { delivery, handler, runId: "run", runEpoch: 1, taskId: "task", cwd: useTempDir() };
  const svc = worker
    ? await startExternalAgentMcp({ ...options, enabledTools: [tool, "kulo_task_report"], allowSubagents: false })
    : await startMainBrainMcp({ ...options, conversationId: 1, turnToken: "test", enabledTools: [tool, "kulo_watch"] });
  registerCleanup(() => svc.close());
  let count = 0;
  const rpc = async (method: string, params: unknown, session?: string) => {
    const res = await fetch(svc.server.url, {
      method: "POST", headers: { "content-type": "application/json", authorization: svc.server.headers[0]!.value,
        ...(session && { "mcp-session-id": session }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++count, method, params }),
    });
    const data = (res.ok ? await res.json() : {}) as { result: { content: { type: string; text: string }[]; tools: {name: string; _meta?: unknown}[] } };
    return { ...data.result, session: res.headers.get("mcp-session-id")!, status: res.status };
  };
  const init = async (maxBytes: number) => (await rpc("initialize", {
    capabilities: { experimental: { "io.kulo/inlineText": { maxBytes } } },
  })).session;
  const call = (session?: string) => rpc("tools/call", { name: tool, arguments: { ...args, start_line: count + 1 } }, session);
  return { svc, rpc, handler, init, call };
}

describe("managed MCP output delivery", () => {
  it("identifies exact client versions, failing closed on a changed executable", async () => {
    for (const [kind, version] of [["antigravity", "1.6.7"], ["claude-code", "2.1.358 (Claude Code)"],
      ["codex", "codex-cli 0.180.0"], ["pi", "1.12.0"]] as const) {
      expect(knownMcpClient({ kind, version })).toBe(kind);
      expect(knownMcpClient({ kind, version: version + "-preview" })).toBeUndefined();
      expect(knownMcpClient({ kind })).toBeUndefined();
    }
    expect(knownMcpClient({ kind: "acp", version: "1.6.7" })).toBeUndefined();
    expect(await launchMcpClient({
      operation: "run", binding: { kind: "antigravity", version: "1.6.7", envId: "lab" }, taskId: "task", runEpoch: 1,
      requestId: "lab", prompt: "lab", cwd: useTempDir(), readOnly: true, allowSubagents: false, timeoutMs: 1000,
    }, process.execPath)).toBeUndefined();
  });

  it.each([true, false])("caps a declaration and ignores forged session IDs (worker=%s)", async worker => {
    const { init, call, handler, rpc } = await open(new McpDelivery("claude-code"), worker);
    const list = (await rpc("tools/list", {})).tools;
    expect(list.filter(t => t._meta)).toMatchObject([{ name: tool, _meta: { "anthropic/maxResultSizeChars": max } }]);
    await call();
    const a = await init(11777);
    await call();
    const b = await init(3 * max);
    await call(a);
    await call(b);
    await call();
    expect((await call("forged")).status).toBe(404);
    expect(handler.mock.calls.map(([i]) => i.inlineTextBytes)).toEqual([max, 11777, 11777, max, 8192]);
    const old = await open(undefined, worker);
    await old.call();
    expect(old.handler.mock.calls[0]![0].inlineTextBytes).toBe(8192);
    expect((await old.rpc("tools/list", {})).tools.every(t => !t._meta)).toBe(true);
  });

  it.each(["claude-code", "codex", "pi", "antigravity"] as const)("fits exact wire bytes and returns a precise nextOffset for %s", async client => {
    const delivery = new McpDelivery(client);
    const witness = vi.fn();
    if (client === "pi") delivery.onPiText = witness;
    const cap = client === "antigravity" ? 10240 : max; // worker with no private hook
    const { handler, call } = await open(delivery, true);
    for (const delta of [-1, 0, 1]) {
      const make = (text: string) => ({ contentProvided: true, text, offset: 0, nextOffset: null,
        returnedLength: text.length, totalLength: text.length, truncated: false });
      let source = '文\n"\\🌈'.repeat(Math.floor(cap / 20));
      for (let n = 0; n < 4; n++) {
        const gap = cap + delta - bytes(make(source));
        if (gap === 0) break;
        source = gap > 0 ? source + " ".repeat(gap) : source.slice(0, gap);
      }
      const value = make(source);
      expect(bytes(value)).toBe(cap + delta);
      handler.mockResolvedValueOnce(value);
      const result = (await call()).content[0]!.text;
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(cap);
      if (delta <= 0) expect(result).toBe(JSON.stringify(value));
      else {
        const page = JSON.parse(result);
        expect(page.nextOffset).toBe(page.text.length);
        expect(page.nextOffset).toBeGreaterThan(0);
        expect(page.text + source.slice(page.nextOffset)).toBe(source);
        expect(page.truncated).toBe(true);
      }
    }
    expect(handler).toHaveBeenCalledTimes(3);
    expect(witness).toHaveBeenCalledTimes(client === "pi" ? 3 : 0);
  });

  it("reserves room for concurrent reads and shrinks on missed or failed enhancements", () => {
    const delivery = new McpDelivery("codex");
    delivery.updateContext({ contextWindow: 120000, usedTokens: 35904, updatedAt: 1 });
    const taken = delivery.reserve(delivery.budget());
    expect(delivery.budget()).toBe(160000 - max);
    taken();
    expect(delivery.budget()).toBe(max);
    expect(delivery.budget(undefined, undefined, "kulo_watch")).toBe(32768);
    delivery.downgrade();
    expect(delivery.budget()).toBe(32768);
    delivery.updateContext({ contextWindow: 120000, usedTokens: 118000, updatedAt: 2 });
    expect(delivery.budget()).toBe(8192);
    const pi = new McpDelivery("pi");
    expect(pi.budget()).toBe(20480);
    pi.onPiText = () => { throw new Error("receipt missing"); };
    pi.finish(tool, args, undefined, { content: [block("abc".repeat(30000))] }, pi.budget());
    expect(pi.enhanced).toBe(false);
    expect(pi.budget()).toBe(20480);
  });

  it("counts warning separators and never restores a mixed or failed reply as an ordinary text result", async () => {
    const pi = new McpDelivery("pi");
    const emit = pi.onPiText = vi.fn();
    const { handler, call, svc } = await open(pi);
    const text = "字".repeat(15000);
    svc.queueRunawayReminder("review the last call");
    handler.mockResolvedValueOnce({ contentProvided: true, offset: 0, totalLength: text.length, text });
    const mixed = (await call()).content;
    const used = Buffer.byteLength(mixed.map(x => x.text).join("\n"));
    expect(used).toBeLessThanOrEqual(20480);
    expect(mixed).toHaveLength(2);
    const page = JSON.parse(mixed[0]!.text);
    expect(page.nextOffset).toBe(page.text.length);
    expect(handler.mock.calls[0]![0].inlineTextBytes).toBe(20480 - Buffer.byteLength(mixed[1]!.text) - 1);
    handler.mockResolvedValueOnce({ ok: false, status: "failed", text });
    const failed = (await call()).content[0]!.text;
    expect(Buffer.byteLength(failed)).toBeLessThanOrEqual(20480);
    expect(JSON.parse(failed)).toMatchObject({ ok: false, status: "failed", truncated: true });
    const image = { type: "image", mimeType: "image/png", data: "AA==" };
    expect(pi.finish(tool, args, undefined, { content: [block(text), image] }, max).content.at(-1)).toBe(image);
    expect(emit).not.toHaveBeenCalled();
  });

  it("shrinks an archive receipt to complete virtual lines if recovery falls back after the Hub read", () => {
    const lines = ["🌈".repeat(240), "a\r\n", "\n", "汉字\n", ...Array<string>(40).fill("x".repeat(240))];
    const data = { archive_id: "abc", read_with: tool, status: "ready", start_line: 3, end_line: lines.length + 2,
      text: lines.join(""), line_count: lines.length + 2, truncated: false };
    const reply = fitToolReply({ content: [block(JSON.stringify(data))] }, 8192);
    const page = JSON.parse(reply.content[0]!.text!);
    expect(page.next_line).toBe(page.end_line + 1);
    expect(page.text).toBe(lines.slice(0, page.next_line - data.start_line).join(""));
    expect(page.next_line).toBeGreaterThan(data.start_line);
    expect(page.truncated).toBe(true);
  });
});
