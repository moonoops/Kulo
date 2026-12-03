import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type ToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  createRegistry, defineExtension, Harness, hook, MemoryStorage, ToolResultEntry, ToolTask,
  type ConversationId, type Extension, type ToolDiagnostic, type ToolExecutionApi,
  type ToolExecutionResult, type ToolRegistration, type Wrap,
} from "@earendil-works/pi-durable";
import { err, ExecutionError, FileError, ok, type BinaryReader, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool, createPowerShellTool, createReadTool } from "@earendil-works/pi-durable/tools";
import { compile, obj, type JsonSchema } from "@earendil-works/pi-schema";
import type { ExecutionTrustMode, TicketRecord } from "@kulo/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createOrchestratorBashWrapExtension, createWorkerBashWrapExtension, resolveShellTimeoutPolicy,
} from "../packages/hub/src/bash-telemetry-wrap.js";
import { createCredentialRedactionExtension } from "../packages/hub/src/credential-redaction.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  createWorkerOverflowWrapExtension,
  WORKER_OVERFLOW_DIR_NAME, WORKER_OVERFLOW_HEAD_MAX_BYTES, WORKER_OVERFLOW_HEAD_READ_MAX_BYTES,
  WORKER_OVERFLOW_HEAD_READ_TIMEOUT_MS, WORKER_OVERFLOW_MARKER_PREFIX, WORKER_OVERFLOW_TAIL_MAX_BYTES,
  WORKER_OVERFLOW_THRESHOLD_BYTES, WORKER_OVERFLOW_TICKET_DIR_CAP_BYTES, WORKER_OVERFLOW_TOTAL_CAP_BYTES,
  WORKER_OVERFLOW_TOTAL_CAP_LINES, WORKER_OVERFLOW_WRAPPED_TOOLS, type WorkerOverflowWrapOptions,
} from "../packages/hub/src/worker-overflow-wrap.js";

const conversationId = 17 as ConversationId;
const stdout = { structuredOutput: { output: "done", truncated: false, exitCode: 0 } };
const spillDiagnostic = (file: string): ToolDiagnostic => ({ code: "full_output", severity: "info", message: `Full output: ${file}` });
const otherDiagnostic: ToolDiagnostic = { code: "test_notice", severity: "warn", message: "Fixture notice" };

function scratchDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "kulo-shell-overflow-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function ticketFor(id: ConversationId, directory?: string): TicketRecord {
  return {
    id: "../T-17 fixture", commandId: "cmd-17", title: "Overflow fixture", goal: "Capture output", scope: "fixture",
    role: "worker", status: "running", envId: "local", workspaceDir: directory ?? "/workspace",
    scratchDir: directory, workerConversationId: Number(id), runEpoch: 3, createdAt: 0, updatedAt: 0,
  };
}

function toolApi(options: {
  env?: Partial<ExecutionEnv>;
  ticket?: TicketRecord;
  retained?: ReturnType<ToolExecutionApi["retainedOutput"]>;
  callId?: string;
} = {}) {
  const diagnostic = vi.fn<(diag: ToolDiagnostic) => void>();
  const retainedOutput = vi.fn(() => options.retained ?? { text: "", truncated: false });
  const snapshot = vi.fn(async (doc: unknown) => {
    expect(doc).toBe(KuloStateDoc);
    const { ticket } = options;
    return ticket && { conversationToTicket: { [conversationId]: ticket.id }, tickets: { [ticket.id]: ticket } };
  });
  const api = { conversationId, callId: options.callId ?? "call-1", env: options.env, diagnostic, retainedOutput, snapshot } as unknown as ToolExecutionApi;
  return { api, diagnostic, retainedOutput, snapshot };
}

function applyWrap(extension: Extension, tool: ToolRegistration): ToolRegistration {
  const wrapper = extension.wraps?.find((wrap): wrap is Extract<Wrap, { tool: string }> => "tool" in wrap && wrap.tool === tool.name);
  if (!wrapper) throw new Error(`No wrapper for ${tool.name}`);
  return wrapper.wrap(tool);
}

function overflowTool(execute: ToolRegistration["execute"], options: Partial<WorkerOverflowWrapOptions> = {}, name = "bash"): ToolRegistration {
  return applyWrap(createWorkerOverflowWrapExtension({ redact: (text) => text, ...options }), {
    name, description: "Output fixture", parameters: obj({}, { open: true }), execute,
  });
}

function runTool(tool: ToolRegistration, api: ToolExecutionApi, args = {}) {
  return tool.execute(args, api, context);
}

function elapsedClock(ms: number): () => number {
  return vi.fn<() => number>().mockReturnValueOnce(20_000).mockReturnValue(20_000 + ms);
}

function textResult(text: string): ToolExecutionResult {
  return { output: [{ type: "text", text }] };
}

function outputText(result: ToolExecutionResult): string {
  return result.output?.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") ?? "";
}

function expectValidText(text: string, maxBytes = WORKER_OVERFLOW_TOTAL_CAP_BYTES, maxLines = WORKER_OVERFLOW_TOTAL_CAP_LINES) {
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxBytes);
  expect(text.split("\n").length).toBeLessThanOrEqual(maxLines);
  expect(Buffer.from(text).toString("utf8")).toBe(text);
  expect(text).not.toContain("\uFFFD");
}

