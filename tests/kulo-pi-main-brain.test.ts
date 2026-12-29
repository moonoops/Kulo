import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  canUseExternalChat, EXTERNAL_CLIENT_KIND_LABELS, MAIN_BRAIN_MCP_TOOL_NAMES, MAIN_BRAIN_SUPPORTED_KINDS,
  mainBrainPostureForKind, mainBrainProviderId, parseMainBrainProviderId,
  type EnvNodeDescriptor, type ExternalAgentRequest, type ExternalAgentTokenUsage, type ExternalClientConnection,
} from "@kulo/protocol";
import {
  connectPi, detectPiAuthenticated, diagnosePiFailure, ExternalAgentService, extractPiModelEfforts, isValidPiSessionId,
  launchMainBrainAcpTurn, mapPiAvailableModels, normalizePiThinkingLevel, parsePiModelRef,
  PI_CAPABILITY_HINTS, prepareMainBrainAcpLaunchConfig, preparePiRunDir, refreshPiModelCatalogs,
} from "@kulo/env";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { isExternalAgentResponse } from "../packages/env/src/external-agent-validation.js";
import { MainBrainAcpRunner, MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { createExternalPipeFactory, resolveExternalExecutable } from "../packages/env/src/external-agent-drivers.js";
import { isAllowedMainBrainPermission } from "../packages/env/src/main-brain-permission-policy.js";
import { arbitrateCapabilities } from "../packages/hub/src/capability-arbitrator.js";
import { fixedMainBrainFallbackMessage } from "../packages/hub/src/main-brain-delta-sync.js";
import { buildMainBrainStaticPrompt, nativeWebSearchToolName } from "../packages/hub/src/prompts/main-brain-acp.js";
import { parseMainBrainConfig, validateMainBrainConfig } from "../packages/hub/src/settings.js";
import { normalizeToolActionName } from "../packages/hub/src/tool-surface.js";
import { buildMainBrainProviderGroups } from "../packages/web/src/features/settings/main-brain-provider-options.js";
import type { ExternalAgentPipe, ExternalAgentPipeOptions } from "../packages/env/src/external-agent-rpc.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const cleanupFns: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanupFns.length) {
    const fn = cleanupFns.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
});

function createMockPiPipe(handler: (cmd: Record<string, unknown>, emit: (obj: Record<string, unknown>) => void) => void | Promise<void>) {
  const capturedSpecs: ExternalAgentPipeOptions[] = [];
  const pipeFactory = async (spec: ExternalAgentPipeOptions): Promise<ExternalAgentPipe> => {
    capturedSpecs.push(spec);
    let resolveExit!: (code: number) => void;
    let exitedDone = false;
    const exited = new Promise<number>((r) => { resolveExit = r; });
    const emit = (obj: Record<string, unknown>) => {
      spec.onStdout(Buffer.from(`${JSON.stringify(obj)}\n`, "utf8"));
    };
    let buf = "";
    const finishExit = (code = 0) => {
      if (exitedDone) return;
      exitedDone = true;
      resolveExit(code);
    };
    return {
      write: (data: string) => {
        buf += data;
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          void Promise.resolve(handler(parsed, emit));
        }
      },
      close: () => finishExit(0),
      exited,
      cleanup: async () => {
        finishExit(0);
        return true;
      },
    };
  };
  return { capturedSpecs, pipeFactory };
}

