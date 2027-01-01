import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { registerDataKey } from "../packages/hub/src/core/protected-sqlite.js";
import { McpOutputTurn } from "../packages/hub/src/external-agent-tools.js";
import { runMainBrainBatch } from "../packages/hub/src/batch-read.js";
import { toolOutputArchive } from "../packages/hub/src/tool-output-archive.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const scope = { conversationId: 1, runEpoch: 3, authorityStamp: "grant", clearEpoch: 0 };
function fixture(unlocked = true) {
  const dir = useTempDir("kulo-mcp-output-");
  if (unlocked) registerCleanup(registerDataKey(dir, randomBytes(32)));
  const current = vi.fn(async () => true);
  const turn = new McpOutputTurn(dir, "test-turn", scope, current, s => s.replaceAll("VALUE_TO_HIDE", "hidden"));
  registerCleanup(() => turn.discard());
  const invoke = (value: unknown, inlineTextBytes: number, callId = "call") =>
    turn.invoke({ name: "kulo_web", args: { action: "fetch" }, inlineTextBytes, callId }, async () => value);
  return { turn, current, invoke, dir };
}

describe("transport-aware MCP archives", () => {
  it("keeps a complete small result, spills a smaller-than-storage-threshold result, and bounds the redacted receipt", async () => {
    const { invoke, turn } = fixture();
    const data = { status: "failed", ok: false, id: "VALUE_TO_HIDE", text: "VALUE_TO_HIDE" + '水"\\'.repeat(1300) + "END" };
    expect(await invoke(data, bytes(data), "fit")).toBe(data);
    const result = await invoke(data, 1200);
    expect(bytes(result)).toBeLessThanOrEqual(1200);
    expect(result).toMatchObject({ ok: false, status: "failed", truncated: true, tool_call_id: "call",
      read_with: "kulo_tool_output_read", tail: expect.stringContaining("END") });
    expect(JSON.stringify(result)).not.toContain("VALUE_TO_HIDE");
    const page = await turn.read({ tool_call_id: "call" }, 1800);
    expect(page).toMatchObject({ status: "ok", truncated: true, text: expect.stringContaining("hidden") });
    expect(bytes(page)).toBeLessThanOrEqual(1800);
  });

  it("reads complete virtual lines from the staged and persisted archive without splitting characters or skipping a tail", async () => {
    const { turn, invoke, dir } = fixture();
    const data = { text: '🌱"\\'.repeat(5000) + "THE-END" };
    const raw = JSON.stringify(data);
    const full = await invoke(data, 1400);
    expect(bytes(full)).toBeLessThanOrEqual(1400);
    const store = toolOutputArchive(dir);
    const reference = { tool_call_id: "call", end_line: 1000, max_bytes: 65536 };
    const pi = store.read(scope, reference, "test-turn");
    expect(pi.text!.replaceAll("\n", "")).toBe(raw);
    let start = 1, joined = "";
    while (start <= pi.line_count!) {
      const page = await turn.read({ ...reference, start_line: start }, 1400);
      expect(bytes(page)).toBeLessThanOrEqual(1400);
      expect(page).toMatchObject({ status: "ok", start_line: start, segment: start, line_count: pi.line_count });
      if (!("text" in page) || !page.text || !page.end_line || page.end_line < start) throw Error("missing page");
      joined += page.text.replaceAll("\n", "");
      expect(page.truncated).toBe(page.end_line < pi.line_count!);
      expect(page.next_line).toBe(page.end_line < pi.line_count! ? page.end_line + 1 : undefined);
      start = page.end_line + 1;
    }
    expect(joined).toBe(raw);
    await turn.finish();
    const persisted = new McpOutputTurn(dir, "next-turn", scope, async () => true, s => s);
    const last = await persisted.read({ ...reference, start_line: pi.line_count }, 1400);
    expect(last).toMatchObject({ status: "ok", truncated: false, text: expect.stringContaining("THE-END") });
    persisted.discard();
  });

  it("does not label part of a virtual line complete when either limit is too small", async () => {
    const { turn, invoke } = fixture();
    await invoke({ text: "🌊".repeat(12000) }, 4096);
    for (const [max_bytes, budget] of [[24, 2048], [9000, 384]]) {
      const page = await turn.read({ tool_call_id: "call", max_bytes }, budget);
      expect(bytes(page)).toBeLessThanOrEqual(budget!);
      expect(page).toMatchObject({ status: "unavailable", truncated: true, hint: expect.any(String) });
      expect(page).not.toHaveProperty("end_line");
    }
    expect(await turn.read({ tool_call_id: "call" }, 4096)).toMatchObject({ status: "ok", start_line: 1 });
  });

  it("keeps status on unavailable storage without promising a read, and respects revocation", async () => {
    const data = { ok: true, text: "风".repeat(14000) };
    const noStore = fixture(false);
    const result = await noStore.invoke(data, 850);
    expect(bytes(result)).toBeLessThanOrEqual(850);
    expect(result).toMatchObject({ ok: true, truncated: true, archive_status: "unavailable" });
    expect(result).not.toHaveProperty("archive_id");
    expect(result).not.toHaveProperty("read_with");
    const { invoke, turn, current } = fixture();
    const saved = await invoke(data, 1600);
    expect(saved).toHaveProperty("archive_id");
    const request = { tool_call_id: "call" };
    expect(await turn.read({ ...request, file_path: "output.txt" }, 1600)).toEqual({ status: "unavailable" });
    current.mockResolvedValueOnce(false);
    expect(await turn.read(request, 1600)).toEqual({ status: "revoked" });
    expect(await turn.read(request, 1600)).toEqual({ status: "revoked" });
  });

  it("does not leave a usable copy after cancellation, a private call, or expiry", async () => {
    const data = { text: "水".repeat(1100) };
    for (const reason of ["cancel", "private", "expired"]) {
      const { turn, dir, invoke } = fixture();
      const { archive_id } = await invoke(data, 1400) as { archive_id: string };
      expect(await turn.read({ archive_id }, 1400)).toMatchObject({ status: "ok" });
      if (reason === "expired") {
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
        try { expect(await turn.read({ archive_id }, 1400)).toEqual({ status: "expired" }); }
        finally { clock.mockRestore(); }
        continue;
      }
      if (reason === "cancel") turn.discard();
      else await invoke({ ...data, privateContext: true }, 1400, "private");
      await turn.finish();
      const store = toolOutputArchive(dir);
      for (const tool_call_id of ["call", "private"]) {
        expect(store.read(scope, { tool_call_id }, "test-turn")).toEqual({ status: "unavailable" });
      }
    }
  });

  it("keeps confirmed actions and marks unavailable archives when the pending quota fills", async () => {
    const { dir, invoke } = fixture();
    const store = toolOutputArchive(dir);
    try {
      for (let i = 0; i < 512; ++i) {
        expect(store.stage(scope, "quota", { text: "ok", toolName: "kulo_web", toolCallId: "item-" + i })).toBeDefined();
      }
      const result = await invoke({ status: "submitted", side_effect: true, text: "例".repeat(800) }, 900);
      expect(bytes(result)).toBeLessThanOrEqual(900);
      expect(result).toMatchObject({ status: "submitted", side_effect: true, truncated: true, archive_status: "unavailable" });
      expect(result).not.toHaveProperty("archive_id");
      expect(result).not.toHaveProperty("read_with");
    } finally { store.discard("quota"); }
  });

  it("passes actual archive ranges and missing item statuses through a batch without recursively archiving", async () => {
    const { turn: output, invoke } = fixture();
    const turn = { output, markPrivateHealth: vi.fn(), batchForeground: true, topicId: "root", conversationId: 1,
      envId: "local", inputEntryIds: [1], enabledTools: ["kulo_batch_read", "kulo_tool_output_read"] };
    await invoke({ text: "春".repeat(2400) }, 1400);
    const code = `return [await tools.kulo_tool_output_read({tool_call_id:"call",start_line:1,end_line:1}),
      await tools.kulo_tool_output_read({tool_call_id:"missing"})]`;
    const result = await runMainBrainBatch({ code }, turn, async () => turn, s => s, 1600);
    expect(bytes(result)).toBeLessThanOrEqual(1600);
    expect(result).toMatchObject({ ok: true, truncated: false, value: [
      { status: "ok", start_line: 1, end_line: 1, next_line: 2, truncated: true }, { status: "unavailable" },
    ] });
    for (const name of ["kulo_tool_output_read", "kulo_batch_read"]) {
      const raw = { text: "风".repeat(2400) };
      const result = await output.invoke({ name, args: {}, callId: name, inlineTextBytes: 800 }, async () => raw);
      expect(result).toBe(raw);
      expect(await output.read({ tool_call_id: name }, 1600)).toMatchObject({ status: "unavailable" });
    }
  });

  it("preserves complete batch items and never invents a continuation for a partial item or aggregate", async () => {
    const turn = { markPrivateHealth: vi.fn(), batchForeground: true, topicId: "root", conversationId: 1, envId: "local",
      inputEntryIds: [1], enabledTools: ["kulo_batch_read"] };
    const run = (code: string) => runMainBrainBatch({ code, sources: [] }, turn, async () => turn, s => s, 1100);
    const items = await run('return Array.from({length:30},(_,i)=>({i,text:"界".repeat(100)}))');
    expect(bytes(items)).toBeLessThanOrEqual(1100);
    expect(items).toMatchObject({ ok: true, truncated: true, originalItems: 30 });
    const { nextOffset, value } = items as { nextOffset: number; value: { i: number; text: string }[] };
    expect(value.length).toBeGreaterThan(0);
    expect(nextOffset).toBe(value.length);
    expect(value.every((v,i) => v.i === i && v.text === "界".repeat(100))).toBe(true);
    for (const code of ['return [{text:"界".repeat(1000)}]', 'return {text:"山".repeat(2000)}']) {
      const result = await run(code);
      expect(bytes(result)).toBeLessThanOrEqual(1100);
      expect(result).toMatchObject({ truncated: true, hint: expect.any(String) });
      expect(result).not.toHaveProperty("nextOffset");
    }
  });
});
