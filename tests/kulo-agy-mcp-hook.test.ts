import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkPrivateAgyHooks, prepareAgyMcpHook, type AgyMcpHook } from "../packages/env/src/agy-mcp-hook.js";
import { managedAgyIsolationKey } from "../packages/env/src/main-brain-acp-host.js";
import { startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { McpDelivery } from "../packages/env/src/mcp-delivery.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";

const envs: string[] = [];
const hooks: AgyMcpHook[] = [];
const tool = "kulo_tool_output_read";
const args = { archive_id: "test", max_bytes: 49_152 };
const raw = { ServerName: "kulo-brain", ToolName: tool, Arguments: args };
const body = JSON.stringify({ text: "汉".repeat(16380) + "x" });
const page = JSON.stringify({ ok: true, truncated: true, text: "汉", nextOffset: 1 });

function prepare() {
  const state = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "Kulo hook '$(false) "));
  envs.push(state);
  const workspaceDir = path.join(state, "main-brain-workspace");
  const geminiDir = path.join(state, "main-brain-gemini");
  const agents = path.join(workspaceDir, ".agents");
  fs.mkdirSync(agents, { mode: 0o700, recursive: true });
  fs.mkdirSync(geminiDir, { mode: 0o700 });
  const opts = { workspaceDir, geminiDir, serverName: raw.ServerName };
  const configPath = path.join(agents, "hooks.json");
  const folder = path.join(geminiDir, ".kulo-post-tool-use");
  function open(sessionId = "session") {
    const hook = prepareAgyMcpHook(opts)!;
    expect(hook).toBeDefined();
    hooks.push(hook);
    hook.bindSession(sessionId);
    return hook;
  }
  function command() {
    const definition = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return definition.kulo.PostToolUse[0].hooks[0].command;
  }
  function deliver(result: string, overrides: Record<string, unknown> = {}) {
    return JSON.parse(execFileSync("/bin/sh", ["-c", command()], {
      cwd: agents, encoding: "utf8", timeout: 8000,
      env: { PATH: "/no/system/node" },
      input: JSON.stringify({
        hookEventName: "PostToolUse", conversationId: "session", cwd: workspaceDir,
        toolCall: { name: "call_mcp_tool", id: "call", args: raw }, result, ...overrides,
      }),
    }));
  }
  function staged() {
    const run = path.join(folder, fs.readdirSync(folder)[0]!);
    return path.join(run, fs.readdirSync(run)[0]!);
  }
  return { configPath, agents, folder, staged, opts, command, open, deliver };
}