describe("shell timeout policy and telemetry", () => {
  it.each([
    ["worker", false, 120, 1800], ["worker", true, 120, 1800],
    ["orchestrator", false, 60, 300], ["orchestrator", true, 120, 600],
  ] as const)("resolves %s policy (trusted=%s)", (role, trusted, defaultSeconds, maxSeconds) => {
    expect(resolveShellTimeoutPolicy(role, trusted)).toEqual({ defaultSeconds, minSeconds: 1, maxSeconds });
  });

  it("keeps byte-identical open schemas across trust changes and uses the live policy to execute", async () => {
    let trustMode: ExecutionTrustMode = "sandboxed";
    const getExecutionTrustMode = vi.fn(() => trustMode);
    const extension = createOrchestratorBashWrapExtension({ getExecutionTrustMode });
    expect(extension.name).toBe("kulo-orchestrator-bash");
    const execute = vi.fn(async (_args: unknown) => stdout);
    const base: ToolRegistration = {
      ...createBashTool(), execute, replay: "safe", executionMode: "sequential", callers: ["model"],
      deferred: true, prepareArguments: (args) => args,
    };
    const sandboxed = applyWrap(extension, base);
    trustMode = "trusted";
    const trusted = applyWrap(extension, base);
    expect(getExecutionTrustMode).not.toHaveBeenCalled();
    expect(trusted.description).toBe(sandboxed.description);
    expect(JSON.stringify(trusted.parameters)).toBe(JSON.stringify(sandboxed.parameters));
    const checker = compile(trusted.parameters as JsonSchema).check;
    expect(checker({ command: "echo test", extra: true })).toBe(true);
    expect(checker({ command: "echo test", timeout: "5" })).toBe(false);
    const timeoutDescription = JSON.stringify(trusted.parameters);
    for (const text of [timeoutDescription, trusted.description]) {
      expect(text).toContain("Sandboxed mode defaults to 60s with a 300s maximum");
      expect(text).toContain("Trusted mode defaults to 120s with a 600s maximum");
      expect(text).not.toMatch(/no default timeout|Optionally provide a timeout/);
    }
    expect(trusted.description).toContain("nohup CMD > LOG 2>&1 &");
    expect(trusted.description).toContain("terminates the process group");
    expect(trusted.description).toBe(applyWrap(extension, trusted).description);
    for (const key of ["structuredOutputSchema", "outputLimits", "replay", "executionMode", "callers", "deferred", "prepareArguments"] as const) {
      expect(trusted[key]).toBe(base[key]);
    }

    const { api, diagnostic } = toolApi();
    const args = Object.freeze({ command: "echo test", timeout: 9999, extra: true });
    await runTool(trusted, api, args);
    await runTool(sandboxed, api, { command: "echo test" });
    trustMode = "sandboxed";
    await runTool(trusted, api, args);
    await runTool(sandboxed, api, { command: "echo test" });
    expect(execute.mock.calls.map(([input]) => input)).toEqual([
      { ...args, timeout: 600 }, { command: "echo test", timeout: 120 },
      { ...args, timeout: 300 }, { command: "echo test", timeout: 60 },
    ]);
    expect(diagnostic.mock.calls.map(([diag]) => diag.message)).toEqual([
      expect.stringContaining("timeout_clamped=9999->600s max=600s"),
      expect.stringContaining("timeout_clamped=9999->300s max=300s"),
    ]);
  });

  it("wraps both shell names and describes PowerShell's process tree and worker timeout range", () => {
    const extension = createWorkerBashWrapExtension();
    expect(extension.name).toBe("kulo-worker-bash");
    const powerShell = applyWrap(extension, createPowerShellTool());
    const original = { ...createBashTool(), description: "Execute Bash. Timeout in seconds (optional, no default timeout)." };
    const bash = applyWrap(extension, original);
    for (const tool of [bash, powerShell]) {
      expect(tool.description).toContain("optional, default 120s, max 1800s, range 1–1800s");
      expect(tool.description).not.toContain("no default timeout");
      expect(tool.description.match(/Timeout in seconds/g)).toHaveLength(1);
      expect(JSON.stringify(tool.parameters)).toContain("range 1–1800s");
    }
    expect(powerShell.description).toMatch(/Start-Process or Start-Job.*terminates the process tree/);
    expect(bash.description).toContain("nohup CMD > LOG 2>&1 &");
  });

  it.each([undefined, 1, 5.5, 1800])("leaves fast executions quiet with timeout %s", async (timeout) => {
    const execution = vi.fn(async (_args: unknown) => stdout);
    const tool = applyWrap(createWorkerBashWrapExtension({ now: elapsedClock(9_999) }), { ...createBashTool(), execute: execution });
    const { api, diagnostic } = toolApi();
    expect(await runTool(tool, api, { command: "true", timeout })).toBe(stdout);
    expect(execution.mock.calls[0]?.[0]).toMatchObject({ timeout: timeout ?? 120 });
    expect(diagnostic).not.toHaveBeenCalled();
  });

  it("reports slow execution once and keeps the real nonzero exit and error result", async () => {
    const original = { ...stdout, structuredOutput: { ...stdout.structuredOutput, exitCode: 7 }, isError: true, diagnostics: [otherDiagnostic] };
    const tool = applyWrap(createWorkerBashWrapExtension({ now: elapsedClock(10_000) }), { ...createBashTool(), execute: async () => original });
    const { api, diagnostic } = toolApi();
    expect(await runTool(tool, api)).toBe(original);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith({
      code: "bash_timing", severity: "info", message: "[KULO_BASH elapsed=10000ms timeout=120s exit=7]",
    });
  });

  it.each([[9999, 1800], [0, 1], [-5, 1], [NaN, 120], [Infinity, 120], ["25", 120], [null, 120]])(
    "clamps %s to %ss and reports it even if execution is fast", async (timeout, seconds) => {
      const execute = vi.fn(async (_args: unknown) => stdout);
      const tool = applyWrap(createWorkerBashWrapExtension({ now: elapsedClock(-5) }), { ...createBashTool(), execute });
      const { api, diagnostic } = toolApi();
      expect(await runTool(tool, api, { command: "true", timeout })).toBe(stdout);
      expect(execute.mock.calls[0]?.[0]).toEqual({ command: "true", timeout: seconds });
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith({
        code: "bash_timeout_clamped", severity: "info",
        message: `[KULO_BASH elapsed=0ms timeout=${seconds}s timeout_clamped=${String(timeout)}->${seconds}s max=1800s exit=0]`,
      });
    },
  );

  it.each([["bad\nvalue", "bad\\nvalue"], [{ toString: null }, "<invalid>"]])("keeps diagnostic metadata on one line for malformed input (%#)", async (timeout, rendered) => {
    const tool = applyWrap(createWorkerBashWrapExtension(), { ...createBashTool(), execute: async () => stdout });
    const { api, diagnostic } = toolApi();
    expect(await runTool(tool, api, { timeout })).toBe(stdout);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: expect.stringMatching(/^\[KULO_BASH [^\r\n]+\]$/),
    }));
    expect(diagnostic.mock.calls[0]?.[0].message).toContain(`timeout_clamped=${rendered}->120s`);
  });

  it("skips timing when the inner guard blocks and omits exit when there is no numeric exit code", async () => {
    const guard = { ...textResult("Guard blocked"), isError: true };
    const execute = vi.fn().mockResolvedValueOnce(guard).mockResolvedValueOnce({ structuredOutput: { exitCode: "not-an-exit" } });
    const tool = applyWrap(createWorkerBashWrapExtension({ slowThresholdMs: 0 }), { ...createBashTool(), execute });
    const { api, diagnostic } = toolApi();
    expect(await runTool(tool, api, { timeout: 0 })).toBe(guard);
    expect(diagnostic).not.toHaveBeenCalled();
    await runTool(tool, api);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith({ code: "bash_timing", severity: "info", message: expect.not.stringContaining("exit=") });
  });

  it.each([
    ["bash", createBashTool(), new Error("Command timed out after 1800 seconds"), "nohup CMD > LOG 2>&1 &"],
    ["powershell", createPowerShellTool(), new ExecutionError("timeout", "Execution exceeded its limit"), "Start-Process or Start-Job"],
  ])("reports and rethrows the original timeout from %s", async (_name, base, error, hint) => {
    const tool = applyWrap(createWorkerBashWrapExtension({ now: elapsedClock(243.8) }), {
      ...base, execute: async () => { throw error; },
    });
    const { api, diagnostic } = toolApi();
    await expect(runTool(tool, api, { timeout: 9999 })).rejects.toBe(error);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith({
      severity: "info", code: "bash_timing",
      message: `[KULO_BASH timed_out elapsed=244ms timeout=1800s timeout_clamped=9999->1800s max=1800s detached_hint="${hint}"]`,
    });
  });

  it.each([false, true])("preserves non-timeout and caller-aborted errors (aborted=%s)", async (aborted) => {
    const parent = withCancel(context);
    const error = aborted ? new ExecutionError("timeout", "Cancelled by caller") : new Error("Command timed out afterward is not a timeout");
    const tool = applyWrap(createWorkerBashWrapExtension(), {
      ...createBashTool(), execute: async () => { if (aborted) parent.cancel(); throw error; },
    });
    const { api, diagnostic } = toolApi();
    await expect(tool.execute({ command: "true" }, api, parent.context)).rejects.toBe(error);
    expect(diagnostic).not.toHaveBeenCalled();
  });
});

