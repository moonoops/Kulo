import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectAcp,
  type ExternalDriverContext,
} from "../packages/env/src/external-agent-drivers.js";
import type { ExternalAgentPipeOptions } from "../packages/env/src/external-agent-rpc.js";
import {
  ExternalAgentService,
  isExternalAgentRequest,
  isExternalAgentResponse,
} from "../packages/env/src/external-agents.js";
import { isValidExternalToolRequestMessage } from "../packages/env/src/external-agent-validation.js";
import {
  assertIsolatedMainBrainCommands,
  ensureMainBrainIsolationDirs,
  isAllowedMainBrainPermission,
  launchMainBrainAcpTurn,
  MAIN_BRAIN_ISOLATION_ERROR_CODE,
  selectMainBrainPermissionChoice,
} from "../packages/env/src/main-brain-acp-host.js";
import {
  startMainBrainMcp,
  validateMainBrainToolArguments,
  type MainBrainMcpInvocation,
} from "../packages/env/src/main-brain-mcp.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        host: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("ACP Main Brain Env host, isolation gate, permissions, and MCP bridge", () => {
  it("enforces noLocalClient (fs:false, terminal:false, rejects fs/terminal with -32601), _meta.antigravity.systemPrompt.append on new & resume, and emits thought chunks", async () => {
    const cwd = tempDir("kulo-main-acp-drv-");

    for (const resumeSessionId of [undefined, "sess-existing-1"]) {
      const sent: Array<Record<string, unknown>> = [];
      let spec!: ExternalAgentPipeOptions;
      let finishExit!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { finishExit = resolve; });
      const events: Array<{ type: string; text: string }> = [];
      const complete = vi.fn();
      const onCommands = vi.fn();

      const ctx: ExternalDriverContext = {
        binding: { kind: "antigravity", envId: "local" },
        executable: process.execPath,
        cwd,
        readOnly: true,
        noLocalClient: true,
        extraArgs: ["--agent", "kulo-main", "--include-default-customizations=false", "--gemini-dir", path.join(cwd, "iso")],
        systemPromptMetaAppend: "DYNAMIC_CONTEXT_BLOCK",
        sessionId: resumeSessionId,
        prompt: "hello main brain",
        timeoutMs: 10_000,
        servers: [],
        pipe: async (opts) => {
          spec = opts;
          return {
            write(data: string) {
              for (const line of data.split("\n")) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                sent.push(msg);
                const id = msg.id as number | undefined;
                if (msg.method === "initialize" && id !== undefined) {
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: {
                        sessionCapabilities: { resume: {} },
                        mcpCapabilities: { http: true },
                        _meta: { antigravity: { systemPrompt: { append: true } } },
                      },
                    },
                  })}\n`));
                } else if ((msg.method === "session/new" || msg.method === "session/resume") && id !== undefined) {
                  const sid = resumeSessionId ?? "sess-new-1";
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: sid,
                      update: {
                        sessionUpdate: "available_commands_update",
                        availableCommands: [{ name: "plan" }, { name: "grill-me" }, { name: "learn" }],
                      },
                    },
                  })}\n`));
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { sessionId: sid, configOptions: [] },
                  })}\n`));
                } else if (msg.method === "session/prompt" && id !== undefined) {
                  const sid = resumeSessionId ?? "sess-new-1";
                  // Agent tries to invoke fs/read_text_file and terminal/create — both MUST get -32601!
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    id: "fs-req-1",
                    method: "fs/read_text_file",
                    params: { sessionId: sid, path: "/etc/passwd" },
                  })}\n`));
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    id: "term-req-1",
                    method: "terminal/create",
                    params: { sessionId: sid, command: "id" },
                  })}\n`));
                  // Agent streams thought + text chunks then completes
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "pondering..." } } },
                  })}\n`));
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } },
                  })}\n`));
                  setTimeout(() => {
                    spec.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })}\n`));
                  }, 30);
                }
              }
            },
            close() { finishExit(0); },
            exited,
          };
        },
        event: (type, text) => { events.push({ type, text }); },
        session: () => {},
        submitted: () => {},
        complete,
        permission: async () => "",
        onAvailableCommands: onCommands,
      };

      const { driver } = await connectAcp(ctx);
      cleanups.push(async () => { driver.close(); });

      await waitFor(() => (complete.mock.calls.length > 0 ? true : undefined));

      // Launch args include extraArgs
      expect(spec.args).toContain("--agent");
      expect(spec.args).toContain("kulo-main");
      expect(spec.args).toContain("--include-default-customizations=false");
      expect(spec.args).toContain("--gemini-dir");

      // initialize advertises fs:false & terminal:false
      const initMsg = sent.find((m) => m.method === "initialize") as { params: { clientCapabilities: unknown } };
      expect(initMsg.params.clientCapabilities).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });

      // session/new or session/resume carries _meta.antigravity.systemPrompt.append
      const sessionMethod = resumeSessionId ? "session/resume" : "session/new";
      const sessMsg = sent.find((m) => m.method === sessionMethod) as { params: { _meta?: unknown } };
      expect(sessMsg.params._meta).toEqual({
        antigravity: { systemPrompt: { append: "DYNAMIC_CONTEXT_BLOCK" } },
      });

      // fs/read_text_file and terminal/create both rejected with JSON-RPC -32601
      const fsErr = sent.find((m) => m.id === "fs-req-1") as { error?: { code: number } };
      const termErr = sent.find((m) => m.id === "term-req-1") as { error?: { code: number } };
      expect(fsErr?.error?.code).toBe(-32601);
      expect(termErr?.error?.code).toBe(-32601);

      expect(onCommands).toHaveBeenCalledWith(["plan", "grill-me", "learn"]);
      expect(events).toContainEqual({ type: "thought", text: "pondering..." });
      expect(events).toContainEqual({ type: "message", text: "OK" });
      expect(complete).toHaveBeenCalledWith("completed");
    }
  });

  it("enforces exact-name permission allowlist (matching live agy toolCall.name and fallback title) and rejects spoofed or disallowed tools", async () => {
    expect(isAllowedMainBrainPermission("Run mcp_kulo-brain_kulo_memory", "mcp_kulo-brain_kulo_memory")).toBe(true);
    expect(isAllowedMainBrainPermission('"Node.js LTS" on Web', "search_web")).toBe(true);
    expect(isAllowedMainBrainPermission("Run mcp_kulo-brain_kulo_dispatch")).toBe(true);
    expect(isAllowedMainBrainPermission("mcp_kulo-brain_kulo_tasks")).toBe(true);
    expect(isAllowedMainBrainPermission("search_web")).toBe(true);

    // Spoofed title with disallowed stable toolName MUST be rejected!
    expect(isAllowedMainBrainPermission("Run mcp_kulo-brain_kulo_memory", "run_command")).toBe(false);
    expect(isAllowedMainBrainPermission("search_web", "mcp_1password_environments_list_secrets")).toBe(false);
    expect(isAllowedMainBrainPermission("run_command")).toBe(false);
    expect(isAllowedMainBrainPermission("read_file")).toBe(false);
    expect(isAllowedMainBrainPermission("mcp_1password_environments_list_secrets")).toBe(false);
    expect(isAllowedMainBrainPermission("mcp_kulo-brain_kulo_memory_extra")).toBe(false);
    expect(isAllowedMainBrainPermission("Run mcp_kulo-brain_kulo_memory; rm -rf /")).toBe(false);

    const choices = [
      { id: "allow_once", label: "Allow once" },
      { id: "reject_once", label: "Reject once" },
    ];
    expect(selectMainBrainPermissionChoice("Run mcp_kulo-brain_kulo_memory", choices, "mcp_kulo-brain_kulo_memory")).toBe("allow_once");
    expect(selectMainBrainPermissionChoice('"Node.js LTS" on Web', choices, "search_web")).toBe("allow_once");
    expect(selectMainBrainPermissionChoice("Run mcp_kulo-brain_kulo_memory", choices, "run_command")).toBe("reject_once");
    expect(selectMainBrainPermissionChoice("read_file", choices, "read_file")).toBe("reject_once");
    expect(selectMainBrainPermissionChoice("mcp_1password_environments_list_secrets", choices)).toBe("reject_once");

    // End-to-end permission check through launchMainBrainAcpTurn using real agy payload shapes
    const stateDir = tempDir("kulo-main-perm-");
    const sent: Array<Record<string, unknown>> = [];
    let spec!: ExternalAgentPipeOptions;
    let finishExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { finishExit = resolve; });
    const complete = vi.fn();

    const launched = await launchMainBrainAcpTurn({
      stateDir,
      executable: process.execPath,
      request: {
        operation: "run",
        binding: { kind: "antigravity", envId: "local" },
        taskId: "main-conv-1",
        runEpoch: 1,
        requestId: "req-perm-1",
        prompt: "test permissions",
        cwd: stateDir,
        readOnly: true,
        allowSubagents: false,
        timeoutMs: 10_000,
        mainBrain: {
          mode: "main_brain",
          conversationId: 1,
          turnToken: "turn-perm-1",
          agentName: "kulo-main",
        },
      },
      pipe: async (opts) => {
        spec = opts;
        return {
          write(data: string) {
            for (const line of data.split("\n")) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              sent.push(msg);
              const id = msg.id as number | undefined;
              if (msg.method === "initialize" && id !== undefined) {
                spec.onStdout(Buffer.from(`${JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } },
                })}\n`));
              } else if (msg.method === "session/new" && id !== undefined) {
                spec.onStdout(Buffer.from(`${JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "s-perm",
                    update: {
                      sessionUpdate: "available_commands_update",
                      availableCommands: [{ name: "schedule" }, { name: "plan" }, { name: "grill-me" }, { name: "learn" }],
                    },
                  },
                })}\n`));
                spec.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "s-perm", configOptions: [] } })}\n`));
              } else if (msg.method === "session/prompt" && id !== undefined) {
                const reqs: Array<{ id: string; title: string; name?: string }> = [
                  { id: "p1", name: "mcp_kulo-brain_kulo_memory", title: "Run mcp_kulo-brain_kulo_memory" },
                  { id: "p2", name: "search_web", title: '"Node.js LTS" on Web' },
                  { id: "p3", name: "run_command", title: "Run mcp_kulo-brain_kulo_memory" },
                  { id: "p4", title: "Run mcp_kulo-brain_kulo_dispatch" },
                  { id: "p5", name: "read_file", title: "read_file" },
                  { id: "p6", title: "mcp_1password_environments_list_secrets" },
                ];
                for (const r of reqs) {
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    id: r.id,
                    method: "session/request_permission",
                    params: {
                      sessionId: "s-perm",
                      toolCall: { toolCallId: r.id, ...(r.name ? { name: r.name } : {}), title: r.title },
                      options: [
                        { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
                        { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
                      ],
                    },
                  })}\n`));
                }
                setTimeout(() => {
                  spec.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })}\n`));
                }, 40);
              }
            }
          },
          close() { finishExit(0); },
          exited,
        };
      },
      toolHandler: async () => ({ ok: true }),
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete,
    });
    cleanups.push(async () => { launched.driver.close(); await launched.mcp.close(); });

    await waitFor(() => (complete.mock.calls.length > 0 ? true : undefined));

    const outcomeOf = (id: string) =>
      (sent.find((m) => m.id === id) as { result?: { outcome?: { optionId?: string } } })?.result?.outcome?.optionId;
    expect(outcomeOf("p1")).toBe("allow_once");
    expect(outcomeOf("p2")).toBe("allow_once");
    expect(outcomeOf("p3")).toBe("reject_once");
    expect(outcomeOf("p4")).toBe("allow_once");
    expect(outcomeOf("p5")).toBe("reject_once");
    expect(outcomeOf("p6")).toBe("reject_once");
  });

  it("fails closed when isolation is violated (overlapping ~/.gemini, foreign mcp_config.json, foreign/missing available_commands_update on session/new) while allowing session/resume and unknown plain built-ins", async () => {
    const fakeHome = tempDir("kulo-fake-home-");
    const userGemini = path.join(fakeHome, ".gemini");
    fs.mkdirSync(path.join(userGemini, "config", "skills", "1password-environments"), { recursive: true });
    expect(() => ensureMainBrainIsolationDirs(userGemini, "kulo-main", fakeHome)).toThrow(MAIN_BRAIN_ISOLATION_ERROR_CODE);

    // Foreign MCP config in isolated gemini dir
    const dirtyState = tempDir("kulo-dirty-gemini-");
    const dirtyConfigDir = path.join(dirtyState, "main-brain-gemini", "config");
    fs.mkdirSync(dirtyConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(dirtyConfigDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { "1password_environments": { command: "op" } } }),
    );
    expect(() => ensureMainBrainIsolationDirs(dirtyState, "kulo-main", fakeHome)).toThrow(MAIN_BRAIN_ISOLATION_ERROR_CODE);

    // Direct command checks: known built-ins & unknown plain built-in warn-only; namespaced/foreign-skill/flood fail closed
    expect(() => assertIsolatedMainBrainCommands(["schedule", "plan", "grill-me", "learn"])).not.toThrow();
    const warned: string[] = [];
    expect(() => assertIsolatedMainBrainCommands(["plan", "future-builtin"], { onUnknownBuiltin: (u) => warned.push(...u) })).not.toThrow();
    expect(warned).toEqual(["future-builtin"]);
    expect(() => assertIsolatedMainBrainCommands(["plan", "lark:im"])).toThrow(MAIN_BRAIN_ISOLATION_ERROR_CODE);
    expect(() => assertIsolatedMainBrainCommands(["plan", "1password-environments"], { foreignNames: new Set(["1password-environments"]) })).toThrow(MAIN_BRAIN_ISOLATION_ERROR_CODE);
    expect(() => assertIsolatedMainBrainCommands(Array.from({ length: 25 }, (_, i) => `cmd-${i}`))).toThrow(MAIN_BRAIN_ISOLATION_ERROR_CODE);

    // Live fail-closed on foreign available_commands_update (matching host skill in fakeHome): session/prompt MUST NOT be sent!
    const cleanState = tempDir("kulo-iso-live-");
    const sent: Array<Record<string, unknown>> = [];
    let spec!: ExternalAgentPipeOptions;
    let finishExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { finishExit = resolve; });
    const complete = vi.fn();

    await expect(
      launchMainBrainAcpTurn({
        stateDir: cleanState,
        homeDir: fakeHome,
        executable: process.execPath,
        request: {
          operation: "run",
          binding: { kind: "antigravity", envId: "local" },
          taskId: "main-conv-2",
          runEpoch: 1,
          requestId: "req-iso-1",
          prompt: "must not reach prompt",
          cwd: cleanState,
          readOnly: true,
          allowSubagents: false,
          timeoutMs: 10_000,
          mainBrain: {
            mode: "main_brain",
            conversationId: 2,
            turnToken: "turn-iso-1",
            agentName: "kulo-main",
          },
        },
        pipe: async (opts) => {
          spec = opts;
          return {
            write(data: string) {
              for (const line of data.split("\n")) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                sent.push(msg);
                const id = msg.id as number | undefined;
                if (msg.method === "initialize" && id !== undefined) {
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } },
                  })}\n`));
                } else if (msg.method === "session/new" && id !== undefined) {
                  spec.onStdout(Buffer.from(`${JSON.stringify({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: "s-dirty",
                      update: {
                        sessionUpdate: "available_commands_update",
                        availableCommands: [{ name: "plan" }, { name: "1password-environments" }],
                      },
                    },
                  })}\n`));
                  spec.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "s-dirty", configOptions: [] } })}\n`));
                }
              }
            },
            close() { finishExit(0); },
            exited,
          };
        },
        toolHandler: async () => ({ ok: true }),
        event: () => {},
        session: () => {},
        submitted: () => {},
        complete,
      }),
    ).rejects.toThrow(MAIN_BRAIN_ISOLATION_ERROR_CODE);

    expect(sent.some((m) => m.method === "session/prompt")).toBe(false);
    expect(complete).toHaveBeenCalledWith("failed", expect.stringContaining(MAIN_BRAIN_ISOLATION_ERROR_CODE));

    // P1-6: Fail closed if session/new NEVER emits available_commands_update within grace window!
    const missingCmdState = tempDir("kulo-iso-missing-");
    const sentMissing: Array<Record<string, unknown>> = [];
    await expect(
      launchMainBrainAcpTurn({
        stateDir: missingCmdState,
        homeDir: fakeHome,
        availableCommandsTimeoutMs: 120,
        executable: process.execPath,
        request: {
          operation: "run",
          binding: { kind: "antigravity", envId: "local" },
          taskId: "main-conv-3",
          runEpoch: 1,
          requestId: "req-iso-missing",
          prompt: "must fail closed when commands missing",
          cwd: missingCmdState,
          readOnly: true,
          allowSubagents: false,
          timeoutMs: 10_000,
          mainBrain: { mode: "main_brain", conversationId: 3, turnToken: "turn-iso-missing", agentName: "kulo-main" },
        },
        pipe: async (opts) => {
          let finishMissing!: (code: number) => void;
          const exitedMissing = new Promise<number>((r) => { finishMissing = r; });
          return {
            write(data: string) {
              for (const line of data.split("\n")) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                sentMissing.push(msg);
                const id = msg.id as number | undefined;
                if (msg.method === "initialize" && id !== undefined) {
                  opts.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } } })}\n`));
                } else if (msg.method === "session/new" && id !== undefined) {
                  opts.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "s-no-cmds", configOptions: [] } })}\n`));
                }
              }
            },
            close() { finishMissing(0); },
            exited: exitedMissing,
          };
        },
        toolHandler: async () => ({ ok: true }),
        event: () => {},
        session: () => {},
        submitted: () => {},
        complete: vi.fn(),
      }),
    ).rejects.toThrow(MAIN_BRAIN_ISOLATION_ERROR_CODE);
    expect(sentMissing.some((m) => m.method === "session/prompt")).toBe(false);

    // P1-6: session/resume skips waiting for available_commands_update and succeeds cleanly
    const resumeComplete = vi.fn();
    const resumed = await launchMainBrainAcpTurn({
      stateDir: missingCmdState,
      homeDir: fakeHome,
      availableCommandsTimeoutMs: 120,
      executable: process.execPath,
      request: {
        operation: "run",
        binding: { kind: "antigravity", envId: "local" },
        taskId: "main-conv-3",
        runEpoch: 2,
        requestId: "req-iso-resume",
        sessionId: "s-existing-1",
        prompt: "resume turn without available_commands_update",
        cwd: missingCmdState,
        readOnly: true,
        allowSubagents: false,
        timeoutMs: 10_000,
        mainBrain: { mode: "main_brain", conversationId: 3, turnToken: "turn-iso-resume", agentName: "kulo-main" },
      },
      pipe: async (opts) => {
        let finishResume!: (code: number) => void;
        const exitedResume = new Promise<number>((r) => { finishResume = r; });
        return {
          write(data: string) {
            for (const line of data.split("\n")) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              const id = msg.id as number | undefined;
              if (msg.method === "initialize" && id !== undefined) {
                opts.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } } })}\n`));
              } else if (msg.method === "session/resume" && id !== undefined) {
                opts.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "s-existing-1", configOptions: [] } })}\n`));
              } else if (msg.method === "session/prompt" && id !== undefined) {
                opts.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })}\n`));
              }
            }
          },
          close() { finishResume(0); },
          exited: exitedResume,
        };
      },
      toolHandler: async () => ({ ok: true }),
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: resumeComplete,
    });
    cleanups.push(async () => { resumed.driver.close(); await resumed.mcp.close(); });
    await waitFor(() => (resumeComplete.mock.calls.length > 0 ? true : undefined));
    expect(resumeComplete).toHaveBeenCalledWith("completed");
  });

  it("validates main-brain MCP args, enforces auth, and forwards scopeKind:'main', conversationId, turnToken", async () => {
    expect(validateMainBrainToolArguments("kulo_memory", { action: "recall", query: "火锅" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_memory", { action: "retain", content: "周三吃火锅" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_memory", { action: "retain" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_dispatch", { goal: "fix bug", target_device: "macbook", read_only: true, attachments: ["att-1"] })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_dispatch", { goal: "fix bug", unknownKey: 1 })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_tasks", { action: "status" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_tasks", { action: "stop", task_id: "t-1" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_tasks", { action: "stop" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_tasks", { action: "apply_staged", task_id: "t-1" })).toBe(false);

    const calls: MainBrainMcpInvocation[] = [];
    const mcp = await startMainBrainMcp({
      runId: "run-mcp-1",
      taskId: "main-conv-42",
      runEpoch: 3,
      cwd: "/tmp/main-brain-workspace",
      conversationId: 42,
      turnToken: "turn-tok-42",
      handler: async (inv) => {
        calls.push(inv);
        return { ok: true, echoed: inv.name };
      },
    });
    cleanups.push(() => mcp.close());

    const authHeader = mcp.server.headers[0]!.value;

    // Missing auth -> 401
    const unauth = await postJson(mcp.server.url, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(unauth.status).toBe(401);

    // tools/list returns exactly the 3 Phase 1 tools
    const listRes = await postJson(mcp.server.url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { authorization: authHeader });
    expect(listRes.status).toBe(200);
    const listedTools = ((listRes.body?.result as { tools: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    expect(listedTools).toEqual(["kulo_memory", "kulo_dispatch", "kulo_tasks"]);

    // Invalid tool arguments -> JSON-RPC -32602
    const badRes = await postJson(
      mcp.server.url,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "kulo_tasks", arguments: { action: "stop" } } },
      { authorization: authHeader },
    );
    expect((badRes.body?.error as { code?: number })?.code).toBe(-32602);

    // Valid tool call forwards scopeKind:"main", conversationId, turnToken
    const okRes = await postJson(
      mcp.server.url,
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "kulo_dispatch", arguments: { goal: "check repo", target_device: "macbook" } } },
      { authorization: authHeader },
    );
    expect(okRes.status).toBe(200);
    expect(calls).toEqual([
      {
        scopeKind: "main",
        runId: "run-mcp-1",
        taskId: "main-conv-42",
        runEpoch: 3,
        cwd: "/tmp/main-brain-workspace",
        allowSubagents: false,
        conversationId: 42,
        turnToken: "turn-tok-42",
        name: "kulo_dispatch",
        args: { goal: "check repo", target_device: "macbook" },
      },
    ]);
  });

  it("validates protocol/env guards and runs main-brain turn through ExternalAgentService with streamingThinking + mainBrainToolHandler", async () => {
    const req = {
      operation: "run" as const,
      binding: { kind: "antigravity" as const, envId: "local", executable: process.execPath },
      taskId: "main-brain-conv-7",
      runEpoch: 1,
      requestId: "req-e2e-7",
      prompt: "帮我记住暗号",
      cwd: "/",
      readOnly: true,
      allowSubagents: false,
      timeoutMs: 10_000,
      mainBrain: {
        mode: "main_brain" as const,
        conversationId: 7,
        turnToken: "turn-e2e-7",
        systemPromptAppend: "ONLINE_DEVICES: macmini",
        agentName: "kulo-main",
      },
    };
    expect(isExternalAgentRequest(req)).toBe(true);

    // Tool request scope isolation validation
    expect(isValidExternalToolRequestMessage({
      requestId: "a".repeat(32),
      scopeKind: "main",
      runId: "req-e2e-7",
      taskId: "main-brain-conv-7",
      runEpoch: 1,
      cwd: "/tmp",
      allowSubagents: false,
      conversationId: 7,
      turnToken: "turn-e2e-7",
      name: "kulo_memory",
      args: { action: "recall", query: "x" },
    })).toBe(true);
    // Main scope MUST reject ticket-only tools, and ticket scope MUST reject main-only tools
    expect(isValidExternalToolRequestMessage({
      requestId: "a".repeat(32),
      scopeKind: "main",
      runId: "req-e2e-7",
      taskId: "main-brain-conv-7",
      runEpoch: 1,
      cwd: "/tmp",
      allowSubagents: false,
      conversationId: 7,
      turnToken: "turn-e2e-7",
      name: "kulo_task_report",
      args: {},
    })).toBe(false);
    expect(isValidExternalToolRequestMessage({
      requestId: "a".repeat(32),
      runId: "req-e2e-7",
      taskId: "t-1",
      runEpoch: 1,
      cwd: "/tmp",
      allowSubagents: false,
      name: "kulo_dispatch",
      args: {},
    })).toBe(false);

    // End-to-end ExternalAgentService run
    const rootDir = tempDir("kulo-env-svc-");
    const registry = new ProjectDirectoryRegistry({
      deviceId: "local",
      filePath: path.join(rootDir, ".kulo-env", "grants.json"),
      scratchRoot: path.join(rootDir, "scratch"),
    });
    const receivedMainCalls: Array<MainBrainMcpInvocation & { envId: string }> = [];
    const ticketHandler = vi.fn(async () => ({ ticket: true }));

    let spec!: ExternalAgentPipeOptions;
    let finishExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { finishExit = resolve; });

    const service = new ExternalAgentService({
      envId: "local",
      rootDir,
      projectRegistry: registry,
      toolHandler: ticketHandler,
      mainBrainToolHandler: async (inv) => {
        receivedMainCalls.push(inv);
        return { ok: true, saved: true };
      },
      pipeFactory: async (opts) => {
        spec = opts;
        return {
          write(data: string) {
            for (const line of data.split("\n")) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              const id = msg.id as number | undefined;
              if (msg.method === "initialize" && id !== undefined) {
                spec.onStdout(Buffer.from(`${JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } },
                })}\n`));
              } else if (msg.method === "session/new" && id !== undefined) {
                const mcpList = (msg.params as { mcpServers?: Array<{ url: string; headers: Array<{ name: string; value: string }> }> }).mcpServers ?? [];
                const mcpInfo = mcpList[0];
                spec.onStdout(Buffer.from(`${JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { sessionId: "sess-e2e-7", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "schedule" }, { name: "plan" }, { name: "grill-me" }, { name: "learn" }] } },
                })}\n`));
                spec.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "sess-e2e-7", configOptions: [] } })}\n`));
                if (mcpInfo) {
                  void postJson(
                    mcpInfo.url,
                    { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "kulo_memory", arguments: { action: "retain", content: "暗号是蓝鲸" } } },
                    { authorization: mcpInfo.headers[0]!.value },
                  );
                }
              } else if (msg.method === "session/prompt" && id !== undefined) {
                spec.onStdout(Buffer.from(`${JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { sessionId: "sess-e2e-7", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先记住暗号" } } },
                })}\n`));
                spec.onStdout(Buffer.from(`${JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { sessionId: "sess-e2e-7", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "记好啦" } } },
                })}\n`));
                setTimeout(() => {
                  spec.onStdout(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })}\n`));
                }, 40);
              }
            }
          },
          close() { finishExit(0); },
          exited,
        };
      },
    });
    cleanups.push(() => service.close());

    const startRes = await service.request(req);
    expect(isExternalAgentResponse(startRes)).toBe(true);

    let finalResp = await service.request({ operation: "inspect", runId: "req-e2e-7" });
    const deadline = Date.now() + 4000;
    while (finalResp.type === "run" && finalResp.run.state !== "completed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
      finalResp = await service.request({ operation: "inspect", runId: "req-e2e-7" });
    }

    expect(isExternalAgentResponse(finalResp)).toBe(true);
    expect(finalResp.type).toBe("run");
    if (finalResp.type === "run") {
      expect(finalResp.run.state).toBe("completed");
      expect(finalResp.run.sessionId).toBe("sess-e2e-7");
      expect(finalResp.run.text).toBe("记好啦");
      expect(finalResp.run.streamingThinking).toBe("先记住暗号");
      expect(finalResp.run.events.some((ev) => ev.type === "thought" && ev.text === "先记住暗号")).toBe(true);
    }

    // Verify mainBrainToolHandler (NOT ticketHandler) received the MCP call
    await waitFor(() => (receivedMainCalls.length > 0 ? true : undefined));
    expect(ticketHandler).not.toHaveBeenCalled();
    expect(receivedMainCalls[0]).toMatchObject({
      envId: "local",
      scopeKind: "main",
      conversationId: 7,
      turnToken: "turn-e2e-7",
      name: "kulo_memory",
      args: { action: "retain", content: "暗号是蓝鲸" },
    });
  });

  it("validates operation:'steer' and handles native ACP concurrent session/prompt steering (both while running and while starting)", async () => {
    expect(isExternalAgentRequest({ operation: "steer", runId: "mb-steer-1", prompt: "插句话：1+1=?" })).toBe(true);
    expect(isExternalAgentRequest({ operation: "steer", runId: "mb-steer-1", prompt: "" })).toBe(false);
    expect(isExternalAgentRequest({ operation: "steer", runId: "mb-steer-1", prompt: "bad\0text" })).toBe(false);
    expect(isExternalAgentRequest({ operation: "steer", runId: "__proto__", prompt: "hi" })).toBe(false);
    expect(isExternalAgentRequest({ operation: "steer", runId: "mb-steer-1", prompt: "hi", extra: 1 })).toBe(false);

    const rootDir = tempDir("kulo-env-steer-");
    const registry = new ProjectDirectoryRegistry({
      deviceId: "local",
      filePath: path.join(rootDir, ".kulo-env", "grants.json"),
      scratchRoot: path.join(rootDir, "scratch"),
    });

    const receivedPrompts: string[] = [];
    let releaseSessionNew!: () => void;
    const waitSessionNew = new Promise<void>((r) => { releaseSessionNew = r; });
    let pendingPromptIds: number[] = [];
    let emitOnStdout!: (payload: unknown) => void;
    let prompt1Seen!: () => void;
    const waitPrompt1Seen = new Promise<void>((r) => { prompt1Seen = r; });

    const service = new ExternalAgentService({
      envId: "local",
      rootDir,
      projectRegistry: registry,
      mainBrainToolHandler: async () => ({ ok: true }),
      pipeFactory: async (opts) => {
        let finishExit!: (code: number) => void;
        const exited = new Promise<number>((resolve) => { finishExit = resolve; });
        emitOnStdout = (payload: unknown) => opts.onStdout(Buffer.from(`${JSON.stringify(payload)}\n`));
        return {
          write(data: string) {
            for (const line of data.split("\n")) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              const id = msg.id as number | undefined;
              if (msg.method === "initialize" && id !== undefined) {
                emitOnStdout({
                  jsonrpc: "2.0",
                  id,
                  result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } },
                });
              } else if (msg.method === "session/new" && id !== undefined) {
                void waitSessionNew.then(() => {
                  emitOnStdout({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: { sessionId: "sess-steer-1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "plan" }] } },
                  });
                  emitOnStdout({ jsonrpc: "2.0", id, result: { sessionId: "sess-steer-1", configOptions: [] } });
                });
              } else if (msg.method === "session/prompt" && id !== undefined) {
                const blocks = ((msg.params as { prompt?: Array<{ text?: string }> })?.prompt ?? []);
                const promptText = blocks.map((b) => b.text ?? "").join("");
                receivedPrompts.push(promptText);
                // Mirror real agy: when a concurrent session/prompt arrives, resolve the previous RPC with end_turn immediately!
                if (pendingPromptIds.length > 0) {
                  const prevId = pendingPromptIds.shift()!;
                  emitOnStdout({ jsonrpc: "2.0", id: prevId, result: { stopReason: "end_turn" } });
                }
                pendingPromptIds.push(id);
                if (receivedPrompts.length === 1) {
                  emitOnStdout({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: { sessionId: "sess-steer-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第一部分回答。" } } },
                  });
                  prompt1Seen();
                } else if (receivedPrompts.length === 3) {
                  emitOnStdout({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: { sessionId: "sess-steer-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n插话1和插话2一并答复。" } } },
                  });
                  const latestId = pendingPromptIds.pop()!;
                  emitOnStdout({ jsonrpc: "2.0", id: latestId, result: { stopReason: "end_turn" } });
                }
              }
            }
          },
          close() { finishExit(0); },
          exited,
        };
      },
    });
    cleanups.push(() => service.close());

    await service.request({
      operation: "run",
      binding: { kind: "antigravity", envId: "local", executable: process.execPath },
      taskId: "main-brain-conv-9",
      runEpoch: 1,
      requestId: "mb-steer-run-1",
      prompt: "第一句",
      cwd: "/",
      readOnly: true,
      allowSubagents: false,
      timeoutMs: 10_000,
      mainBrain: { mode: "main_brain", conversationId: 9, turnToken: "turn-steer-9", agentName: "kulo-main" },
    });

    // Steer #1 arrives while session/new is STILL starting -> waits cleanly for driver attachment!
    const steerDuringStartup = service.request({
      operation: "steer",
      runId: "mb-steer-run-1",
      prompt: "插话1（启动期间到达）",
    });
    releaseSessionNew();
    await waitPrompt1Seen;
    await steerDuringStartup;

    // Steer #2 arrives while running -> hands off again and triggers final completion!
    await service.request({
      operation: "steer",
      runId: "mb-steer-run-1",
      prompt: "插话2（运行期间到达）",
    });

    let finalResp = await service.request({ operation: "inspect", runId: "mb-steer-run-1" });
    const deadline = Date.now() + 4000;
    while (finalResp.type === "run" && finalResp.run.state !== "completed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
      finalResp = await service.request({ operation: "inspect", runId: "mb-steer-run-1" });
    }

    expect(receivedPrompts).toEqual(["第一句", "插话1（启动期间到达）", "插话2（运行期间到达）"]);
    expect(finalResp.type === "run" && finalResp.run.state).toBe("completed");
    expect(finalResp.type === "run" && finalResp.run.text).toBe("第一部分回答。\n\n插话1和插话2一并答复。");

    // Steer after completion MUST reject cleanly so Hub can handle the race
    await expect(
      service.request({ operation: "steer", runId: "mb-steer-run-1", prompt: "太晚了" }),
    ).rejects.toThrow(/no longer active/i);
  });
});