afterEach(() => {
  vi.useRealTimers();
  for (const h of hooks.splice(0)) h.close();
  for (const d of envs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("Antigravity private PostToolUse", () => {
  it("restores only the redacted HTTP MCP page, with a usable smaller page if the hook is absent", async () => {
    const f = prepare(), hook = f.open();
    const data = "private-fixture" + "汉".repeat(9000);
    const result = { contentProvided: true, offset: 0, text: data, returnedLength: data.length, totalLength: data.length, nextOffset: null };
    const redact = (s: string) => s.replace("private-fixture", "x".repeat(15));
    const sizes: (number | undefined)[] = [];
    const svc = await startMainBrainMcp({
      cwd: f.opts.workspaceDir, runId: "run", taskId: "task", runEpoch: 1, conversationId: 1, turnToken: "test",
      enabledTools: [tool], delivery: new McpDelivery("antigravity", hook), redact,
      handler: async ({ inlineTextBytes }) => { sizes.push(inlineTextBytes); return result; },
    });
    try {
      async function read(id: number) {
        const { body } = await callMcpJsonRpc(svc.server.url, svc.server.headers[0]!.value, {
          jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args },
        });
        const reply = body.result as { content: { text: string }[]; isError?: boolean };
        expect(reply.isError).not.toBe(true);
        return reply.content[0]!.text;
      }
      hook.authorize("call", raw);
      const receipt = await read(1);
      expect(receipt).not.toContain("private-fixture");
      expect(Buffer.byteLength(receipt)).toBeLessThanOrEqual(10240);
      const small = JSON.parse(receipt);
      expect(small.nextOffset).toBe(small.text.length);
      expect(small.nextOffset).toBeLessThan(data.length);
      expect(f.deliver(receipt)).toEqual({ overwriteResult: redact(JSON.stringify(result)) });
      const next = await read(2);
      expect(next).not.toContain("_kulo_text_v1");
      expect(Buffer.byteLength(next)).toBeLessThanOrEqual(10240);
      expect(sizes).toEqual([49152, 10240]);
    } finally { await svc.close(); }
    expect(hook.healthy()).toBe(false);
  });
  it("restores 48 KiB of UTF-8 once using the packaged node command with no PATH dependency", () => {
    const f = prepare(), hook = f.open();
    expect(Buffer.byteLength(body)).toBe(49_152);
    hook.authorize("call", raw);
    const grant = hook.claim(tool, { max_bytes: 49_152, archive_id: "test" });
    expect(grant).toBe("call");
    const receipt = hook.wrap(tool, args, body, page, grant);
    expect(hook.wrap(tool, args, body, page, grant)).toBe(page);
    expect(JSON.parse(receipt)).toMatchObject(JSON.parse(page));
    expect(Buffer.byteLength(receipt)).toBeLessThan(10240);
    expect(receipt).not.toContain(f.opts.geminiDir);
    expect(f.command()).not.toContain("汉");
    const file = f.staged();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(f.deliver(receipt)).toEqual({ overwriteResult: body });
    expect(fs.existsSync(file)).toBe(false);
    expect(f.deliver(receipt)).toEqual({});
    hook.settle("call");
    expect(hook.healthy()).toBe(true);
    hook.close(); hook.close();
    expect(fs.readdirSync(f.folder)).toEqual([]);
    expect(fs.existsSync(f.configPath)).toBe(false);
  });
  it("does not revive a forged receipt, mismatched session, tool, arguments, error or stale call", () => {
    const f = prepare(), hook = f.open();
    hook.authorize("call", raw);
    const receipt = hook.wrap(tool, args, body, page);
    const call = { name: "call_mcp_tool", id: "call", args: raw };
    for (const overrides of [
      { toolCall: { ...call, args: { ...raw, ServerName: "other" } } },
      { toolCall: { ...call, args: { ...raw, ToolName: "kulo_memory" } } },
      { toolCall: { ...call, args: { ...raw, Arguments: {} } } },
      { toolCall: { ...call, id: "another" } },
      { cwd: "/" }, { conversationId: "another" }, { hookEventName: "PreToolUse" }, { error: "failed" },
      { result: receipt.replace('"ok":true', '"ok":false') },
      { result: JSON.stringify({ _kulo_text_v1: "../etc/passwd" }) },
    ]) expect(f.deliver(receipt, overrides)).toEqual({});
    expect(f.deliver(receipt)).toEqual({ overwriteResult: body });
  });
  it("rejects linked, expired and changed content without following replacement files", () => {
    const f = prepare(), hook = f.open();
    hook.authorize("call", raw);
    const receipt = hook.wrap(tool, args, body, page);
    const file = f.staged(), outside = path.join(f.opts.geminiDir, "outside");
    fs.renameSync(file, outside);
    fs.symlinkSync(outside, file);
    expect(f.deliver(receipt)).toEqual({});
    fs.unlinkSync(file);
    fs.linkSync(outside, file);
    expect(f.deliver(receipt)).toEqual({});
    fs.unlinkSync(file);
    fs.writeFileSync(file, body, { mode: 0o600 });
    fs.utimesSync(file, new Date(0), new Date(0));
    expect(f.deliver(receipt)).toEqual({});
    fs.writeFileSync(file, body.slice(0, -1) + "!");
    expect(f.deliver(receipt)).toEqual({});
    expect(fs.readFileSync(outside, "utf8")).toBe(body);
    expect(f.deliver("output saved to file://" + outside)).toEqual({});
  });
  it("allows parallel sessions, closes only its own files, and falls back on ambiguous claims", () => {
    const f = prepare(), a = f.open(), b = f.open("second");
    a.authorize("call", raw);
    a.authorize("parallel", raw);
    expect(a.claim(tool, args)).toBeUndefined();
    expect(a.claim(tool, args)).toBeUndefined();
    a.authorize("call", raw);
    b.authorize("call", raw);
    const x = a.wrap(tool, args, body, page), y = b.wrap(tool, args, body, page);
    expect(x).not.toBe(y);
    a.close();
    expect(b.healthy()).toBe(true);
    expect(f.deliver(x)).toEqual({});
    expect(f.deliver(y)).toEqual({});
    expect(f.deliver(y, { conversationId: "second" })).toEqual({ overwriteResult: body });
  });
  it("never sends oversized pages, consumes grants for small calls and disables if delivery stalls", () => {
    vi.useFakeTimers();
    const f = prepare(), h = f.open();
    expect(h.wrap(tool, args, body, page)).toBe(page);
    h.authorize("call", raw);
    expect(h.wrap(tool, args, "x".repeat(10240), page)).toBe("x".repeat(10240));
    expect(h.claim(tool, args)).toBeUndefined();
    h.authorize("call", raw);
    expect(h.wrap(tool, args, body + "x", page)).toBe(page);
    h.authorize("call", raw);
    const x = h.wrap(tool, args, "x".repeat(10241), page);
    expect(x).not.toBe(page);
    const file = f.staged();
    vi.advanceTimersByTime(31_000);
    expect(h.healthy()).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    expect(h.wrap(tool, args, body, page)).toBe(page);
  });
  it.each([false, true])("requires positive consumption before the next large page (lost=%s)", lost => {
    const f = prepare(), h = f.open();
    h.authorize("call", raw);
    const receipt = h.wrap(tool, args, body, page);
    expect(receipt).not.toBe(page);
    if (lost) fs.unlinkSync(f.staged());
    h.settle("another");
    expect(h.healthy()).toBe(true);
    h.settle("call");
    expect(h.healthy()).toBe(false);
    h.authorize("next", raw);
    expect(h.claim(tool, args)).toBeUndefined();
  });
  it("partitions prewarmed ACP processes by adapter and private workspace", () => {
    expect(managedAgyIsolationKey("a", "1.6.7")).not.toBe(managedAgyIsolationKey("a", "1.6.8"));
    expect(managedAgyIsolationKey("a", "1.6.7")).not.toBe(managedAgyIsolationKey("b", "1.6.7"));
    expect(managedAgyIsolationKey("a")).toBe("a");
  });
  it("cleans a verified orphan before a no-tool start, respecting active and foreign definitions", () => {
    const f = prepare(), hook = f.open();
    const data = fs.readFileSync(f.configPath);
    checkPrivateAgyHooks(f.opts.workspaceDir);
    expect(hook.healthy()).toBe(true);
    hook.close();
    fs.writeFileSync(f.configPath, data, { mode: 0o600 });
    checkPrivateAgyHooks(f.opts.workspaceDir);
    expect(fs.existsSync(f.configPath)).toBe(false);
    fs.writeFileSync(f.configPath, "{}", { mode: 0o600 });
    expect(() => checkPrivateAgyHooks(f.opts.workspaceDir)).toThrow("Unrecognized");
  });
  it("never overwrites foreign hooks or writes in a project and distrusts changed private config", () => {
    const f = prepare(), project = path.join(f.opts.geminiDir, "other");
    fs.mkdirSync(project);
    expect(prepareAgyMcpHook({ ...f.opts, workspaceDir: project })).toBeUndefined();
    expect(fs.readdirSync(project)).toEqual([]);
    fs.writeFileSync(f.configPath, '{"foreign":true}', { mode: 0o600 });
    expect(() => f.open()).toThrow("Unrecognized");
    expect(fs.readFileSync(f.configPath, "utf8")).toBe('{"foreign":true}');
    fs.unlinkSync(f.configPath);
    fs.symlinkSync(project, f.configPath);
    expect(() => f.open()).toThrow("Unrecognized");
    fs.unlinkSync(f.configPath);
    const h = f.open();
    fs.writeFileSync(f.configPath, "{}");
    expect(h.healthy()).toBe(false);
    h.close();
    expect(fs.readFileSync(f.configPath, "utf8")).toBe("{}");
  });
  it("removes abandoned expired pages after a crash without following or deleting foreign entries", () => {
    const f = prepare();
    const old = path.join(f.folder, "a".repeat(32));
    fs.mkdirSync(old, { mode: 0o700, recursive: true });
    const lost = path.join(old, "a".repeat(64));
    const unrelated = path.join(old, "private-data");
    for (const file of [lost, unrelated]) {
      fs.writeFileSync(file, body, { mode: 0o600 });
      fs.utimesSync(file, new Date(0), new Date(0));
    }
    fs.symlinkSync(unrelated, path.join(old, "b".repeat(64)));
    const h = f.open();
    expect(h.healthy()).toBe(true);
    expect(fs.existsSync(lost)).toBe(false);
    expect(fs.readFileSync(unrelated, "utf8")).toBe(body);
  });
});