describe("worker overflow before the environment spills", () => {
  it("allows exactly bash, powershell and web_fetch and returns small results by identity", async () => {
    const extension = createWorkerOverflowWrapExtension({ redact: (text) => text });
    expect(extension.name).toBe("kulo-worker-overflow");
    expect([...WORKER_OVERFLOW_WRAPPED_TOOLS]).toEqual(["bash", "powershell", "web_fetch"]);
    expect(extension.wraps?.map((wrap) => "tool" in wrap && wrap.tool)).toEqual(["bash", "powershell", "web_fetch"]);
    const result = Object.freeze({ ...textResult("x".repeat(WORKER_OVERFLOW_THRESHOLD_BYTES)), details: { source: "fixture" } });
    const { api, snapshot, retainedOutput } = toolApi({ retained: { text: "unrelated stream", truncated: true } });
    const tool = overflowTool(async (_args, proxy) => { proxy.diagnostic(otherDiagnostic); return result; });
    const diagnostic = vi.mocked(api.diagnostic);
    expect(await runTool(tool, api)).toBe(result);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(otherDiagnostic);
    expect(snapshot).not.toHaveBeenCalled();
    expect(retainedOutput).not.toHaveBeenCalled();
  });

  it.each(["bash", "web_fetch"])("persists redacted %s output and keeps disjoint Unicode windows", async (name) => {
    const directory = scratchDirectory();
    const local = new NodeExecutionEnv({ cwd: directory });
    const write = vi.spyOn(local, "writeFile");
    const known = "test-registered-overflow-value";
    const recognized = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    const body = `HEAD ${known} ${"汉🙂".repeat(5050)} MIDDLE ${recognized} END`;
    const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
    const original: ToolExecutionResult = { output: [{ type: "text", text: body }, image], details: { preserved: true } };
    const onEvent = vi.fn();
    const tool = overflowTool(async () => original, {
      redact: (text) => text.replaceAll(known, "[registered value removed]"), isKnownSecret: (text) => text.includes(known), onEvent,
    }, name);
    const { api } = toolApi({ env: local, ticket: ticketFor(conversationId, directory) });
    const result = await runTool(tool, api);
    const [file] = readdirSync(path.join(directory, WORKER_OVERFLOW_DIR_NAME));
    expect(file).toMatch(/^T-17_fixture-[a-f0-9]{24}\.log$/);
    const saved = path.join(directory, WORKER_OVERFLOW_DIR_NAME, file!);
    const disk = readFileSync(saved, "utf8");
    expect(disk).not.toContain(known);
    expect(disk).not.toContain(recognized);
    expect(disk).toContain("[registered value removed]");
    expect(disk).toContain("MIDDLE");
    expect(write).toHaveBeenCalledExactlyOnceWith(saved, disk, context);
    expect(result.details).toBe(original.details);
    expect(result.output?.[1]).toBe(image);
    const preview = outputText(result);
    const [head, marker, tail] = preview.split("\n\n");
    expect(head).toMatch(/^HEAD /);
    expect(tail).toMatch(/ END$/);
    expect(disk.startsWith(head!)).toBe(true);
    expect(disk.endsWith(tail!)).toBe(true);
    const omitted = Buffer.byteLength(disk) - Buffer.byteLength(head!) - Buffer.byteLength(tail!);
    expect(omitted).toBeGreaterThan(0);
    expect(marker).toContain(`${WORKER_OVERFLOW_MARKER_PREFIX}omitted=${omitted} bytes receipt=${file!.slice(0, -4)}`);
    expect(marker).toContain(`file=${saved}`);
    expect(marker).toMatch(/\b(read|rg)\b/);
    expect(preview).not.toContain("kulo_inspect_asset");
    expectValidText(head!, WORKER_OVERFLOW_HEAD_MAX_BYTES);
    expectValidText(tail!, WORKER_OVERFLOW_TAIL_MAX_BYTES);
    expectValidText(preview);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: "spilled", toolName: name, receiptId: file!.slice(0, -4) }));
  });

  it("reuses the same receipt on replay, accounts for its replacement, and distinguishes epochs and call IDs", async () => {
    const directory = scratchDirectory();
    const env = new NodeExecutionEnv({ cwd: directory });
    const raw = "r".repeat(30_000);
    const ticket = ticketFor(conversationId, directory);
    const tool = overflowTool(async () => textResult(raw), { ticketOverflowCapBytes: raw.length });
    const invoke = (callId?: string) => runTool(tool, toolApi({ env, ticket, callId }).api).then(outputText);
    const first = await invoke();
    expect(first).toBe(await invoke());
    const files = readdirSync(path.join(directory, WORKER_OVERFLOW_DIR_NAME));
    expect(files).toHaveLength(1);
    const receipt = (text: string) => /receipt=([^\s\]]+)/.exec(text)?.[1];
    expect(first).toContain("file=");
    const otherCall = await invoke("call-2");
    expect(receipt(otherCall)).not.toBe(receipt(first));
    expect(otherCall).not.toContain("file=");
    ticket.runEpoch++;
    const otherEpoch = await invoke();
    expect(receipt(otherEpoch)).not.toBe(receipt(first));
    expect(otherEpoch).not.toContain("file=");
  });

  it("enforces the 20 MiB directory cap across concurrent calls", async () => {
    const directory = scratchDirectory();
    const env = new NodeExecutionEnv({ cwd: directory });
    const overflowDir = path.join(directory, WORKER_OVERFLOW_DIR_NAME);
    const raw = "r".repeat(36_000);
    mkdirSync(overflowDir);
    const existing = path.join(overflowDir, "existing.log");
    writeFileSync(existing, "");
    truncateSync(existing, WORKER_OVERFLOW_TICKET_DIR_CAP_BYTES - raw.length);
    mkdirSync(path.join(overflowDir, "subdirectory"));
    const ticket = ticketFor(conversationId, directory);
    const tool = overflowTool(async () => textResult(raw));
    const results = await Promise.all(["first", "second"].map(async (callId) =>
      outputText(await runTool(tool, toolApi({ env, ticket, callId }).api))));
    expect(results.filter((text) => text.includes("file="))).toHaveLength(1);
    expect(results.filter((text) => text.includes("degraded=storage_unavailable"))).toHaveLength(1);
    expect(readdirSync(overflowDir)).toHaveLength(3);
  });

  it.each(["missing scratch", "missing environment", "failed snapshot", "failed write"])("keeps a bounded preview with %s", async (failure) => {
    const directory = scratchDirectory();
    const env = new NodeExecutionEnv({ cwd: directory });
    if (failure === "failed write") vi.spyOn(env, "writeFile").mockResolvedValue(err(new FileError("permission_denied", "Fixture write refused")));
    const ticket = ticketFor(conversationId, failure === "missing scratch" ? undefined : directory);
    const { api, snapshot } = toolApi({ env: failure === "missing environment" ? undefined : env, ticket });
    if (failure === "failed snapshot") snapshot.mockRejectedValue(new Error("Fixture snapshot failed"));
    const big = `FIRST\n${"line\n".repeat(2_200)}LAST`;
    const tool = overflowTool(async () => textResult(big), { totalCapBytes: 512, totalCapLines: 16 });
    const preview = outputText(await runTool(tool, api));
    expect(preview).toMatch(/^FIRST/);
    expect(preview).toMatch(/LAST$/);
    expect(preview).toContain("degraded=storage_unavailable");
    expect(preview).not.toContain(" file=");
    expectValidText(preview, 512, 16);
  });

  it("does not follow an existing overflow directory symlink", async () => {
    const directory = scratchDirectory();
    const external = scratchDirectory();
    symlinkSync(external, path.join(directory, WORKER_OVERFLOW_DIR_NAME), "dir");
    const { api } = toolApi({ env: new NodeExecutionEnv({ cwd: directory }), ticket: ticketFor(conversationId, directory) });
    const tool = overflowTool(async () => textResult("body".repeat(9000)));
    const preview = outputText(await runTool(tool, api));
    expect(preview).not.toContain("file=");
    expect(readdirSync(external)).toEqual([]);
  });

  it.each([
    { redact: (text: string) => `changed ${text}` },
    { redact: () => { throw new Error("Fixture redaction failed"); } },
    { isKnownSecret: (text: string) => text.includes("fixture-private") },
  ])("fails closed when two-pass redaction does not verify (%#)", async (options) => {
    const directory = scratchDirectory();
    const env = new NodeExecutionEnv({ cwd: directory });
    const { api, snapshot } = toolApi({ env, ticket: ticketFor(conversationId, directory) });
    const tool = overflowTool(async () => textResult(`fixture-private ${"x".repeat(30_000)}`), options);
    const preview = outputText(await runTool(tool, api));
    expect(preview).toMatch(/^\[KULO_WORKER_OVERFLOW .*degraded=redaction_verification_failed\]$/);
    expect(preview).not.toContain("fixture-private");
    expect(readdirSync(directory)).toEqual([]);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("returns redacted output inline when redaction brings it below both thresholds", async () => {
    const { api, snapshot } = toolApi();
    const original = `long redaction sample ${"big ".repeat(8000)}`;
    const redact = (text: string) => text === original ? "safe short text" : text;
    const tool = overflowTool(async () => textResult(original), { redact }, "web_fetch");
    expect(outputText(await runTool(tool, api))).toBe("safe short text");
    expect(snapshot).not.toHaveBeenCalled();
  });

  it.each([false, true])("uses structured output when no retained text is available (has buffer=%s)", async (hasBuffer) => {
    const structuredOutput = { exitCode: 0, truncated: false, output: `FIRST ${"z".repeat(26_000)} LAST` };
    const { api } = toolApi();
    const tool = overflowTool(async () => ({ structuredOutput }));
    const result = await runTool(tool, hasBuffer ? api : { ...api, retainedOutput: undefined as never });
    expect(outputText(result)).toMatch(/^FIRST .*\n\n\[KULO_WORKER_OVERFLOW .*\n\n.* LAST$/);
    expect(result.structuredOutput).toBe(structuredOutput);
  });
});

function binaryReader(content: string, maxChunk = Infinity) {
  const bytes = Buffer.from(content);
  const read = vi.fn<BinaryReader["read"]>(async (offset, length) => ok(bytes.subarray(offset, offset + Math.min(length, maxChunk))));
  const close = vi.fn<BinaryReader["close"]>(async () => {});
  const value = { read, close } as unknown as BinaryReader;
  const openBinaryReader = vi.fn<ExecutionEnv["openBinaryReader"]>(async () => ok(value));
  return { value, read, close, openBinaryReader };
}

describe("worker overflow after the environment spills", () => {
  const retainedLine = `tail 行🙂 ${"x ".repeat(121)}\n`;
  const retainedTail = `${retainedLine.repeat(196)}FAILURE SUMMARY`;

  it("fills the 48 KiB preview budget with recovered head and retained tail", async () => {
    const head = `head 行🙂 ${"h ".repeat(121)}\n`.repeat(40);
    const { openBinaryReader } = binaryReader(head);
    const { api } = toolApi({ env: { openBinaryReader }, retained: { text: retainedTail, truncated: true } });
    const tool = overflowTool(async () => ({ diagnostics: [spillDiagnostic("/spill")] }));
    const text = outputText(await runTool(tool, api));

    expect(text.startsWith(`${head}\n\n${WORKER_OVERFLOW_MARKER_PREFIX}omitted=unknown preview=head-tail`)).toBe(true);
    expect(text).toMatch(/FAILURE SUMMARY$/);
    expect(Buffer.byteLength(text)).toBeGreaterThan(WORKER_OVERFLOW_TOTAL_CAP_BYTES - Buffer.byteLength(retainedLine));
    expectValidText(text);
  });

  it("keeps more than 40 KiB of retained tail when spill recovery is unavailable", async () => {
    const { api } = toolApi({ env: {}, retained: { text: retainedTail, truncated: true } });
    const tool = overflowTool(async () => ({ diagnostics: [spillDiagnostic("/spill")] }));
    const text = outputText(await runTool(tool, api));
    const [marker, tail = ""] = text.split("\n\n");

    expect(marker).toContain("preview=tail-only");
    expect(tail).toMatch(/FAILURE SUMMARY$/);
    expect(Buffer.byteLength(tail)).toBeGreaterThan(40 * 1024);
    expectValidText(text);
  });

  it.each(["structured", "buffered diagnostic", "returned diagnostic"])("opens the spill from %s with noFollow and bounds partial reads", async (source) => {
    const spill = "/env/output.log";
    const body = `RECOVER THIS\n${"head 行🙂\n".repeat(2_000)}`;
    const { read, close, openBinaryReader } = binaryReader(body, 3011);
    const tail = `${"tail 行🙂\n".repeat(2_300)}KEEP THIS TAIL`;
    const { api, diagnostic } = toolApi({ env: { openBinaryReader }, retained: { text: tail, truncated: true } });
    const tool = overflowTool(async (_args, proxy) => {
      proxy.diagnostic(otherDiagnostic);
      if (source !== "returned diagnostic") proxy.diagnostic(spillDiagnostic(source === "structured" ? "/other/output.log" : spill));
      return {
        structuredOutput: { output: tail, truncated: true, exitCode: 0, ...(source === "structured" && { fullOutputPath: spill }) },
        ...(source === "returned diagnostic" && { diagnostics: [spillDiagnostic(spill)] }),
      };
    });
    const result = await runTool(tool, api);
    expect(openBinaryReader).toHaveBeenCalledExactlyOnceWith(spill, { noFollow: true }, expect.objectContaining({ abortSignal: expect.any(AbortSignal) }));
    let offset = 0;
    for (const [at, length] of read.mock.calls) {
      expect(at).toBe(offset);
      expect(length).toBe(WORKER_OVERFLOW_HEAD_READ_MAX_BYTES - offset);
      offset += Math.min(length, 3011);
    }
    expect(offset).toBe(WORKER_OVERFLOW_HEAD_READ_MAX_BYTES);
    expect(close).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ abortSignal: undefined }));
    const text = outputText(result);
    const [head, rest] = text.split(WORKER_OVERFLOW_MARKER_PREFIX);
    expect(head).toMatch(/^RECOVER THIS\n(?:head 行🙂\n)+\n\n$/);
    expect(Buffer.byteLength(head!) - 2).toBeLessThanOrEqual(WORKER_OVERFLOW_HEAD_MAX_BYTES);
    expect(rest).toContain(`omitted=unknown preview=head-tail file=${spill}`);
    expect(rest).toMatch(/KEEP THIS TAIL$/);
    expectValidText(text);
    expect(diagnostic.mock.calls.map(([diag]) => diag.code)).toEqual(source === "returned diagnostic" ? ["test_notice"] : ["test_notice", "full_output"]);
    if (source === "returned diagnostic") expect(result.diagnostics).toEqual([spillDiagnostic(spill)]);
  });

  it.each([1, 2, 3])("discards %s trailing bytes of an incomplete UTF-8 sequence", async (boundary) => {
    const prefix = "头部🙂";
    const { openBinaryReader, close } = binaryReader(`${prefix}🐈remaining`, 2);
    const { api } = toolApi({ env: { openBinaryReader }, retained: { text: "end", truncated: true } });
    const tool = overflowTool(async () => ({ diagnostics: [spillDiagnostic("/spill")] }), {
      headReadMaxBytes: Buffer.byteLength(prefix) + boundary,
    });
    const text = outputText(await runTool(tool, api));
    expect(text.split("\n\n")[0]).toBe(prefix);
    expect(text).toContain("preview=head-tail");
    expectValidText(text);
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(["head", "tail"])("strips every spill pointer when a known secret is in the %s", async (location) => {
    const secret = "fixture-known-credential";
    const file = "/env/sensitive-output.log";
    const head = `HEAD ${location === "head" ? secret : "clean"}\n`;
    const tail = `TAIL ${location === "tail" ? secret : "clean"}`;
    const { openBinaryReader, close } = binaryReader(head);
    const { api, diagnostic } = toolApi({ env: { openBinaryReader }, retained: { text: tail, truncated: true } });
    const structuredOutput = { output: tail, exitCode: 4, truncated: true, fullOutputPath: file };
    const tool = overflowTool(async (_args, proxy) => {
      proxy.diagnostic(spillDiagnostic(file));
      proxy.diagnostic(otherDiagnostic);
      return { structuredOutput, diagnostics: [spillDiagnostic(file), otherDiagnostic] };
    }, { isKnownSecret: (text) => text.includes(secret), redact: (text) => text.replaceAll(secret, "[hidden]") });
    const result = await runTool(tool, api);
    const preview = outputText(result);
    expect(preview).toContain("[hidden]");
    expect(preview).not.toContain(secret);
    expect(preview).not.toContain("file=");
    expect(JSON.stringify(result)).not.toContain(file);
    expect(result.structuredOutput).toMatchObject({ exitCode: 4, truncated: true });
    expect(structuredOutput.fullOutputPath).toBe(file);
    expect(result.diagnostics).toEqual([otherDiagnostic]);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(otherDiagnostic);
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([false, true])("preserves thrown errors and only reports a safe buffered path (secret=%s)", async (sensitive) => {
    const secret = "registered-secret-fixture";
    const error = new Error("original execution failure");
    const { api, diagnostic } = toolApi({ retained: { text: sensitive ? secret : "output", truncated: true } });
    const tool = overflowTool(async (_args, proxy) => {
      proxy.diagnostic(spillDiagnostic("/spill"));
      proxy.diagnostic(otherDiagnostic);
      throw error;
    }, { isKnownSecret: (text) => text.includes(secret) });
    await expect(runTool(tool, api)).rejects.toBe(error);
    expect(diagnostic.mock.calls.flat()).toEqual(sensitive ? [otherDiagnostic] : [otherDiagnostic, spillDiagnostic("/spill")]);
  });

  it.each(["missing", "not_supported", "invalid", "offline", "throws", "no spill path"])("uses an honest tail-only marker when recovery is %s", async (failure) => {
    const openBinaryReader = vi.fn<ExecutionEnv["openBinaryReader"]>(async () => {
      if (failure === "throws") throw new Error("Fixture transport failure");
      const code = failure === "not_supported" || failure === "invalid" ? failure : "unknown";
      return err(new FileError(code, `Fixture ${failure}`, "/spill"));
    });
    const { api, diagnostic } = toolApi({
      env: failure === "missing" ? {} : { openBinaryReader }, retained: { text: "retained tail", truncated: true },
    });
    const tool = overflowTool(async (_args, proxy) => {
      if (failure !== "no spill path") proxy.diagnostic(spillDiagnostic("/spill"));
      return {};
    });
    const text = outputText(await runTool(tool, api));
    expect(text).toMatch(/^\[KULO_WORKER_OVERFLOW omitted=unknown preview=tail-only/);
    expect(text).toMatch(/\n\nretained tail$/);
    expect(openBinaryReader).toHaveBeenCalledTimes(Number(failure !== "missing" && failure !== "no spill path"));
    if (failure !== "no spill path") expect(diagnostic).toHaveBeenCalledExactlyOnceWith(spillDiagnostic("/spill"));
  });

  it("aborts a hung read after one second and awaits reader closure with an uncancelled context", async () => {
    vi.useFakeTimers();
    try {
      const { read, close, openBinaryReader } = binaryReader("unused fixture");
      read.mockImplementation(() => new Promise(() => {}));
      const { api } = toolApi({ env: { openBinaryReader }, retained: { text: "TAIL", truncated: true } });
      const tool = overflowTool(async () => ({ diagnostics: [spillDiagnostic("/spill")] }));
      const pending = runTool(tool, api);
      await vi.advanceTimersByTimeAsync(WORKER_OVERFLOW_HEAD_READ_TIMEOUT_MS - 1);
      expect(read).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(outputText(await pending)).toMatch(/preview=tail-only.*\n\nTAIL$/);
      const headContext = read.mock.calls[0]?.[2];
      expect(headContext?.abortSignal?.aborted).toBe(true);
      expect(close).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ abortSignal: undefined }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a reader that arrives after the open deadline", async () => {
    vi.useFakeTimers();
    try {
      const { close, value, openBinaryReader, read } = binaryReader("unused fixture");
      let release!: (result: Awaited<ReturnType<ExecutionEnv["openBinaryReader"]>>) => void;
      openBinaryReader.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
      const { api } = toolApi({ env: { openBinaryReader }, retained: { text: "TAIL", truncated: true } });
      const tool = overflowTool(async () => ({ diagnostics: [spillDiagnostic("/spill")] }), { headReadTimeoutMs: 50 });
      const pending = runTool(tool, api);
      await vi.advanceTimersByTimeAsync(50);
      expect(outputText(await pending)).toContain("preview=tail-only");
      release(ok(value));
      await Promise.resolve();
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ abortSignal: undefined }));
    } finally {
      vi.useRealTimers();
    }
  });
});