describe("Pi Main Brain protocol, isolation, capability arbitration, and RPC driver", () => {
  it("registers pi across protocol, settings, capabilities, prompt, tool-surface, and Web picker", () => {
    expect(MAIN_BRAIN_SUPPORTED_KINDS).toContain("pi");
    expect(EXTERNAL_CLIENT_KIND_LABELS.pi).toBe("Pi");
    expect(mainBrainPostureForKind("pi")).toBe("isolated_brain");
    expect(mainBrainProviderId("pi")).toBe("acp:pi");
    expect(parseMainBrainProviderId("acp:pi")).toBe("pi");
    expect(nativeWebSearchToolName("pi")).toBeUndefined();

    // Role and conversation checks narrow the Pi transport's full tool set.
    const arb = arbitrateCapabilities({
      kind: "pi",
      posture: "isolated_brain",
      scope: "main",
      httpMcp: true,
      nativeWebSearch: false,
      nativeBrowser: false,
      promptCapabilities: { image: true },
      host: {
        browserEnabled: true,
        desktopEnabled: true,
        androidOnline: true,
        memoryEnabled: true,
        customizationEnabled: true,
        hasConnections: true,
        allowCollab: true,
        hasSkills: true,
      },
    });
    expect(arb.enabledMcpTools).toEqual(expect.arrayContaining([...MAIN_BRAIN_MCP_TOOL_NAMES]));
    expect(arb.enabledMcpTools).toHaveLength(MAIN_BRAIN_MCP_TOOL_NAMES.length);

    // Underscore MCP tool naming emitted by @earendil-works/pi-mcp (`mcp__kulo_brain__<tool>`).
    for (const tool of ["kulo_memory", "kulo_web", "kulo_present", "kulo_browser", "kulo_desktop", "kulo_android", "kulo_dispatch"] as const) {
      expect(normalizeToolActionName(`mcp__kulo_brain__${tool}`)).toBe(tool);
      expect(isAllowedMainBrainPermission("", `mcp__kulo_brain__${tool}`)).toBe(true);
    }

    // Main-brain static prompt exposes Kulo built-in capabilities directly (memory/search/image/browser/desktop).
    const zhStatic = buildMainBrainStaticPrompt({
      agentName: "Kulo", language: "zh", kind: "pi", posture: "isolated_brain",
      enabledMcpTools: arb.enabledMcpTools,
    });
    expect(zhStatic).toContain("kulo_web");
    expect(zhStatic).toContain("kulo_present");
    expect(zhStatic).toContain("kulo_browser");
    expect(zhStatic).toContain("kulo_desktop");
    expect(zhStatic).toContain("kulo_memory");
    expect(zhStatic).not.toContain("原生联网搜索");

    // Settings validation + Web provider groups.
    const client: ExternalClientConnection = {
      id: "pi:local",
      kind: "pi",
      envId: "local",
      executable: "/usr/local/bin/pi",
      version: "1.12.0",
      verifiedAt: Date.now(),
      updatedAt: Date.now(),
      capabilityHints: PI_CAPABILITY_HINTS,
      models: [
        { id: "google-ai-ultra/gemini-4-neon", name: "Gemini 4 Neon (Google AI Ultra)", efforts: ["low", "medium", "high", "xhigh"], effortCapability: "supported", isDefault: true },
        { id: "google-ai-ultra/gemini-4-carbon", name: "Gemini 4 Carbon (Google AI Ultra)", efforts: ["low", "medium", "high"], effortCapability: "supported" },
      ],
    };
    expect(canUseExternalChat(client)).toBe(true);
    const parsed = parseMainBrainConfig({
      provider: "acp:pi",
      clientId: "pi:local",
      modelId: "google-ai-ultra/gemini-4-neon",
      thinkingLevel: "high",
    });
    expect(parsed).toMatchObject({ provider: "acp:pi", clientId: "pi:local", modelId: "google-ai-ultra/gemini-4-neon", thinkingLevel: "high", posture: "isolated_brain" });
    expect(() => validateMainBrainConfig(parsed, { "pi:local": client })).not.toThrow();

    const groups = buildMainBrainProviderGroups({ "pi:local": client }, parsed);
    const piGroup = groups.find((g) => g.providerId === "acp:pi");
    expect(piGroup?.label).toBe("Pi");
    expect(piGroup?.models.map((m) => m.id)).toEqual([
      "google-ai-ultra/gemini-4-neon",
      "google-ai-ultra/gemini-4-carbon",
    ]);
    expect(piGroup?.models[0]?.supportedThinkingLevels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(piGroup?.models[1]?.supportedThinkingLevels).toEqual(["low", "medium", "high"]);
  });

  it("maps Pi model catalogs, Google AI Ultra priority, exact thinkingLevelMap efforts, and error diagnostics", () => {
    expect(parsePiModelRef("google-ai-ultra/gemini-4-neon")).toEqual({ provider: "google-ai-ultra", modelId: "gemini-4-neon" });
    expect(parsePiModelRef("openrouter/anthropic/claude-sonnet-4")).toEqual({ provider: "openrouter", modelId: "anthropic/claude-sonnet-4" });
    expect(parsePiModelRef("invalid")).toBeUndefined();
    expect(normalizePiThinkingLevel("none")).toBe("off");
    expect(normalizePiThinkingLevel("adaptive")).toBe("medium");
    expect(normalizePiThinkingLevel("xhigh")).toBe("xhigh");
    expect(isValidPiSessionId("01a29306-9931-7138-98ae-ea31caacbb4f")).toBe(true);
    expect(isValidPiSessionId("../escape")).toBe(false);

    const mapped = mapPiAvailableModels([
      { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic", reasoning: true },
      {
        id: "gemini-4-carbon", name: "Gemini 4 Carbon", provider: "google-ai-ultra", reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
      },
      {
        id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "google-ai-ultra", reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
      },
      { id: "fast-plain", name: "Fast Plain", provider: "openai", reasoning: false },
    ]);

    // Google AI Ultra sorted first, gemini-4-neon chosen as default when active model is unset.
    expect(mapped.map((m) => m.id)).toEqual([
      "google-ai-ultra/gemini-4-carbon",
      "google-ai-ultra/gemini-4-neon",
      "anthropic/claude-opus-4-6",
      "openai/fast-plain",
    ]);
    expect(mapped[0]?.efforts).toEqual(["low", "medium", "high"]);
    expect(mapped[1]?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(mapped[1]?.isDefault).toBe(true);
    expect(mapped[3]?.effortCapability).toBe("unsupported");
    expect(extractPiModelEfforts({ reasoning: false })).toEqual({ effortCapability: "unsupported" });

    expect(diagnosePiFailure("Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.", "google-ai-ultra/gemini-4-neon")?.message)
      .toContain("auth_required");
    expect(diagnosePiFailure("HTTP 429 RESOURCE_EXHAUSTED: monthly allowance exceeded", "google-ai-ultra/gemini-4-neon")?.message)
      .toContain("quota_exhausted");
    expect(diagnosePiFailure("Google token refresh failed: invalid_dpop_proof", "google-ai-ultra/gemini-4-neon")?.message)
      .toContain("pi_credential_refresh_failed");
    expect(fixedMainBrainFallbackMessage("auth_expired", { otherOnlineAntigravityDevices: [], otherExternalClients: [] }, "zh", "pi"))
      .toContain("pi auth login google-ai-ultra");
  });

  it("isolates per-turn PI_CODING_AGENT_DIR, symlinks auth.json safely, writes direct MCP config, and cleans up without touching source auth", () => {
    const root = useTempDir("kulo-pi-iso-");
    const fakeHome = path.join(root, "home");
    const sourceAgentDir = path.join(fakeHome, ".pi", "agent");
    const stateDir = path.join(root, "kulo-state");
    fs.mkdirSync(sourceAgentDir, { recursive: true });
    const authFile = path.join(sourceAgentDir, "auth.json");
    fs.writeFileSync(authFile, JSON.stringify({ "google-ai-ultra": { type: "oauth", access: "tok", refresh: "ref", expires: Date.now() + 3600_000 } }), { mode: 0o600 });
    const modelsStoreFile = path.join(sourceAgentDir, "models-store.json");
    fs.writeFileSync(modelsStoreFile, JSON.stringify({
      "google-ai-ultra": { checkedAt: Date.now(), lastModified: Date.now(), models: [{ id: "gemini-helium", name: "Gemini Helium", provider: "google-ai-ultra" }] },
    }), { mode: 0o600 });

    expect(detectPiAuthenticated({ homeDir: fakeHome, sourceAgentDir })).toBe(true);

    // Fail-closed if stateDir overlaps ~/.pi.
    expect(() => preparePiRunDir({ stateDir: path.join(fakeHome, ".pi", "sub"), mode: "main", homeDir: fakeHome, sourceAgentDir }))
      .toThrow(/main_brain_isolation_failed/);

    const runDir = preparePiRunDir({
      stateDir,
      mode: "main",
      homeDir: fakeHome,
      sourceAgentDir,
      systemPrompt: "You are Kulo.",
      servers: [{ name: "kulo-brain", url: "http://127.0.0.1:43210/mcp", headers: [{ name: "Authorization", value: "Bearer turn-secret" }] }],
    });

    expect(fs.existsSync(runDir.agentDir)).toBe(true);
    expect(fs.existsSync(runDir.sessionDir)).toBe(true);
    expect(fs.readFileSync(runDir.systemPromptPath!, "utf8").trim()).toBe("You are Kulo.");

    const mcpDoc = JSON.parse(fs.readFileSync(runDir.mcpConfigPath!, "utf8")) as Record<string, unknown>;
    expect(mcpDoc.autoEnableCodemode).toBe(false);
    expect((mcpDoc.mcpServers as Record<string, Record<string, unknown>>)["kulo-brain"]).toMatchObject({
      url: "http://127.0.0.1:43210/mcp",
      headers: { Authorization: "Bearer turn-secret" },
      exposure: "direct",
      timeout: 120,
    });

    if (process.platform !== "win32") {
      expect(fs.lstatSync(path.join(runDir.agentDir, "auth.json")).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(runDir.agentDir, "models-store.json")).isSymbolicLink()).toBe(true);
    } else {
      expect(fs.existsSync(path.join(runDir.agentDir, "models-store.json"))).toBe(true);
    }

    runDir.cleanup();
    expect(fs.existsSync(runDir.agentDir)).toBe(false);
    // Source auth.json & models-store.json MUST survive cleanup intact.
    expect(fs.existsSync(authFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(authFile, "utf8"))).toHaveProperty("google-ai-ultra");
    expect(fs.existsSync(modelsStoreFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(modelsStoreFile, "utf8"))).toHaveProperty("google-ai-ultra");

    // When models-store.json does not exist initially, syncModelsStore() attaches it once created by a catalog refresh.
    fs.rmSync(modelsStoreFile);
    const lateRunDir = preparePiRunDir({ stateDir, mode: "probe", homeDir: fakeHome, sourceAgentDir });
    expect(fs.existsSync(path.join(lateRunDir.agentDir, "models-store.json"))).toBe(false);
    fs.writeFileSync(modelsStoreFile, JSON.stringify({ "google-ai-ultra": { models: [{ id: "gemini-helium" }] } }), { mode: 0o600 });
    expect(lateRunDir.syncModelsStore()).toBe(true);
    expect(fs.existsSync(path.join(lateRunDir.agentDir, "models-store.json"))).toBe(true);
    lateRunDir.cleanup();
    expect(fs.existsSync(modelsStoreFile)).toBe(true);
  });

  it.each(["model", "effort"])("withholds a chat prompt if Pi ignores the selected %s", async mismatch => {
    const root = useTempDir("kulo-pi-confirm-");
    const sourceAgentDir = path.join(root, "agent");
    fs.mkdirSync(sourceAgentDir);
    const seen: unknown[] = [];
    const { pipeFactory } = createMockPiPipe((cmd, emit) => {
      seen.push(cmd.type);
      emit({ type: "response", command: cmd.type, id: cmd.id, success: true,
        data: cmd.type === "get_state" ? {
          model: { provider: "fake", id: mismatch === "model" ? "wrong" : "selected" },
          thinkingLevel: mismatch === "effort" ? "low" : "high",
        } : {} });
    });
    await expect(connectPi({
      binding: { kind: "pi", envId: "local" }, executable: "/test/pi", cwd: root, noLocalClient: true,
      modelId: "fake/selected", thinkingLevel: "high", prompt: "private", readOnly: true,
      timeoutMs: 10_000, servers: [], pipe: pipeFactory, event() {}, session() {}, submitted() {}, complete() {},
      permission: async () => "",
    }, false, { stateDir: root, homeDir: root, sourceAgentDir })).rejects.toThrow(/Pi.*(型号|思考强度)/);
    expect(seen).toContain(mismatch === "model" ? "set_model" : "set_thinking_level");
    expect(seen).not.toContain("prompt");
  });

  it("drives Pi RPC lifecycle (probe, isolated main-brain turn, steer, compaction, contextUsage, extension_ui fail-closed)", async () => {
    const root = useTempDir("kulo-pi-rpc-");
    const fakeHome = path.join(root, "home");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(path.join(fakeHome, ".pi", "agent"), { recursive: true });
    stubEnv({ PI_CODING_AGENT_DIR: path.join(fakeHome, ".pi", "agent") });

    const seenCommands: Array<Record<string, unknown>> = [];
    const { capturedSpecs, pipeFactory } = createMockPiPipe((cmd, emit) => {
      seenCommands.push(cmd);
      const id = cmd.id as string;
      if (cmd.type === "get_state") {
        emit({
          id, type: "response", command: "get_state", success: true,
          data: {
            sessionId: "01a29306-9931-7138-98ae-ea31caacbb4f",
            thinkingLevel: "high",
            model: { provider: "google-ai-ultra", id: "gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 1048576 },
          },
        });
      } else if (cmd.type === "get_available_models") {
        emit({
          id, type: "response", command: "get_available_models", success: true,
          data: {
            models: [{
              provider: "google-ai-ultra", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true,
              thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
            }],
          },
        });
      } else if (cmd.type === "prompt") {
        emit({ id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        emit({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Confirm?", message: "Allow?" });
        emit({ type: "message_start", message: { role: "assistant" } });
        emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Planning..." }, usage: { input: 500 } });
        const step = { role: "assistant", provider: "google-ai-ultra", model: "gemini-4-neon", responseId: "reply-1",
          stopReason: "toolUse", usage: { input: 500, output: 80, cacheWrite: 40, totalTokens: 620 } };
        emit({ type: "message_end", message: step });
        emit({ type: "message_end", message: step });
        emit({ type: "message_end", message: { ...step, provider: "other", responseId: "reply-2" } });
        emit({ type: "message_end", message: { role: "toolResult", usage: { input: 6000 } } });
        emit({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "mcp__kulo_brain__kulo_web" });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello from Pi!" } });
        emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 900, cacheRead: 300, cacheWrite: 0 } } });
        emit({ type: "compaction_end", aborted: false, result: { summary: "compacted" } });
        emit({ type: "agent_settled", aborted: false });
      } else if (cmd.type === "get_session_stats") {
        emit({
          id, type: "response", command: "get_session_stats", success: true,
          data: { contextUsage: { tokens: 1200, contextWindow: 1048576, percent: 0.11 }, tokens: { total: 50000 } },
        });
      } else if (cmd.type === "steer") {
        emit({ id, type: "response", command: "steer", success: true, data: { disposition: "queued" } });
      }
    });

    // 1. Probe
    const probeRes = await connectPi({
      binding: { kind: "pi", envId: "local" },
      executable: "/usr/local/bin/pi",
      cwd: root,
      readOnly: true,
      prompt: "",
      timeoutMs: 10_000,
      servers: [],
      pipe: pipeFactory,
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: () => {},
      permission: async () => "",
    }, true, { stateDir, homeDir: fakeHome, refreshCatalog: false });
    await probeRes.driver.cleanup?.();
    expect(probeRes.authenticated).toBe(true);
    expect(probeRes.models).toHaveLength(1);
    expect(probeRes.models[0]?.id).toBe("google-ai-ultra/gemini-4-neon");
    expect(capturedSpecs[0]?.args).toEqual(expect.arrayContaining(["--mode", "rpc", "--offline", "--no-session", "--no-tools", "--no-extensions"]));

    // 2. Main Brain Turn via launchMainBrainAcpTurn
    const events: Array<{ type: string; text: string }> = [];
    let sessionId = "";
    let confirmedModel = "";
    let compacted = false;
    let contextTokens = 0;
    const usage: ExternalAgentTokenUsage[] = [];
    let completionResolve!: (r: { state: string; error?: string }) => void;
    const completed = new Promise<{ state: string; error?: string }>((r) => { completionResolve = r; });

    const launched = await launchMainBrainAcpTurn({
      stateDir,
      homeDir: fakeHome,
      executable: "/usr/local/bin/pi",
      pipe: pipeFactory,
      request: {
        operation: "run",
        binding: { kind: "pi", envId: "local" },
        taskId: "main-brain-conv-1",
        runEpoch: 1,
        requestId: "req-pi-1",
        prompt: "Search latest AI news",
        cwd: "/",
        modelId: "google-ai-ultra/gemini-4-neon",
        thinkingLevel: "high",
        readOnly: true,
        allowSubagents: false,
        timeoutMs: 30_000,
        mainBrain: {
          mode: "main_brain",
          conversationId: 1,
          turnToken: "tok-1",
          agentName: "kulo-main",
          posture: "isolated_brain",
          staticPrompt: "# Kulo Main Brain Static Prompt",
          sessionSeed: "# Session Seed",
          enabledMcpTools: [...MAIN_BRAIN_MCP_TOOL_NAMES],
        },
      },
      toolHandler: async () => ({ ok: true }),
      event: (type, text) => events.push({ type, text }),
      session: (sid) => { sessionId = sid; },
      submitted: (m) => { confirmedModel = m ?? ""; },
      compacted: () => { compacted = true; },
      contextUsage: (u) => { contextTokens = u.usedTokens; },
      tokenUsage: (u) => { usage.push(u); },
      complete: (state, error) => completionResolve({ state, error }),
    });

    const outcome = await completed;
    await launched.driver.cleanup?.();
    await launched.mcp.close();

    expect(outcome).toEqual({ state: "completed", error: undefined });
    expect(sessionId).toBe("01a29306-9931-7138-98ae-ea31caacbb4f");
    expect(confirmedModel).toBe("google-ai-ultra/gemini-4-neon");
    expect(compacted).toBe(true);
    expect(contextTokens).toBe(1200);
    expect(usage).toEqual([
      { input: 500, output: 80, cacheRead: 0, cacheWrite: 40, totalTokens: 620 },
      { input: 900, output: 0, cacheRead: 300, cacheWrite: 0, totalTokens: 1200 },
    ]);
    expect(events).toEqual(expect.arrayContaining([
      { type: "thought", text: "Planning..." },
      { type: "tool", text: "mcp__kulo_brain__kulo_web" },
      { type: "message", text: "Hello from Pi!" },
    ]));

    // Verify isolated launch args & fail-closed extension_ui_response.
    const runArgs = capturedSpecs[1]?.args ?? [];
    expect(runArgs).toEqual(expect.arrayContaining([
      "--mode", "rpc", "--offline", "--no-builtin-tools", "--no-extensions", "-e", "builtin:mcp",
      "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--system-prompt",
      "--provider", "google-ai-ultra", "--model", "gemini-4-neon", "--thinking", "high",
    ]));
    expect(seenCommands.some((c) => c.type === "extension_ui_response" && c.id === "ui-1" && c.cancelled === true)).toBe(true);

    // Prepare config sanity for federated_os vs isolated_brain.
    const isoPrep = prepareMainBrainAcpLaunchConfig({ stateDir, kind: "pi", homeDir: fakeHome });
    expect(isoPrep.posture).toBe("isolated_brain");
    expect(isoPrep.noLocalClient).toBe(true);

    // The actual multi-device RPC validator must accept Pi runs without a Codex-only model proof.
    const projectRegistry = new ProjectDirectoryRegistry({
      deviceId: "local", filePath: path.join(stateDir, "grants.json"), scratchRoot: path.join(stateDir, "scratch"),
    });
    const svc = new ExternalAgentService({ envId: "local", rootDir: stateDir, projectRegistry, pipeFactory });
    cleanupFns.push(() => svc.close());
    const runId = "pi-usage";
    await svc.request({
      operation: "run", binding: { kind: "pi", envId: "local", executable: process.execPath },
      taskId: "main-brain-conv-2", runEpoch: 1, requestId: runId, prompt: "hello", cwd: "/", readOnly: true,
      allowSubagents: false, timeoutMs: 10000, modelId: "google-ai-ultra/gemini-4-neon",
      mainBrain: { mode: "main_brain", conversationId: 2, turnToken: "pi-turn", agentName: "kulo-main" },
    });
    const result = await waitFor(async () => {
      const res = await svc.request({ operation: "inspect", runId, compact: true });
      return res.type === "run" && res.run.quiescent && res;
    });
    expect(isExternalAgentResponse(result)).toBe(true);
    expect(result.run).toMatchObject({ state: "completed", tokenUsage: {
      input: 1400, output: 80, cacheRead: 300, cacheWrite: 40, totalTokens: 1820,
    } });
  });

  const realPiBin = resolveExternalExecutable("pi");
  it.skipIf(!realPiBin)("LIVE E2E with real pi binary: verifies 13 Kulo MCP tools, zero built-in coding tools, full tool calls (memory/web/present-image/browser/desktop), and Turn 1 -> Turn 2 cache prefix stability", async () => {
    const root = useTempDir("kulo-pi-live-");
    const fakeHome = path.join(root, "home");
    const sourceAgentDir = path.join(fakeHome, ".pi", "agent");
    const stateDir = path.join(root, "state");
    const controlRoot = path.join(root, "control");
    fs.mkdirSync(sourceAgentDir, { recursive: true });

    // Local mock OpenAI-compatible SSE server that records exact system prompt, tool schemas, and drives real MCP tool calls!
    const llmRequests: Array<{ system: string; tools: string[]; toolSchemaBytes: number; messageCount: number }> = [];
    let turnStep = 0;

    const mockLlm = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role?: string; content?: unknown }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        const msgs = body.messages ?? [];
        const sysMsg = msgs.find((m) => m.role === "system" || m.role === "developer");
        const systemText = typeof sysMsg?.content === "string"
          ? sysMsg.content
          : Array.isArray(sysMsg?.content)
            ? sysMsg.content.map((p: { text?: string }) => p.text ?? "").join("")
            : "";
        const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? "").filter(Boolean);
        llmRequests.push({
          system: systemText,
          tools: toolNames,
          toolSchemaBytes: Buffer.byteLength(JSON.stringify(body.tools ?? []), "utf8"),
          messageCount: msgs.length,
        });

        turnStep++;
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const sse = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        const base = { id: `chatcmpl-${turnStep}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "mock-ultra-neon" };

        if (turnStep === 1) {
          // Turn 1, Step 1: invoke 5 Kulo built-in MCP capabilities in parallel!
          const calls = [
            { index: 0, id: "call_mem", name: "mcp__kulo_brain__kulo_memory", args: JSON.stringify({ action: "recall", query: "user preference" }) },
            { index: 1, id: "call_web", name: "mcp__kulo_brain__kulo_web", args: JSON.stringify({ action: "search", query: "Kulo release" }) },
            { index: 2, id: "call_img", name: "mcp__kulo_brain__kulo_present", args: JSON.stringify({ action: "generate_image", operation_id: "op-img-1", prompt: "a minimal ceramic mug" }) },
            { index: 3, id: "call_brw", name: "mcp__kulo_brain__kulo_browser", args: JSON.stringify({ action: "status" }) },
            { index: 4, id: "call_dsk", name: "mcp__kulo_brain__kulo_desktop", args: JSON.stringify({ action: "status" }) },
          ];
          sse({
            ...base,
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: calls.map((c) => ({ index: c.index, id: c.id, type: "function", function: { name: c.name, arguments: c.args } })),
              },
              finish_reason: null,
            }],
          });
          sse({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 1850, completion_tokens: 95, total_tokens: 1945 },
          });
        } else if (turnStep === 2) {
          // Turn 1, Step 2: synthesize final response after receiving all 5 Kulo MCP results.
          sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "All 5 Kulo capabilities executed via Pi!" }, finish_reason: null }] });
          sse({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 2150, completion_tokens: 18, total_tokens: 2168 },
          });
        } else {
          // Turn 2 (resumed session): reply directly.
          sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Resumed session confirmed." }, finish_reason: null }] });
          sse({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 2210, completion_tokens: 12, total_tokens: 2222 },
          });
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise<void>((r) => mockLlm.listen(0, "127.0.0.1", r));
    cleanupFns.push(() => new Promise<void>((r) => mockLlm.close(() => r())));
    const addr = mockLlm.address() as { port: number };

    // Configure Pi's models.json + auth.json inside fakeHome (zero impact on real ~/.pi).
    fs.writeFileSync(path.join(sourceAgentDir, "models.json"), JSON.stringify({
      providers: {
        "mock-ultra": {
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          api: "openai-completions",
          apiKey: "mock-test-key",
          models: [{
            id: "mock-ultra-neon",
            name: "Mock Ultra Neon",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1048576,
            maxTokens: 65536,
          }],
        },
      },
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(sourceAgentDir, "auth.json"), JSON.stringify({
      "mock-ultra": { type: "api_key", key: "mock-test-key" },
    }), { mode: 0o600 });

    const pipeFactory = createExternalPipeFactory({ controlRoot, kind: "pi", trustMode: "sandboxed" });

    // 1. Real Pi probe
    const tProbe0 = Date.now();
    const probeRes = await connectPi({
      binding: { kind: "pi", envId: "local" },
      executable: realPiBin!,
      cwd: root,
      readOnly: true,
      prompt: "",
      timeoutMs: 15_000,
      servers: [],
      pipe: pipeFactory,
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: () => {},
      permission: async () => "",
    }, true, { stateDir, homeDir: fakeHome, sourceAgentDir });
    await probeRes.driver.cleanup?.();
    const probeMs = Date.now() - tProbe0;
    expect(probeRes.authenticated).toBe(true);
    expect(probeRes.models.some((m) => m.id === "mock-ultra/mock-ultra-neon")).toBe(true);
    expect(probeMs).toBeLessThan(10_000);

    // 2. Real Pi Main Brain Turn 1 (with all 13 Kulo built-in tools!)
    const staticPrompt = buildMainBrainStaticPrompt({
      agentName: "Kulo",
      language: "zh",
      kind: "pi",
      posture: "isolated_brain",
      enabledMcpTools: [...MAIN_BRAIN_MCP_TOOL_NAMES],
    });
    const invokedMcpTools: Array<{ name: string; action: unknown }> = [];
    const runTurn = async (reqId: string, prompt: string, resumeSessionId?: string) => {
      const t0 = Date.now();
      let sid = "";
      let text = "";
      let usedTokens = 0;
      let doneResolve!: (r: { state: string; error?: string }) => void;
      const done = new Promise<{ state: string; error?: string }>((r) => { doneResolve = r; });

      const launched = await launchMainBrainAcpTurn({
        stateDir,
        homeDir: fakeHome,
        executable: realPiBin!,
        pipe: pipeFactory,
        request: {
          operation: "run",
          binding: { kind: "pi", envId: "local" },
          taskId: "main-brain-conv-1",
          runEpoch: resumeSessionId ? 2 : 1,
          requestId: reqId,
          prompt,
          sessionId: resumeSessionId,
          cwd: "/",
          modelId: "mock-ultra/mock-ultra-neon",
          thinkingLevel: "medium",
          readOnly: true,
          allowSubagents: false,
          timeoutMs: 30_000,
          mainBrain: {
            mode: "main_brain",
            conversationId: 1,
            turnToken: `tok-${reqId}`,
            agentName: "kulo-main",
            posture: "isolated_brain",
            staticPrompt,
            sessionSeed: "# Session Seed\n- Device: local",
            reanchorInstructions: !resumeSessionId,
            enabledMcpTools: [...MAIN_BRAIN_MCP_TOOL_NAMES],
          },
        },
        toolHandler: async (inv) => {
          invokedMcpTools.push({ name: inv.name, action: inv.args.action });
          return { ok: true, tool: inv.name, action: inv.args.action };
        },
        event: (type, val) => { if (type === "message") text += val; },
        session: (s) => { sid = s; },
        submitted: () => {},
        contextUsage: (u) => { usedTokens = u.usedTokens; },
        complete: (state, error) => doneResolve({ state, error }),
      });

      const outcome = await done;
      await launched.driver.cleanup?.();
      await launched.mcp.close();
      return { outcome, sid, text, usedTokens, elapsedMs: Date.now() - t0 };
    };

    const t1 = await runTurn("live-turn-1", "Test all built-in Kulo tools");
    expect(t1.outcome).toEqual({ state: "completed", error: undefined });
    expect(t1.text).toContain("All 5 Kulo capabilities executed via Pi!");
    expect(isValidPiSessionId(t1.sid)).toBe(true);
    expect(t1.usedTokens).toBeGreaterThan(0);

    // Verify ALL 5 built-in Kulo tools actually executed over HTTP MCP!
    expect(invokedMcpTools).toEqual(expect.arrayContaining([
      { name: "kulo_memory", action: "recall" },
      { name: "kulo_web", action: "search" },
      { name: "kulo_present", action: "generate_image" },
      { name: "kulo_browser", action: "status" },
      { name: "kulo_desktop", action: "status" },
    ]));

    // Verify exact LLM payload efficiency & strict isolation on Turn 1!
    const req1 = llmRequests[0]!;
    expect(req1.tools).toHaveLength(MAIN_BRAIN_MCP_TOOL_NAMES.length);
    for (const tool of MAIN_BRAIN_MCP_TOOL_NAMES) {
      expect(req1.tools).toContain(`mcp__kulo_brain__${tool}`);
    }
    for (const forbidden of ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode", "tool_search"]) {
      expect(req1.tools).not.toContain(forbidden);
    }
    // Pure Kulo Plane-1 prompt: ZERO Pi default coding-agent prompt bloat!
    expect(req1.system).toContain("动态运行上下文（Kulo）");
    expect(req1.system).not.toContain("coding assistant running inside pi");
    expect(req1.system).not.toContain("Pi documentation");

    // 3. Real Pi Main Brain Turn 2 (Session Resume + Byte-for-Byte Cache Prefix Stability!)
    const t2 = await runTurn("live-turn-2", "Follow-up turn on resumed session", t1.sid);
    expect(t2.outcome).toEqual({ state: "completed", error: undefined });
    expect(t2.sid).toBe(t1.sid);
    expect(t2.text).toContain("Resumed session confirmed.");

    const req3 = llmRequests[2]!;
    expect(req3.system).toBe(req1.system);
    expect(req3.tools).toEqual(req1.tools);
    expect(req3.messageCount).toBeGreaterThan(req1.messageCount);

    // Verify per-turn temp run dirs were cleaned up cleanly (zero leftover mcp.json / Bearer tokens).
    const runsDir = path.join(stateDir, "main-brain-pi-runs");
    expect(fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : []).toEqual([]);
  }, 30_000);

  it.skipIf(!realPiBin)("LIVE FULL PIPELINE: Hub MainBrainAcpRunner -> ExternalAgentService -> real pi binary -> Hub authorizeToolCall -> durable session resume", async () => {
    const root = useTempDir("kulo-pi-hub-live-");
    const fakeHome = path.join(root, "home");
    const sourceAgentDir = path.join(fakeHome, ".pi", "agent");
    const envRoot = path.join(root, "env-root");
    fs.mkdirSync(sourceAgentDir, { recursive: true });
    fs.mkdirSync(envRoot, { recursive: true });

    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = sourceAgentDir;
    cleanupFns.push(() => {
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    });

    const llmSnapshots: Array<{ sys: string; tools: string[] }> = [];
    let reqIdx = 0;
    const mockLlm = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role?: string; content?: unknown }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        const sys = (body.messages ?? []).find((m) => m.role === "system" || m.role === "developer");
        const sysText = typeof sys?.content === "string" ? sys.content : "";
        llmSnapshots.push({ sys: sysText, tools: (body.tools ?? []).map((t) => t.function?.name ?? "").filter(Boolean) });
        reqIdx++;
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const sse = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        const base = { id: `hub-${reqIdx}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "hub-ultra-neon" };
        if (reqIdx === 1) {
          sse({
            ...base,
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  { index: 0, id: "h1", type: "function", function: { name: "mcp__kulo_brain__kulo_memory", arguments: JSON.stringify({ action: "retain", content: "User prefers dark mode" }) } },
                  { index: 1, id: "h2", type: "function", function: { name: "mcp__kulo_brain__kulo_present", arguments: JSON.stringify({ action: "generate_image", operation_id: "hub-img-1", prompt: "neon mountain" }) } },
                ],
              },
              finish_reason: null,
            }],
          });
          sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1500, completion_tokens: 45, total_tokens: 1545 } });
        } else if (reqIdx === 2) {
          sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Saved preference and started image generation." }, finish_reason: null }] });
          sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1700, completion_tokens: 12, total_tokens: 1712 } });
        } else {
          sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Continuing our Pi conversation!" }, finish_reason: null }] });
          sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1760, completion_tokens: 10, total_tokens: 1770 } });
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((r) => mockLlm.listen(0, "127.0.0.1", r));
    cleanupFns.push(() => new Promise<void>((r) => mockLlm.close(() => r())));
    const port = (mockLlm.address() as { port: number }).port;

    fs.writeFileSync(path.join(sourceAgentDir, "models.json"), JSON.stringify({
      providers: {
        "google-ai-ultra": {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "mock-ultra-key",
          models: [{
            id: "hub-ultra-neon", name: "Hub Ultra Neon", reasoning: true,
            input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1048576, maxTokens: 65536,
          }],
        },
      },
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(sourceAgentDir, "auth.json"), JSON.stringify({
      "google-ai-ultra": { type: "api_key", key: "mock-ultra-key" },
    }), { mode: 0o600 });

    const registry = new ProjectDirectoryRegistry({
      deviceId: "local",
      filePath: path.join(envRoot, ".kulo-env", "grants.json"),
      scratchRoot: path.join(envRoot, "scratch"),
    });
    const extService = new ExternalAgentService({ envId: "local", rootDir: envRoot, projectRegistry: registry });
    cleanupFns.push(() => extService.close());

    // 1. Real detect + probe through ExternalAgentService
    const probeResp = await extService.request({ operation: "probe", binding: { kind: "pi", envId: "local", executable: realPiBin! } });
    expect(probeResp.type).toBe("detection");
    if (probeResp.type !== "detection") throw new Error("unexpected response");
    expect(probeResp.detection.installed).toBe(true);
    expect(probeResp.detection.authenticated).toBe(true);
    expect(probeResp.detection.models.some((m) => m.id === "google-ai-ultra/hub-ultra-neon")).toBe(true);

    // 2. Wire real Harness + MainBrainAcpRunner -> ExternalAgentService
    const scripted = createScriptedModels("unused-api", "unused-model", () => {
      throw new Error("Paid built-in API must NEVER be invoked when Pi Main Brain is active!");
    });
    const harness = await Harness.open(
      new MemoryStorage(),
      {
        models: scripted.models,
        registry: createRegistry({ docs: [KuloStateDoc, MainBrainStateDoc], tasks: [], extensions: [] }),
        onWake: () => {},
      },
      BG,
    );
    cleanupFns.push(() => harness.close(BG));
    await harness.root(BG, { agent: { model: { provider: "unused-api", modelId: "unused-model" } } });
    const topicId = await harness.commit(async (tx) => ensureDefaultRootTopic(await tx.doc(KuloStateDoc)).id, BG);

    const localEnvDesc: EnvNodeDescriptor = {
      id: "local", name: "Local Mac", platform: process.platform, arch: process.arch,
      executionKind: "computer", online: true, capabilities: ["external-agents"], rootDir: envRoot,
    };
    const piClient: ExternalClientConnection = {
      id: "pi:local", kind: "pi", envId: "local", executable: realPiBin!,
      version: probeResp.detection.version, verifiedAt: Date.now(), updatedAt: Date.now(),
      capabilityHints: probeResp.detection.capabilityHints, models: probeResp.detection.models,
    };

    const authorizedCalls: Array<{ name: string; action: unknown; conversationId: number }> = [];
    const runner = new MainBrainAcpRunner({
      harness,
      envManager: {
        localEnvId: "local",
        getEnvDescriptor: (id) => (id === "local" ? localEnvDesc : undefined),
        listEnvs: () => [localEnvDesc],
        requestExternalAgent: (_envId: string, req: ExternalAgentRequest) => extService.request(req),
        onExternalAgentStreamDelta: (listener) => {
          extService.setStreamDeltaHandler(listener);
          return () => extService.setStreamDeltaHandler(undefined);
        },
      },
      getSettings: () => ({
        model: {
          mainBrain: {
            provider: "acp:pi",
            clientId: "pi:local",
            modelId: "google-ai-ultra/hub-ultra-neon",
            thinkingLevel: "medium",
            posture: "isolated_brain",
          },
          defaultProvider: "",
          defaultModel: "",
        },
        externalClients: { "pi:local": piClient },
        presentation: { agentName: "Kulo", language: "zh" },
      }),
      resolveEnabledMcpTools: ({ kind, posture, capabilityHints }) => arbitrateCapabilities({
        kind, posture, scope: "main",
        httpMcp: capabilityHints?.httpMcp, nativeWebSearch: capabilityHints?.nativeWebSearch, nativeBrowser: capabilityHints?.nativeBrowser,
        host: { browserEnabled: true, desktopEnabled: true, androidOnline: true, memoryEnabled: true, hasConnections: true, allowCollab: true, hasSkills: true },
      }).enabledMcpTools,
      onLiveChange: () => {},
      pollIntervalMs: 50,
    });
    cleanupFns.push(() => runner.close());

    extService.setMainBrainToolHandler(async (inv) => {
      const auth = await runner.authorizeToolCall(inv);
      expect(auth).toBeDefined();
      authorizedCalls.push({ name: inv.name, action: inv.args.action, conversationId: auth!.conversationId });
      return { ok: true, accepted: true };
    });

    // Turn 1 through MainBrainAcpRunner
    const convId = Number(ROOT_CONVERSATION_ID);
    const turn1 = runner.enqueueTurn({ topicId, conversationId: convId, promptText: "记住我喜欢深色模式，再帮我画一张霓虹山脉" });
    await turn1.done;

    expect(authorizedCalls).toEqual(expect.arrayContaining([
      { name: "kulo_memory", action: "retain", conversationId: convId },
      { name: "kulo_present", action: "generate_image", conversationId: convId },
    ]));

    // Verify durable MainBrainSessionBinding persisted with Pi's sessionId!
    const bindingAfterT1 = await harness.commit(async (tx) => {
      const b = (await tx.doc(MainBrainStateDoc)).sessions[String(convId)];
      return b ? JSON.parse(JSON.stringify(b)) as { clientId?: string; sessionId?: string } : undefined;
    }, BG);
    expect(bindingAfterT1?.clientId).toBe("pi:local");
    expect(isValidPiSessionId(bindingAfterT1?.sessionId)).toBe(true);

    // Turn 2 through MainBrainAcpRunner -> resumes the persisted Pi session with byte-identical system prompt & tool schemas!
    const turn2 = runner.enqueueTurn({ topicId, conversationId: convId, promptText: "继续聊聊刚才的图" });
    await turn2.done;

    expect(llmSnapshots).toHaveLength(3);
    expect(llmSnapshots[2]!.sys).toBe(llmSnapshots[0]!.sys);
    expect(llmSnapshots[2]!.tools).toEqual(llmSnapshots[0]!.tools);
    const legacyTools = MAIN_BRAIN_MCP_TOOL_NAMES.filter(name =>
      name !== "kulo_service" && name !== "kulo_evolve" && name !== "kulo_customization" && name !== "kulo_watch");
    expect([...llmSnapshots[0]!.tools].sort()).toEqual(legacyTools.map(name => `mcp__kulo_brain__${name}`).sort());
  }, 30_000);

  it("refreshes Pi remote model catalog during probe (syncing models-store.json and failing open on refresh error)", async () => {
    const root = useTempDir("kulo-pi-catalog-refresh-");
    const fakeHome = path.join(root, "home");
    const sourceAgentDir = path.join(fakeHome, ".pi", "agent");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(sourceAgentDir, { recursive: true });

    let storeVisibleDuringPipe = false;
    const { pipeFactory } = createMockPiPipe((cmd, emit) => {
      const id = cmd.id as string;
      if (cmd.type === "get_state") {
        emit({ id, type: "response", command: "get_state", success: true, data: { model: { provider: "google-ai-ultra", id: "gemini-helium" } } });
      } else if (cmd.type === "get_available_models") {
        emit({
          id, type: "response", command: "get_available_models", success: true,
          data: {
            models: [{
              provider: "google-ai-ultra", id: "gemini-helium", name: "Gemini Helium", reasoning: true,
              thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
            }],
          },
        });
      }
    });

    const spyPipe: typeof pipeFactory = async (spec) => {
      const storePath = path.join(spec.env.PI_CODING_AGENT_DIR ?? "", "models-store.json");
      storeVisibleDuringPipe = fs.existsSync(storePath);
      return pipeFactory(spec);
    };

    let refreshedDir = "";
    const probeRes = await connectPi({
      binding: { kind: "pi", envId: "local" },
      executable: "/usr/local/bin/pi",
      cwd: root,
      readOnly: true,
      prompt: "",
      timeoutMs: 10_000,
      servers: [],
      pipe: spyPipe,
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: () => {},
      permission: async () => "",
    }, true, {
      stateDir,
      homeDir: fakeHome,
      sourceAgentDir,
      refreshCatalog: (dir) => {
        refreshedDir = dir;
        fs.writeFileSync(path.join(dir, "models-store.json"), JSON.stringify({
          "google-ai-ultra": { checkedAt: Date.now(), lastModified: Date.now(), models: [{ id: "gemini-helium" }] },
        }), { mode: 0o600 });
      },
    });
    await probeRes.driver.cleanup?.();
    expect(refreshedDir).toBe(sourceAgentDir);
    expect(storeVisibleDuringPipe).toBe(true);
    expect(probeRes.models.map((m) => m.id)).toContain("google-ai-ultra/gemini-helium");

    // Failing catalog refresh MUST NOT fail probe.
    const fallbackRes = await connectPi({
      binding: { kind: "pi", envId: "local" },
      executable: "/usr/local/bin/pi",
      cwd: root,
      readOnly: true,
      prompt: "",
      timeoutMs: 10_000,
      servers: [],
      pipe: pipeFactory,
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: () => {},
      permission: async () => "",
    }, true, {
      stateDir,
      homeDir: fakeHome,
      sourceAgentDir,
      refreshCatalog: () => { throw new Error("network unreachable"); },
    });
    await fallbackRes.driver.cleanup?.();
    expect(fallbackRes.authenticated).toBe(true);
    expect(fallbackRes.models.map((m) => m.id)).toContain("google-ai-ultra/gemini-helium");

    // Verify refreshPiModelCatalogs invokes `pi --agent-dir <dir> update --models` with PI_OFFLINE stripped.
    if (process.platform !== "win32") {
      const recordFile = path.join(root, "refresh-record.json");
      const fakePi = path.join(root, "fake-pi.mjs");
      fs.writeFileSync(fakePi, [
        `#!${process.execPath}`,
        `import fs from "node:fs";`,
        `fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ argv: process.argv.slice(2), agentDir: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE ?? null, skipVersion: process.env.PI_SKIP_VERSION_CHECK ?? null }));`,
      ].join("\n"), { mode: 0o755 });
      const ok = await refreshPiModelCatalogs({
        executable: fakePi,
        sourceAgentDir,
        warmEnv: { PI_OFFLINE: "1" },
        timeoutMs: 5_000,
      });
      expect(ok).toBe(true);
      const rec = JSON.parse(fs.readFileSync(recordFile, "utf8")) as Record<string, unknown>;
      expect(rec).toEqual({
        argv: ["--agent-dir", sourceAgentDir, "update", "--models"],
        agentDir: sourceAgentDir,
        offline: null,
        skipVersion: "1",
      });
    }
  });

  it.skipIf(!realPiBin)("LIVE with real pi binary: exposes remote catalog overlay models (e.g. google-ai-ultra/gemini-helium) from models-store.json", async () => {
    const root = useTempDir("kulo-pi-helium-overlay-");
    const fakeHome = path.join(root, "home");
    const sourceAgentDir = path.join(fakeHome, ".pi", "agent");
    const stateDir = path.join(root, "state");
    const controlRoot = path.join(root, "control");
    fs.mkdirSync(sourceAgentDir, { recursive: true });

    fs.writeFileSync(path.join(sourceAgentDir, "auth.json"), JSON.stringify({
      "google-ai-ultra": { type: "oauth", access: "mock-access", refresh: "mock-refresh", expires: Date.now() + 3600_000 },
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(sourceAgentDir, "models-store.json"), JSON.stringify({
      "google-ai-ultra": {
        checkedAt: Date.now(),
        // Must be newer than Pi's bundled model catalog timestamp so Pi overlays it.
        lastModified: Date.now() + 365 * 24 * 60 * 60 * 1000,
        models: [
          {
            id: "gemini-helium",
            name: "Gemini Helium",
            api: "google-interactions",
            provider: "google-ai-ultra",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            reasoning: true,
            thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1048576,
            maxTokens: 65536,
            type: "chat",
          },
        ],
      },
    }), { mode: 0o600 });

    const pipeFactory = createExternalPipeFactory({ controlRoot, kind: "pi", trustMode: "sandboxed" });
    const probeRes = await connectPi({
      binding: { kind: "pi", envId: "local" },
      executable: realPiBin!,
      cwd: root,
      readOnly: true,
      prompt: "",
      timeoutMs: 15_000,
      servers: [],
      pipe: pipeFactory,
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: () => {},
      permission: async () => "",
    }, true, { stateDir, homeDir: fakeHome, sourceAgentDir, refreshCatalog: false });
    await probeRes.driver.cleanup?.();

    const helium = probeRes.models.find((m) => m.id === "google-ai-ultra/gemini-helium");
    expect(helium).toBeDefined();
    expect(helium?.name).toBe("Gemini Helium (Google AI Ultra)");
    expect(helium?.efforts).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
  }, 20_000);
});
