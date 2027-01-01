import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { registerDataKey } from "../packages/hub/src/core/protected-sqlite.js";
import { McpOutputTurn } from "../packages/hub/src/external-agent-tools.js";
import { runBatchRead, runMainBrainBatch } from "../packages/hub/src/batch-read.js";
import { toolOutputArchive } from "../packages/hub/src/tool-output-archive.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const KiB = 1024, budget = 128 * KiB;
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const scope = { conversationId: 1, runEpoch: 4, authorityStamp: "test", clearEpoch: 0 };

function fixture(redact = (s: string) => s.replaceAll("HIDE_ME", "[removed]")) {
  const dir = useTempDir("kulo-mcp-large-");
  registerCleanup(registerDataKey(dir, randomBytes(32)));
  const authorized = vi.fn(async () => true);
  const turn = new McpOutputTurn(dir, "turn", scope, authorized, redact);
  registerCleanup(() => turn.discard());
  const invoke = (value: unknown, inlineTextBytes = budget, callId = "web") => turn.invoke(
    { name: "kulo_web", args: { action: "fetch" }, callId, inlineTextBytes }, async () => value,
  );
  return { turn, store: toolOutputArchive(dir), authorized, invoke };
}

describe("MCP text pages across the archive and batch boundaries", () => {
  it.each([48 * KiB, budget])("returns a complete result through the %i-byte limit and archives separately", async cap => {
    const { invoke, turn } = fixture();
    for (const delta of [-1, 0, 1]) {
      const payload = { ok: true, text: "", status: "ready" };
      payload.text = "a".repeat(cap - size(payload) + delta);
      const id = "call" + delta;
      const reply = await invoke(payload, cap, id);
      expect(size(reply)).toBeLessThanOrEqual(cap);
      if (delta <= 0) expect(reply).toEqual(payload);
      else expect(reply).toMatchObject({ ok: true, status: "ready", truncated: true, read_with: "kulo_tool_output_read" });
      expect(await turn.read({ tool_call_id: id, start_line: 1, end_line: 1 }, cap)).toMatchObject({ status: "ok", end_line: 1 });
    }
  });

  it("decides between a single result and a page after redaction, even when raw size would suggest the opposite", async () => {
    const cap = 48 * KiB;
    const { invoke } = fixture(s => s.replaceAll("HIDE_ME", "*").replaceAll("TOKEN", "[removed]"));
    const shrunk = await invoke({ text: "HIDE_ME".repeat(20000) }, cap, "shrink");
    expect(shrunk).toEqual({ text: "*".repeat(20000) });
    const expanded = await invoke({ text: "TOKEN".repeat(6000) }, cap, "expand");
    expect(expanded).toMatchObject({ truncated: true, start_line: 1, next_line: expect.any(Number) });
    expect(size(expanded)).toBeLessThanOrEqual(cap);
    expect(JSON.stringify(expanded)).not.toContain("TOKEN");
  });

  it("needs fewer calls for the same 88 KiB document as client capacity increases", async () => {
    const { invoke, turn } = fixture();
    const data = { text: "a".repeat(88 * KiB) };
    const calls: number[] = [];
    for (const cap of [8 * KiB, 48 * KiB, budget]) {
      const id = String(cap);
      const first = await invoke(data, cap, id) as { text?: string; truncated?: boolean; next_line?: number };
      let count = 1;
      if (first.truncated) {
        // A legacy head/tail receipt requires a fresh read from line 1.
        let next: number | undefined = first.next_line ?? 1, text = first.text ?? "";
        while (next) {
          const page = await turn.read({ tool_call_id: id, start_line: next }, cap);
          if (!("text" in page) || !page.text || !page.end_line || page.end_line < next) throw Error("missing archive segment");
          text += page.text;
          next = page.next_line;
          expect(++count).toBeLessThan(20);
        }
        expect(text).toBe(JSON.stringify(data));
      } else expect(first).toEqual(data);
      calls.push(count);
    }
    expect(calls).toEqual([13, 2, 1]);
  });

  it("charges the serialized redacted output and reassembles the original without repeating a side effect", async () => {
    const { turn } = fixture();
    const raw = { ok: true, status: "submitted", side_effect: true, text: '🌱\"\\\nHIDE_ME'.repeat(13000) + "END" };
    const execute = vi.fn(async () => raw);
    const first = await turn.invoke({ name: "kulo_web", args: {}, callId: "once", inlineTextBytes: budget }, execute) as {
      text: string; next_line: number; archive_id: string;
    };
    expect(first).toMatchObject({ status: "submitted", side_effect: true, start_line: 1, truncated: true });
    expect(size(first)).toBeLessThanOrEqual(budget);
    expect(size(first)).toBeGreaterThan(budget - 2048);
    let combined = first.text, next: number | undefined = first.next_line;
    let count = 1;
    while (next) {
      const page = await turn.read({ archive_id: first.archive_id, start_line: next }, budget);
      expect(size(page)).toBeLessThanOrEqual(budget);
      expect(page).toMatchObject({ status: "ok", start_line: next });
      if (!("text" in page) || !page.text || !page.end_line || page.end_line < next) throw Error("missing archive segment");
      combined += page.text;
      next = page.next_line;
      if (next) expect(next).toBe(page.end_line + 1);
      expect(++count).toBeLessThan(6);
    }
    expect(combined).toBe(JSON.stringify(raw).replaceAll("HIDE_ME", "[removed]"));
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("spans storage chunks and hundreds of lines both before and after persistence, preserving the local contract", () => {
    const { store } = fixture();
    const text = ("🌈".repeat(243) + "\r\n" + "云".repeat(12) + "\n\n").repeat(100) + "END";
    const ref = store.stage(scope, "turn", { toolName: "kulo_web", toolCallId: "read", text })!;
    expect(ref.line_count).toBeGreaterThan(200);
    for (const key of ["turn", undefined]) {
      const page = store.read(scope, { archive_id: ref.archive_id }, key, budget);
      expect(page).toMatchObject({ text, start_line: 1, end_line: ref.line_count, truncated: false });
      expect(size(page)).toBeLessThanOrEqual(budget);
      const small = store.read(scope, { archive_id: ref.archive_id, start_line: 2, end_line: 2 }, key, budget);
      expect(small).toMatchObject({ text: "🌈".repeat(3) + "\r\n", end_line: 2, segment: 2, next_line: 3 });
      let next: number | undefined = 1, combined = "";
      while (next) {
        const part = store.read(scope, { archive_id: ref.archive_id, start_line: next, end_line: next + 38 }, key, 8192);
        if (!part.text || !part.end_line || part.end_line < next) throw Error("missing archive segment");
        combined += part.text;
        next = part.next_line;
      }
      expect(combined).toBe(text);
      const local = store.read(scope, { archive_id: ref.archive_id }, key);
      expect(local.end_line).toBeLessThanOrEqual(200);
      expect(Buffer.byteLength(local.text!)).toBeLessThanOrEqual(16 * KiB);
      if (key) expect(store.finish(scope, key)).toBe(1);
    }
  });

  it("returns whole source segments when max_bytes is explicit and honors revoked access", async () => {
    const { turn, invoke, authorized } = fixture();
    await invoke({ text: "A".repeat(180000) });
    const page = await turn.read({ tool_call_id: "web", max_bytes: 65537 }, budget);
    expect(page).toMatchObject({ status: "ok", end_line: 273, next_line: 274, truncated: true });
    authorized.mockResolvedValueOnce(false);
    expect(await turn.read({ tool_call_id: "web", start_line: 274 }, budget)).toEqual({ status: "revoked" });
  });

  it("lets MCP batch subcalls consume the negotiated page while the local output limit stays unchanged", async () => {
    const { turn: output, invoke } = fixture();
    const data = { text: "水".repeat(31000) };
    await invoke(data, 8192);
    const turn = { output, markPrivateHealth: vi.fn(), batchForeground: true, topicId: "root", conversationId: 1,
      envId: "local", inputEntryIds: [1], enabledTools: ["kulo_batch_read", "kulo_tool_output_read"] };
    const code = 'return (await tools.kulo_tool_output_read({tool_call_id:"web", max_bytes:131072})).text';
    const result = await runMainBrainBatch({ code }, turn, async () => turn, s => s, budget);
    expect(result).toMatchObject({ ok: true, truncated: false, value: JSON.stringify(data) });
    expect(size(result)).toBeLessThanOrEqual(budget);
    const local = await runBatchRead({ code: 'return "q".repeat(65000)', sources: [] }, {
      markPrivateHealth: vi.fn(), authorityStamp: "test", authorize: async () => true,
      read: vi.fn(), redact: s => s, record: vi.fn(),
    });
    expect(local.result).toMatchObject({ ok: true, truncated: true });
    expect(size(local.result)).toBeLessThanOrEqual(24 * KiB);
  });
});