async function runHarness(env: ExecutionEnv, extensions: Extension[], tools: ToolRegistration[], calls: ToolCall[]) {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "shell-overflow-fixtures", tools }));
  for (const extension of extensions) registry.install(extension);
  const provider = fauxProvider({ provider: "shell-overflow", models: [{ id: "test", contextWindow: 128_000 }] });
  const requests: TranscriptContext[] = [];
  provider.setResponses([
    (request) => { requests.push(request); return fauxAssistantMessage(calls, { stopReason: "toolUse" }); },
    (request) => { requests.push(request); return fauxAssistantMessage("Finished fixture"); },
  ]);
  const models = createModels();
  models.setProvider(provider.provider);
  const report = vi.fn();
  const storage = new MemoryStorage();
  const harness = await Harness.open(storage, { registry, models, env: () => env, settings: { compaction: { enabled: false } }, onReport: report }, context);
  onTestFinished(() => harness.close(context));
  const chat = await harness.root(context, {
    agent: { model: { provider: "shell-overflow", modelId: "test" } },
    async init(tx, id) {
      const state = await tx.doc(KuloStateDoc);
      const ticket = ticketFor(id, env.cwd);
      state.conversationToTicket[String(id)] = ticket.id;
      state.tickets[ticket.id] = ticket;
    },
  });
  const submission = await chat.submit({ type: "input", content: "Run the fixture tools" }, context);
  expect((await submission.wait(context)).status).toBe("done");
  await chat.waitForIdle(context);
  const view = await chat.context(context);
  expect(report).not.toHaveBeenCalled();
  expect(requests).toHaveLength(2);
  return { storage, chat, view, requests };
}

