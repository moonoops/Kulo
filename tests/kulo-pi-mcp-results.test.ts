import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { MCP_TEXT_MAX_BYTES } from "@kulo/protocol";
import type { ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import { connectPi } from "../packages/env/src/external-agent-pi.js";
import { startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { McpDelivery } from "../packages/env/src/mcp-delivery.js";
import { preparePiMcpResults } from "../packages/env/src/pi-mcp-results.js";
import { autoCleanup, useTempDir } from "./helpers/temp-env.js";

const tool = "kulo_tool_output_read";
const small = 20 * 1024;
const edge = "a".repeat(small / 2);
const text = edge + "文".repeat(36864) + edge;
const block = (value: string) => ({ type: "text", text: value });
const event = (value = text) => ({
  isError: false, toolName: "mcp__kulo_brain__" + tool,
  details: { server: "kulo-brain", tool, fullOutputPath: "/not-a-source" },
  content: [block("Warning: truncated output (original token count: " + Math.ceil(Buffer.byteLength(value) / 4) +
    ")\nTotal output lines: " + value.split("\n").length + "\n\n" + edge + "…" +
    Array.from(value.slice(edge.length, -edge.length)).length + " chars truncated…" + edge +
    "\n\n[Full output: /not-a-source (read it with offset/limit)]")],
  structuredContent: { content: [block(value)], structuredContent: { hidden: "Never publish" } },
});

async function fixture() {
  const dir = useTempDir("kulo-pi-mcp-results");
  const delivery = new McpDelivery("pi");
  const managedMcp = await startMainBrainMcp({
    runId: "test", runEpoch: 1, taskId: "test", cwd: dir, conversationId: 1, turnToken: "test",
    enabledTools: [tool], delivery, handler: async () => ({}),
  });
  autoCleanup(() => managedMcp.close());
  const ctx: ExternalDriverContext = {
    binding: { kind: "pi", envId: "test", version: "1.12.0" }, readOnly: true, noLocalClient: true,
    executable: "pi", cwd: dir, prompt: "fixture", timeoutMs: 1000, servers: [managedMcp.server], managedMcp,
    event() {}, session() {}, submitted() {}, complete() {}, permission: async () => "deny",
    pipe: async () => { throw new Error("Unexpected launch"); },
  };
  return { dir, delivery, ctx };
}

async function extension() {
  const { ctx, dir, delivery } = await fixture();
  const prepared = preparePiMcpResults(ctx, dir)!;
  const mod = await import(pathToFileURL(prepared.extensionPath).href);
  type Callback = (event: unknown) => unknown;
  let invoke!: Callback;
  mod.default({ on(name: string, fn: Callback) { expect(name).toBe("tool_result"); invoke = fn; } });
  expect(delivery.budget()).toBe(small);
  prepared.activate();
  expect(delivery.budget()).toBe(MCP_TEXT_MAX_BYTES);
  const send = (value: string) => delivery.finish(tool, {}, undefined, { content: [block(value)] }, delivery.budget());
  return { dir, delivery, invoke, send };
}

describe("Pi managed tool results", () => {
  it("restores only the exact text from this listener, with no added data, including identical concurrent results", async () => {
    const { dir, invoke, send } = await extension();
    const other = edge + "😃\n" + edge;
    expect(Buffer.byteLength(text)).toBe(MCP_TEXT_MAX_BYTES);
    send(text);
    send(other);
    send(text);
    send("a".repeat(small));
    const receipts = fs.readdirSync(dir).filter(name => /^kulo-pi-mcp-[a-f0-9]{64}$/.test(name));
    expect(receipts).toHaveLength(2);
    expect(receipts.every(name => fs.statSync(path.join(dir, name)).size === 0)).toBe(true);
    for (const value of [other, text, text]) {
      expect(invoke(event(value))).toEqual({ content: [block(value)] });
    }
    const second = await extension();
    expect(second.invoke(event())).toBeUndefined();
    expect(second.delivery.budget()).toBe(small);
  });

  it("leaves errors, untruncated replies, other tools, scripts, images and mixed notices untouched", async () => {
    const { invoke, send, delivery } = await extension();
    send(text);
    const preview = event().content[0]!;
    for (const patch of [
      { isError: true }, { parentToolCallId: "script" }, { toolName: "read" },
      { details: { server: "kulo-task", tool } }, { details: { server: "kulo-brain", tool: "kulo_work" } },
      { content: [block(text)] }, { content: [preview, block("Keep this warning.")] },
      { content: [preview, { type: "image" }] },
      { structuredContent: { ...event().structuredContent, isError: true } },
    ]) {
      expect(invoke({ ...event(), ...patch })).toBeUndefined();
    }
    expect(delivery.budget()).toBe(MCP_TEXT_MAX_BYTES);
  });

  it.each(["original", "preview"])("preserves the preview and falls back if the %s has changed", async what => {
    const { delivery, send, invoke } = await extension();
    send(text);
    const changed = event(what === "original" ? text.replace("文", "字") : text);
    if (what === "preview") changed.content[0]!.text += "\nwarning";
    expect(invoke(changed)).toBeUndefined();
    expect(delivery.budget()).toBe(small);
    const next = send(text);
    expect(Buffer.byteLength(next.content[0]!.text!)).toBeLessThanOrEqual(small);
    expect(delivery.enhanced).toBe(false);
  });

  it.each(["absent", "clone", "extra", "check", "unloaded", "write_error"] as const)(
    "keeps small pages on %s", async mode => {
      const { ctx, dir, delivery } = await fixture();
      if (mode === "absent") ctx.managedMcp = undefined;
      if (mode === "clone") ctx.servers = [{ ...ctx.servers[0]! }];
      if (mode === "extra") ctx.servers.push({ name: "another", url: "http://127.0.0.1/" });
      if (mode === "check") ctx.connectionCheck = true;
      if (mode === "write_error") fs.mkdirSync(path.join(dir, "kulo-mcp-results.mjs"));
      const prepared = preparePiMcpResults(ctx, dir);
      if (mode === "unloaded") prepared!.activate();
      else expect(prepared).toBeUndefined();
      expect(delivery.budget()).toBe(small);
      expect(delivery.onPiText).toBeUndefined();
    },
  );

  it("loads alongside native media and removes the private modules after a launch failure", async () => {
    const { ctx, dir } = await fixture();
    let agentDir = "";
    let extensions: string[] = [];
    ctx.modelId = "google-ai-ultra/gemini-4-neon";
    ctx.pipe = async spec => {
      agentDir = spec.env!.PI_CODING_AGENT_DIR!;
      expect(spec.env?.TMPDIR).toBe(path.join(agentDir, "tmp"));
      fs.writeFileSync(path.join(spec.env!.TMPDIR!, "pi-mcp-output.txt"), "temporary");
      extensions = spec.args.filter((_, i) => spec.args[i - 1] === "-e").map(p => path.basename(p));
      expect(spec.args).toContain("--no-extensions");
      expect(spec.args).toContain("--no-builtin-tools");
      throw new Error("isolated launch failure");
    };
    await expect(connectPi(ctx, false, {
      stateDir: path.join(dir, "state"), sourceAgentDir: path.join(dir, "agent"), homeDir: dir,
    })).rejects.toThrow("isolated launch failure");
    expect(extensions).toEqual(["builtin:mcp", "kulo-native-media-patch.mjs", "kulo-mcp-results.mjs"]);
    expect(fs.existsSync(agentDir)).toBe(false);
  });

  it.each(["startup", "after_prompt"] as const)("only restarts on this module's load error before submission (%s)", async when => {
    const { ctx, dir, delivery } = await fixture();
    const dirs: string[] = [];
    const commands: string[] = [];
    const completions: string[] = [];
    ctx.complete = state => { completions.push(state); };
    ctx.pipe = async spec => {
      const extension = spec.args.find(arg => arg.endsWith("kulo-mcp-results.mjs"));
      if (dirs.length) {
        expect(extension).toBeUndefined();
        expect(fs.existsSync(dirs[0]!)).toBe(false);
        expect(delivery.budget()).toBe(small);
      }
      dirs.push(spec.env!.PI_CODING_AGENT_DIR!);
      let exit!: (code: number) => void;
      const exited = new Promise<number>(resolve => { exit = resolve; });
      return {
        exited, close() { exit(0); }, cleanup: async () => true,
        write(data) {
          const cmd = JSON.parse(data);
          commands.push(cmd.type);
          if (extension && cmd.type === (when === "startup" ? "get_state" : "prompt")) {
            spec.onStderr(Buffer.from(`Error: Failed to load extension "${extension}": load failed`));
            exit(1);
            return;
          }
          const reply = { type: "response", id: cmd.id, success: true, data: { model: { provider: "test", id: "test" } } };
          spec.onStdout(Buffer.from(JSON.stringify(reply) + "\n"));
        },
      };
    };
    const launch = connectPi(ctx, false, {
      stateDir: path.join(dir, "state"), sourceAgentDir: path.join(dir, "agent"), homeDir: dir,
    });
    if (when === "startup") {
      const { driver } = await launch;
      expect(commands).toEqual(["get_state", "get_state", "prompt"]);
      expect(completions).toHaveLength(0);
      await driver.cleanup!();
    } else {
      await expect(launch).rejects.toThrow("Failed to load extension");
      expect(commands).toEqual(["get_state", "prompt"]);
      expect(completions).toHaveLength(1);
    }
    expect(dirs.some(p => fs.existsSync(p))).toBe(false);
  });
});