function findToolResult(run: Awaited<ReturnType<typeof runHarness>>, name: string) {
  const entry = run.view.entries.find((candidate) => ToolResultEntry.is(candidate) &&
    candidate.model?.some((message) => message.role === "toolResult" && message.toolName === name));
  if (!entry || !ToolResultEntry.is(entry)) throw new Error(`Missing result entry for ${name}`);
  const message = entry.model?.find((item) => item.role === "toolResult");
  if (message?.role !== "toolResult") throw new Error(`Missing result content for ${name}`);
  return { message, diagnostics: entry.data?.diagnostics ?? [], text: outputText({ output: message.content }) };
}

describe("installed pi-durable Harness and ToolTask", () => {
  it.each(["bash-first", "overflow-first"])("keeps recovered head and redacts both windows in %s order", async (order) => {
    const directory = scratchDirectory();
    const env = new NodeExecutionEnv({ cwd: directory });
    const spill = path.join(directory, "environment-spill.log");
    vi.spyOn(env, "createTempFile").mockImplementation(async () => { writeFileSync(spill, ""); return ok(spill); });
    const openBinaryReader = vi.spyOn(env, "openBinaryReader");
    const headToken = "only_hook_knows_head_fixture_ABC";
    const tailToken = "only_hook_knows_tail_fixture_XYZ";
    const middle = order === "bash-first" ? "wide 漢字🙂 text\n".repeat(3_500) : "row\n".repeat(2_100);
    const body = `BEGIN ${headToken}\n${middle}END ${tailToken}`;
    writeFileSync(path.join(directory, "fixture.log"), body);
    const telemetry = createWorkerBashWrapExtension();
    const overflow = createWorkerOverflowWrapExtension({ redact: (text) => text });
    const wrapperOrder = order === "bash-first" ? [telemetry, overflow] : [overflow, telemetry];
    let beforeRedaction = "";
    const capture = defineExtension({ name: "observe-before-redaction", hooks: [hook(ToolTask, {
      afterTool(_call, result) { beforeRedaction = outputText(result); return undefined; },
    })] });
    const redact = (text: string) => text.replaceAll(headToken, "[hidden head]").replaceAll(tailToken, "[hidden tail]");
    const run = await runHarness(env, [...wrapperOrder, capture, createCredentialRedactionExtension(redact)],
      [createBashTool()], [fauxToolCall("bash", { command: "cat fixture.log", timeout: 9999 })]);

    // resolveAgent skips the absent PowerShell tool and offers the decorated Bash registration.
    const request = run.requests[0]!;
    const offered = request.messages.flatMap((item) => item.role === "system" ? item.toolsAdded ?? [] : []);
    expect(offered.map((tool) => tool.name)).toEqual(["bash"]);
    expect(offered[0]?.description).toContain("default 120s, max 1800s");
    expect(openBinaryReader).toHaveBeenCalledExactlyOnceWith(spill, { noFollow: true }, expect.anything());
    expect(readFileSync(spill, "utf8")).toBe(body);
    expect(beforeRedaction).toContain(headToken);
    expect(beforeRedaction).toContain(tailToken);
    const { message, diagnostics } = findToolResult(run, "bash");
    const next = run.requests[1]?.messages.find((item) => item.role === "toolResult");
    if (next?.role !== "toolResult") throw new Error("Next model request received no tool result");
    for (const output of [message.content, next.content]) {
      const preview = output[0];
      expect(preview).toMatchObject({ type: "text", text: expect.stringMatching(/^BEGIN \[hidden head\]/) });
      if (preview?.type !== "text") throw new Error("The recovered preview was not text");
      expect(preview.text).toContain(WORKER_OVERFLOW_MARKER_PREFIX);
      expect(preview.text).toMatch(/END \[hidden tail\]$/);
      expectValidText(preview.text);
      expect(JSON.stringify(output)).not.toContain(headToken);
      expect(JSON.stringify(output)).not.toContain(tailToken);
    }
    expect(diagnostics.filter((diag) => diag.code === "bash_timeout_clamped")).toEqual([
      { code: "bash_timeout_clamped", severity: "info", message: expect.stringMatching(/^\[KULO_BASH .*timeout=1800s.*exit=0\]$/) },
    ]);
    expect(diagnostics.filter((diag) => diag.code === "full_output")).toEqual([spillDiagnostic(spill)]);
    expect(diagnostics.some((diag) => diag.code === "truncated")).toBe(false);
  });

  it("uses live ticket state for Zone A and leaves a 35 KiB read result untouched", async () => {
    const directory = scratchDirectory();
    const env = new NodeExecutionEnv({ cwd: directory });
    const large = `READ BEGIN\n${"x".repeat(35 * 1024 - 20)}\nREAD END`;
    writeFileSync(path.join(directory, "fixture.log"), large);
    const run = await runHarness(env, [createWorkerOverflowWrapExtension({ redact: (text) => text })],
      [createBashTool(), createReadTool()], [fauxToolCall("bash", { command: "cat fixture.log" }), fauxToolCall("read", { path: "fixture.log" })]);
    const read = findToolResult(run, "read");
    expect(read.text).toBe(large);
    expect(read.diagnostics).toEqual([]);
    const bash = findToolResult(run, "bash");
    expect(bash.text).toContain(WORKER_OVERFLOW_MARKER_PREFIX);
    expect(bash.text).toContain("file=");
    const overflowDir = path.join(directory, WORKER_OVERFLOW_DIR_NAME);
    const files = readdirSync(overflowDir);
    expect(files).toHaveLength(1);
    expect(readFileSync(path.join(overflowDir, files[0]!), "utf8")).toBe(large);
  });

  it("keeps the ToolTask failed with its streamed output and one spill diagnostic on timeout", async () => {
    const directory = scratchDirectory();
    const env = new NodeExecutionEnv({ cwd: directory });
    const spill = path.join(directory, "timeout-spill.log");
    writeFileSync(spill, "PARTIAL SHELL OUTPUT");
    const exec = vi.spyOn(env, "exec").mockImplementation(async (_command, options, ctx) => {
      await options?.onOutput?.("PARTIAL SHELL OUTPUT", ctx, { stream: "stdout" });
      const error = new ExecutionError("timeout", "fixture timeout");
      error.spillPath = spill;
      return err(error);
    });
    const run = await runHarness(env, [createWorkerOverflowWrapExtension({ redact: (text) => text }), createWorkerBashWrapExtension()],
      [createBashTool()], [fauxToolCall("bash", { command: "true" })]);
    expect(exec).toHaveBeenCalledExactlyOnceWith("true", expect.objectContaining({ timeout: 120 }), expect.anything());
    const result = findToolResult(run, "bash");
    expect(result.message.isError).toBe(true);
    expect(result.text).toMatch(/^PARTIAL SHELL OUTPUT/);
    expect(result.diagnostics.filter((diag) => diag.code === "full_output")).toEqual([spillDiagnostic(spill)]);
    expect(result.diagnostics).toContainEqual({ code: "bash_timing", severity: "info", message: expect.stringContaining("[KULO_BASH timed_out") });
    expect(result.diagnostics).toContainEqual({ code: "tool_error", severity: "error", message: "Command timed out after 120 seconds" });
    const { items } = await run.storage.scanTasks({ kind: ToolTask.definition.name, conversationId: run.chat.id }, 10, undefined, context);
    expect(items).toMatchObject([{ state: { outcome: { status: "failed" } } }]);
  });
});
