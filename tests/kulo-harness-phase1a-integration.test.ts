import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Message, type Models } from "@earendil-works/pi-ai";
import {
  AgentDoc, AssistantEntry, Harness, LiveDoc, MemoryStorage, ToolResultEntry, UserEntry,
  createRegistry, defineExtension, defineTool, type AgentChange, type AgentState, type Conversation, type ConversationId,
  type EntryRecord, type Extension, type HarnessOptions, type HookApi, type ToolHooks, type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";
import { obj } from "@earendil-works/pi-schema";
import { defaultRolePresets, type EnvNodeDescriptor, type ExecutionTrustMode, type TicketRecord } from "@kulo/protocol";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createOrchestratorBashWrapExtension, createWorkerBashWrapExtension } from "../packages/hub/src/bash-telemetry-wrap.js";
import { serializeCompactionMessages, withKuloCompactionModels } from "../packages/hub/src/compaction-redaction.js";
import { DEFAULT_COMPACTION_CONFIG, computeContextThresholds, resolveHubConfig } from "../packages/hub/src/config.js";
import { historyEntryText } from "../packages/hub/src/conversation-history.js";
import { createCredentialRedactionExtension } from "../packages/hub/src/credential-redaction.js";
import { createHarnessFrontierWiring } from "../packages/hub/src/harness-frontier-wiring.js";
import { extractDisplayMessages, summarizeEntryForInspect } from "../packages/hub/src/hub-display-projection.js";
import { consumeAuthenticWorkerOverflowMarker, registerAuthenticWorkerOverflowMarker } from "../packages/hub/src/internal-telemetry-strip.js";
import { extractEntryTextAndRole } from "../packages/hub/src/memory-flush-extract.js";
import { DEFAULT_MODELS_DEV_URL, KuloModelMetadataRegistry } from "../packages/hub/src/model-metadata-registry.js";
import { withThinkingLevelModels } from "../packages/hub/src/models.js";
import { createOrchestratorCodingGuardExtension } from "../packages/hub/src/orchestrator-coding-guard.js";
import { createResourceMeterController, type ResourceMeterExtensionOptions } from "../packages/hub/src/resource-meter-extension.js";
import { createRunHealthController, type RunHealthExtensionOptions } from "../packages/hub/src/run-health-extension.js";
import { extractOutcomesForAssistantRound } from "../packages/hub/src/run-health-outcomes.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { SideQuestionsDoc } from "../packages/hub/src/side-question-store.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHealthWriteToolsExtension } from "../packages/hub/src/tools-health-write.js";
import { createWorkerExtension } from "../packages/hub/src/tools-worker.js";
import { createWorkerOverflowWrapExtension } from "../packages/hub/src/worker-overflow-wrap.js";
import { openTestHub } from "./helpers/secure-hub.js";

const provider = "anthropic";
const frontier = "claude-opus-4-6";
const stronger = "claude-opus-5-5";
const standard = "test-small";
const window = 256_000;
const clock = 1_800_000_000_000;
const identity = (text: string) => text;
const markerPattern = /\[KULO_(?:METER|BASH)\b/;
const meter = "[KULO_METER turn=4/60 ctx=1K/128K(1%)]";
const bash = "[KULO_BASH elapsed=9ms timeout=300s]";
const block = (...lines: string[]) => `<harness>\n${lines.join("\n")}\n</harness>`;
const output = (text: string) => [{ type: "text" as const, text }];
const tool = (name: string, execute: ToolRegistration["execute"] = async () => ({ output: output("probe output") })) =>
  defineTool({ name, parameters: obj({}, { open: true }), description: `Fixture ${name}`, execute });
const probe = (turn: number) => fauxToolCall("probe", { turn }, { id: `probe-${turn}` });
const round = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
const results = (entries: readonly EntryRecord[]) => entries.filter(ToolResultEntry.is);
const diagnostics = (entries: readonly EntryRecord[], code: string) => results(entries).flatMap((e) => e.data.diagnostics.filter((d) => d.code === code));
const meterTurns = (entries: readonly EntryRecord[]) => diagnostics(entries, "kulo_meter").map((d) => Number(/turn=(\d+)/.exec(d.message)?.[1]));
const resultMessage = (entry: EntryRecord) => entry.model?.find((m) => m.role === "toolResult")!;
const textOf = (message: Message) => typeof message.content === "string" ? message.content :
  message.content.flatMap((p) => p.type === "text" ? [p.text] : []).join("\n");
function modelFixture(local = false, modelIds = [frontier, stronger, standard]) {
  const faux = fauxProvider({ provider, models: modelIds.map((id) => ({ id, contextWindow: window, maxTokens: 64_000, reasoning: true })) });
  const models = createModels();
  models.setProvider(local ? faux.provider : { ...faux.provider,
    getModels: () => faux.models.map((model) => ({ ...model, baseUrl: "https://fixture.example" })) });
  return { faux, models };
}

async function openHarness(models: Models, extensions: readonly Extension[], options: Partial<HarnessOptions> = {}, sqlite = false) {
  const registry = createRegistry();
  for (const extension of extensions) registry.install(extension);
  const directory = sqlite ? mkdtempSync(join(tmpdir(), "kulo-phase1a-db-")) : undefined;
  const storage = directory ? await openNodeSqliteStorage(join(directory, "test.sqlite")) : new MemoryStorage();
  const report = vi.fn();
  const harness = await Harness.open(storage, { models, registry, now: () => clock, settings: { compaction: { enabled: false } }, onReport: report, ...options }, ctx);
  onTestFinished(async () => {
    await harness.close(ctx); await storage.close(ctx);
    if (directory) rmSync(directory, { recursive: true, force: true });
    expect(report.mock.calls).toEqual([]);
  });
  return harness;
}

async function fixture(options: {
  scope?: "root" | "project" | "worker" | "subagent" | "android" | "settings" | "side" | "other";
  tools?: ToolRegistration[]; extensions?: Extension[]; local?: boolean; sqlite?: boolean;
  agent?: AgentChange; harnessOptions?: Partial<HarnessOptions>; meter?: Partial<ResourceMeterExtensionOptions>; health?: Partial<RunHealthExtensionOptions>;
} = {}) {
  const { faux, models } = modelFixture(options.local);
  const directory = mkdtempSync(join(tmpdir(), "kulo-phase1a-env-"));
  let harness: Harness | undefined;
  const resource = createResourceMeterController({ getHarness: () => harness, now: () => clock + 60_000, ...options.meter });
  const health = options.health && createRunHealthController({ getHarness: () => harness, redact: identity, ...options.health });
  onTestFinished(() => { resource.clear(); health?.close(); rmSync(directory, { recursive: true, force: true }); });
  const fixtures = defineExtension({ name: "phase1a-fixtures", tools: options.tools ?? [tool("probe")] });
  const extensions = [createCredentialRedactionExtension(identity), fixtures, ...(options.extensions ?? []), ...(health ? [health.extension] : []), resource.extension];
  harness = await openHarness(models, extensions, { env: () => new NodeExecutionEnv({ cwd: directory }), ...options.harnessOptions }, options.sqlite);
  const scope = options.scope ?? "root";
  const setup: NonNullable<Parameters<Harness["root"]>[1]> = {
    agent: { model: { provider, modelId: frontier }, extensions, cwd: directory, maxTurns: 60, ...options.agent },
    async init(tx, id) {
      const state = await tx.doc(KuloStateDoc);
      if (scope === "project") {
        (state.conversationToTopic ??= {})[String(id)] = "project-topic";
        (state.topics ??= {})["project-topic"] = { id: "project-topic", conversationId: Number(id), title: "Project", projectId: "project", createdAt: clock, updatedAt: clock };
      }
      if (scope === "settings") (await tx.doc(SettingsAssistantDoc)).conversationId = Number(id);
      if (scope === "side") (await tx.doc(SideQuestionsDoc)).records.q = {
        id: "q", parentTopicId: "root", parentConversationId: 1, conversationId: Number(id), title: "Question",
        status: "active", userTurnCount: 0, maxUserTurns: 3, createdAt: clock, updatedAt: clock, expiresAt: clock + 10_000,
      };
      if (scope === "worker" || scope === "subagent" || scope === "android") {
        const ticket: TicketRecord = { id: "T-1", commandId: "fixture", title: "Fixture", goal: "Inspect", scope: "test", role: "scout",
          status: "running", executionDomain: scope === "android" ? "android" : "computer", envId: "local", workspaceDir: directory,
          scratchDir: directory, runEpoch: 1, createdAt: clock, updatedAt: clock, workerConversationId: scope === "subagent" ? 1 : Number(id) };
        state.tickets[ticket.id] = ticket;
        if (scope === "subagent") {
          (state.conversationToSubagent ??= {})[String(id)] = "sub";
          (state.subagents ??= {}).sub = { id: "sub", name: "Scout", ticketId: ticket.id, role: "scout", roleLabel: "Scout", state: "running",
            parentConversationId: 1, conversationId: Number(id), readOnly: true, runs: 1, createdAt: clock, updatedAt: clock };
        } else state.conversationToTicket[String(id)] = ticket.id;
      }
    },
  };
  const useRoot = scope === "root" || scope === "settings" || scope === "side";
  const chat = useRoot ? await harness.root(ctx, setup) : await harness.createConversation({ ...setup, ownership: { kind: "ownerless" } }, ctx);
  return { harness, chat, faux, resource, health };
}

async function run(chat: Conversation) {
  const receipt = await chat.submit({ type: "input", content: "Run the fixture" }, ctx);
  expect((await receipt.wait(ctx)).status).toBe("done");
  return (await chat.entries({ order: "ascending" }, 200, undefined, ctx)).items;
}
afterEach(() => vi.unstubAllEnvs());

it("writes sparse frontier Worker diagnostics to the last offered slot in the existing SQLite entries", async () => {
  const compaction = { ...DEFAULT_COMPACTION_CONFIG, reserveTokens: 20_000, backgroundTokens: 16_000 };
  const softLimit = computeContextThresholds(compaction, window).softLimit;
  let tokens = 1_000;
  const options = { scope: "worker", sqlite: true, agent: { maxTurns: 22, compaction: {
    backgroundTokens: compaction.backgroundTokens, modelOverrides: { [`${provider}/${frontier}`]: { reserveTokens: 20_000 } },
  } }, meter: { estimateContextTokens: () => tokens } } as const;
  const active = await fixture(options);
  const off = await fixture({ ...options, meter: { getMode: () => "off" } });
  for (const session of [active, off]) session.faux.setResponses([
    ...Array.from({ length: 17 }, (_, index) => () => {
      const turn = index + 1;
      tokens = Math.floor(softLimit * (turn < 9 ? 0.01 : turn < 10 ? 0.5 : turn < 13 ? 0.7 : 0.85));
      return turn === 4 ? round(probe(turn), fauxToolCall("probe", { last: true }, { id: "last-offered" }), fauxToolCall("unoffered", {})) : round(probe(turn));
    }), fauxAssistantMessage("done"),
  ]);
  const entries = await run(active.chat);
  expect(entries.map((entry) => entry.kind)).toEqual((await run(off.chat)).map((entry) => entry.kind));
  expect(entries.every((entry) => !entry.edits?.length)).toBe(true);
  expect(meterTurns(entries)).toEqual([4, 8, 9, 10, 11, 12, 13, 16, 17]);
  const last = results(entries).find((entry) => resultMessage(entry).toolCallId === "last-offered")!;
  const contextK = Math.round((Math.floor(softLimit / 100) + 3) / 1000);
  const message = `[KULO_METER turn=4/22 ctx=${contextK}K/${Math.round(softLimit / 1000)}K(1%) elapsed=1.0m]`;
  expect(last.data.diagnostics).toContainEqual({ code: "kulo_meter", severity: "info", message });
  expect(textOf(resultMessage(last))).toContain(block(`[info] ${message}`));
});

it("uses refreshed model metadata for frontier cadence when the wiring receives the registry", async () => {
  vi.stubEnv("KULO_FRONTIER_HARNESS", "auto");
  const modelId = "phase1a-registry-opus-fixture";
  const { faux, models } = modelFixture(false, [modelId]);
  const metadataRegistry = new KuloModelMetadataRegistry({
    fetcher: async (url) => Response.json(url === DEFAULT_MODELS_DEV_URL ? {
      [provider]: { models: { [modelId]: { id: modelId, reasoning: true, limit: { context: window, output: 64_000 } } } },
    } : {}),
  });
  const deps = {
    getHarness: () => undefined,
    getModels: () => models,
    getExecutionTrustMode: () => "sandboxed" as const,
    getCompactionConfig: () => DEFAULT_COMPACTION_CONFIG,
    resolveFallbackModel: () => undefined,
    redact: identity,
  };
  const live = createHarnessFrontierWiring({ ...deps, metadataRegistry });
  const bundled = createHarnessFrontierWiring(deps);
  onTestFinished(() => { live.close(); bundled.close(); });
  expect(metadataRegistry.lookup(modelId)).toBeUndefined();
  expect(await metadataRegistry.refresh()).toMatchObject({ updated: true });

  const fixtures = defineExtension({ name: "phase1a-fixtures", tools: [tool("probe")] });
  for (const [wiring, turns] of [[live, [4, 5]], [bundled, [5]]] as const) {
    const extensions = [fixtures, wiring.resourceMeter.extension];
    const harness = await openHarness(models, extensions);
    const chat = await harness.root(ctx, { agent: { model: { provider, modelId }, extensions, maxTurns: 10 } });
    faux.setResponses([...Array.from({ length: 5 }, (_, i) => round(probe(i + 1))), fauxAssistantMessage("done")]);
    expect(meterTurns(await run(chat))).toEqual(turns);
  }
});

it.each(["resolved", "unavailable"] as const)("applies unwrapped overrides and inherits undefined compaction fields when model lookup is %s", async (lookup) => {
  const { models } = modelFixture();
  const modelId = `kulo-thinking:${Buffer.from(JSON.stringify([frontier, "high"])).toString("base64url")}`;
  const agent: AgentState = {
    model: { provider, modelId },
    maxTurns: 60,
    compaction: {
      enabled: false, keepRecentTokens: undefined, backgroundTokens: 16_000,
      modelOverrides: {
        [`${provider}/${frontier}`]: { enabled: undefined, reserveTokens: 20_000, backgroundTokens: undefined },
        [`${provider}/${modelId}`]: { reserveTokens: 32_000 },
      },
    },
  };
  const { extension } = createResourceMeterController({
    getHarness: () => undefined, getMode: () => "auto", resolveRole: () => "worker", estimateContextTokens: () => 110_000,
  });
  const { afterTool } = extension.hooks![0]!.handlers as ToolHooks;
  // Durable configuration drops undefined fields before persistence.
  const api = {
    conversationId: 1 as ConversationId,
    models: lookup === "resolved" ? withThinkingLevelModels(models) : models,
    snapshot: async (doc: unknown) => doc === LiveDoc
      ? { run: { turns: 1, taskId: "fixture-run" }, tools: [{ name: "probe", callId: "probe-1" }] }
      : doc === AgentDoc ? agent : undefined,
  } as HookApi;
  const thresholds = vi.spyOn(await import("../packages/hub/src/config.js"), "computeContextThresholds");
  onTestFinished(() => thresholds.mockRestore());

  const result = await afterTool(probe(1), {}, api, ctx);
  expect(thresholds).toHaveBeenCalledExactlyOnceWith({
    enabled: false, reserveTokens: 20_000, keepRecentTokens: DEFAULT_COMPACTION_CONFIG.keepRecentTokens, backgroundTokens: 16_000,
  }, window);
  expect(thresholds).toHaveReturnedWith(expect.objectContaining({ softLimit: 220_000 }));
  expect(result?.diagnostics).toEqual([{ code: "kulo_meter", severity: "info", message: "[KULO_METER turn=1/60 ctx=110K/220K(50%)]" }]);
});

it("keeps a successful tool result when the meter's model lookup throws synchronously", async () => {
  const models = createModels();
  const getModel = vi.spyOn(models, "getModel").mockImplementation(() => {
    throw new Error("Fixture model lookup failed");
  });
  const { chat, faux } = await fixture({ meter: { getMode: () => "auto", getModels: () => models } });
  faux.setResponses([round(probe(1)), fauxAssistantMessage("done")]);

  const entries = await run(chat);
  expect(getModel).toHaveBeenCalledExactlyOnceWith(provider, frontier);
  expect(results(entries).map(resultMessage)).toMatchObject([
    { toolCallId: "probe-1", isError: false, content: output("probe output") },
  ]);
});

it.each(["standard", "local", "downgraded"] as const)("only emits standard milestones for %s runs", async (mode) => {
  let tokens = 0;
  const session = await fixture({ scope: "subagent", local: mode === "local", agent: { maxTurns: 14,
    model: { provider, modelId: mode === "standard" ? standard : frontier } }, meter: { estimateContextTokens: () => tokens } });
  const { softLimit } = computeContextThresholds(DEFAULT_COMPACTION_CONFIG, window);
  session.faux.setResponses([...Array.from({ length: 12 }, (_, i) => async () => {
    if (!i && mode === "downgraded") {
      const live = await session.harness.snapshot(LiveDoc, session.chat.id, ctx);
      session.resource.markRunDowngraded(session.chat.id, Number(live?.run?.first));
    }
    tokens = softLimit * (i < 1 ? 0.01 : i < 3 ? 0.5 : i < 5 ? 0.7 : 0.75);
    return round(probe(i + 1));
  }), fauxAssistantMessage("done")]);
  expect(meterTurns(await run(session.chat))).toEqual([2, 6, 7, 11]);
});

it("uses standard cadence for the first two Orchestrator rounds and omits an unknown elapsed time", async () => {
  let tokens = 0;
  const { chat, faux } = await fixture({ harnessOptions: { now: () => 0 }, meter: { estimateContextTokens: () => tokens } });
  const { softLimit } = computeContextThresholds(DEFAULT_COMPACTION_CONFIG, window);
  faux.setResponses([() => { tokens = softLimit * 0.5; return round(probe(1)); },
    () => { tokens = softLimit * 0.7; return round(probe(2)); }, round(probe(3)), round(probe(4)), fauxAssistantMessage("done")]);
  const entries = await run(chat);
  expect(meterTurns(entries)).toEqual([1, 3, 4]);
  for (const diag of diagnostics(entries, "kulo_meter")) expect(diag.message).not.toContain("elapsed=");
});

it.each(["settings", "side", "android", "other", "off", "terminating"] as const)("skips the %s scope or round before sampling", async (scope) => {
  if (scope === "off") vi.stubEnv("KULO_FRONTIER_HARNESS", "off");
  const estimate = vi.fn(() => window);
  const { chat, faux } = await fixture({ scope: scope === "off" || scope === "terminating" ? "root" : scope,
    tools: [tool("probe"), tool("kulo_report")], meter: { estimateContextTokens: estimate } });
  faux.setResponses([round(fauxToolCall(scope === "terminating" ? "kulo_report" : "probe", {})), fauxAssistantMessage("done")]);
  expect(meterTurns(await run(chat))).toEqual([]);
  expect(estimate).not.toHaveBeenCalled();
});

it("keeps health rounds private and the real health writer reachable, and skips abandoned and nested results", async () => {
  const estimate = vi.fn(() => window);
  const health = createHealthWriteToolsExtension(() => ({ getConfig: () => ({ enabled: false, aiAccessEnabled: false }) } as never));
  const errors = ["aborted", "abandoned", "interrupted", "restart_limit"];
  const calls = [tool("probe"), ...errors.map((code) => tool(code, async () => ({ diagnostics: [{ code, severity: "error", message: code }] }))),
    tool("parent", async (_args, api, context) => {
      expect((await api.executeTool("nested", {}, context)).diagnostics).toEqual([]);
      return { output: output("parent output") };
    }), tool("nested")];
  const { chat, faux } = await fixture({ tools: calls, extensions: [health], agent: { modelTools: [...calls, ...health.tools!] },
    meter: { estimateContextTokens: estimate } });
  faux.setResponses([round(fauxToolCall("kulo_health_write", { action: "profile_rollback", target_version: 1 }), probe(1)),
    round(fauxToolCall("kulo_apple_health", {}), probe(2)), ...errors.map((code) => round(fauxToolCall(code, {}))),
    round(fauxToolCall("parent", {})), fauxAssistantMessage("done")]);
  const entries = await run(chat);
  const write = results(entries).map(resultMessage).find((message) => message.toolName === "kulo_health_write");
  expect(textOf(write!)).toContain("health_source_disabled");
  expect(results(entries)).toHaveLength(9);
  expect(meterTurns(entries)).toEqual([7]);
  expect(estimate).toHaveBeenCalledOnce();
});

it.each(["root", "project"] as const)("injects soft handoff at turn 15 for a %s Orchestrator", async (scope) => {
  const handoffs: number[] = [];
  const { chat, faux } = await fixture({ scope, health: {} });
  faux.setResponses(Array.from({ length: 17 }, (_, i) => ({ messages }) => {
    if (messages.some((message) => textOf(message).includes("[KULO_RUN_HEALTH:SOFT_HANDOFF]"))) handoffs.push(i);
    return i < 16 ? round(probe(i + 1)) : fauxAssistantMessage("done");
  }));
  await run(chat);
  expect(handoffs).toEqual([15]);
});

it.each(["doom_loop_brake", "model_escalation", "judge_stuck"] as const)("wires %s to standard cadence for the active run", async (reason) => {
  const brake = reason === "doom_loop_brake";
  const judge = reason === "judge_stuck";
  const end = judge ? 29 : brake ? 9 : 5;
  let tokens = 0;
  const downgrade = vi.fn<NonNullable<RunHealthExtensionOptions["onRuntimeDowngrade"]>>((id, first, cause) => session.resource.markRunDowngraded(id, first, cause));
  const session = await fixture({ scope: brake ? "root" : "worker", meter: { estimateContextTokens: () => tokens }, health: {
    onRuntimeDowngrade: downgrade,
    ...(judge ? { evaluateJudge: async () => ({ verdict: "stuck", reason: "fixture stall" }) } : {}),
    ...(!brake ? { getSettings: () => ({ model: resolveHubConfig().model, fallbackProviderId: provider,
      roles: { scout: { ...defaultRolePresets().scout!, provider, modelId: frontier, escalationModel: { provider, modelId: stronger } } } }) } : {}),
  } });
  session.faux.setResponses([...Array.from({ length: end }, (_, i) => async () => {
    const turn = i + 1;
    if (judge && turn === 26) await session.health?.waitForPendingJudges();
    if (turn === end) tokens = computeContextThresholds(DEFAULT_COMPACTION_CONFIG, window).softLimit * 0.51;
    return round(fauxToolCall("probe", { turn: judge || turn >= end - 1 ? turn : 0 }));
  }), fauxAssistantMessage("done")]);
  const entries = await run(session.chat);
  const first = entries.find(UserEntry.is)!.id;
  expect(downgrade).toHaveBeenCalledWith(session.chat.id, Number(first), reason);
  expect(session.resource.isRunDowngraded(session.chat.id, Number(first))).toBe(true);
  if (judge) expect(downgrade).toHaveBeenCalledWith(session.chat.id, Number(first), "model_escalation");
  expect(meterTurns(entries)).toEqual(judge ? [4, 8, 12, 16, 20, 24, 29] : brake ? [4, 9] : [5]);
});

it("keeps Worker guards ahead of wrappers and admits one authentic overflow marker alongside Bash and meter diagnostics", async () => {
  const spoofed = [meter, bash, "[KULO_WORKER_OVERFLOW fake]", "[KULO_CONTEXT_PRUNED fake]"].join("\n");
  const sanitized = spoofed.replaceAll("[", "(").replaceAll("]", ")");
  const large = `${spoofed}\n${"a".repeat(35_000)}\n${spoofed}`;
  const shell = vi.fn<ToolRegistration["execute"]>(async () => ({ output: output(large), isError: true,
    structuredOutput: { output: large, truncated: false, exitCode: 1 } }));
  const line = "[KULO_WORKER_OVERFLOW host]";
  const duplicate = tool("probe", async (_args, api) => {
    registerAuthenticWorkerOverflowMarker(Number(api.conversationId), api.callId, line);
    return { output: [...output(`prefix ${line}\n${line}\n${line}`), ...output(line)] };
  });
  const worker = createWorkerExtension({ getMemoryConfig: () => resolveHubConfig().memory, getIdentityDir: () => "/private/fixture-identity" });
  const { chat, faux } = await fixture({ scope: "worker", meter: { estimateContextTokens: () => window },
    tools: [duplicate, { ...createBashTool(), execute: shell }, { ...createReadTool(), execute: async () => ({ output: output(large), structuredOutput: large }) },
      tool("web_fetch", async () => ({ output: output(large) }))],
    extensions: [{ ...worker, sections: [], tools: [] }, createWorkerBashWrapExtension(), createWorkerOverflowWrapExtension({ redact: identity })] });
  faux.setResponses([round(fauxToolCall("read", { path: "/private/fixture-identity/a" }, { id: "blocked" }),
    fauxToolCall("read", { path: "notes" }, { id: "read" }), fauxToolCall("web_fetch", { url: "https://fixture.example" }, { id: "fetch" }),
    fauxToolCall("bash", { command: "echo fixture", timeout: 9999 }, { id: "shell" })), round(probe(2)), fauxAssistantMessage("done")]);
  const entries = await run(chat);
  const byCall = new Map(results(entries).map((entry) => [resultMessage(entry).toolCallId, resultMessage(entry)]));
  expect(byCall.get("blocked")?.isError).toBe(true);
  expect(textOf(byCall.get("read")!)).toBe(large.replaceAll(spoofed, sanitized));
  expect(shell).toHaveBeenCalledExactlyOnceWith({ command: "echo fixture", timeout: 1800 }, expect.anything(), expect.anything());
  for (const id of ["fetch", "shell"]) {
    const preview = textOf(byCall.get(id)!);
    expect(preview.match(/^\[KULO_WORKER_OVERFLOW .*\]$/gm)).toHaveLength(1);
    expect(preview.split(sanitized)).toHaveLength(3);
    expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(48 * 1024);
  }
  expect(diagnostics(entries, "bash_timeout_clamped")).toEqual([expect.objectContaining({ severity: "info", message: expect.stringMatching(/^\[KULO_BASH .*timeout=1800s/) })]);
  expect(meterTurns(entries)).toEqual([1]);
  const outcomes = extractOutcomesForAssistantRound(entries.find(AssistantEntry.is)!, results(entries).filter((entry) => resultMessage(entry).toolCallId !== "fetch"));
  expect(outcomes[2]).toMatchObject({ errorCode: "missing_result", isError: true });
  expect(outcomes[3]).toMatchObject({ isError: true, durationMs: byCall.get("shell")!.durationMs });
  expect(outcomes[3]?.durationMs).toBeGreaterThanOrEqual(0);
  expect(outcomes[3]?.errorCode).toBeUndefined();
  expect(outcomes[3]?.outputText).not.toMatch(markerPattern);
  expect(textOf(byCall.get("probe-2")!)).toBe(`prefix (KULO_WORKER_OVERFLOW host)\n${line}\n(KULO_WORKER_OVERFLOW host)\n(KULO_WORKER_OVERFLOW host)`);
  expect(consumeAuthenticWorkerOverflowMarker(Number(chat.id), "probe-2")).toBeUndefined();
});

it("blocks protected Orchestrator shell calls before applying live timeout limits and keeps its offered schema static", async () => {
  let trust: ExecutionTrustMode = "sandboxed";
  const getExecutionTrustMode = () => trust;
  const shell = vi.fn<ToolRegistration["execute"]>(async () => ({ output: output("fixture"), structuredOutput: { output: "fixture", truncated: false, exitCode: 0 } }));
  const guard = createOrchestratorCodingGuardExtension({ stateDir: "/private/fixture-state", mainWorkspaceDir: "/workspace",
    defaultIdentityDir: "/private/fixture-identity", getLiveIdentityDir: () => "/private/fixture-identity", getLiveMemoryAuthFile: () => "",
    envManager: { localEnvId: "local", isLocalEnv: () => true }, assertChatReadTarget: async () => {}, getProject: async () => { throw new Error("Unexpected project"); },
    getExecutionTrustMode, redact: identity });
  const { chat, faux } = await fixture({ tools: [{ ...createBashTool(), execute: shell }], extensions: [createOrchestratorBashWrapExtension({ getExecutionTrustMode }), guard] });
  const commands = ["rm -rf /", "cat /private/fixture-identity/state", "echo a", "echo b", "echo c", "echo d"];
  const registration = async () => (await chat.agent(ctx)).tools.find((item) => item.name === "bash");
  const original = await registration();
  faux.setResponses([...commands.map((command, index) => () => {
    if (index === 4) trust = "trusted";
    return round(fauxToolCall("bash", { command, ...(index === 2 || index === 4 ? {} : { timeout: 9000 }) }));
  }), fauxAssistantMessage("done")]);
  const entries = await run(chat);
  expect(shell.mock.calls.map(([args]) => args)).toEqual([60, 300, 120, 600].map((timeout, i) => ({ command: commands[i + 2], timeout })));
  expect(results(entries).slice(0, 2).map((entry) => resultMessage(entry).isError)).toEqual([true, true]);
  expect(diagnostics(entries, "bash_timeout_clamped").map((d) => d.message.match(/timeout=\d+s/)?.[0])).toEqual(["timeout=300s", "timeout=600s"]);
  expect(original?.description).toMatch(/60s.*300s.*120s.*600s/);
  expect(original?.description).not.toContain("no default timeout");
  expect((await registration())?.parameters).toEqual(original?.parameters);
});

it("strips telemetry from display, memory, history, and the native compaction request", async () => {
  const { models, faux } = modelFixture();
  const secret = "fixture-compaction-secret";
  const redact = (text: string) => text.replaceAll(secret, "[redacted]");
  const redaction = createCredentialRedactionExtension(identity);
  const harness = await openHarness(withKuloCompactionModels(models, redact), [redaction], { settings: { compaction: { enabled: false, keepRecentTokens: 128, reserveTokens: 512 } } });
  const chat = await harness.root(ctx, { agent: { model: { provider, modelId: frontier }, extensions: [redaction] } });
  const errorResult = (id: string, content: string) => ({ role: "toolResult" as const, toolName: "bash", toolCallId: id, content: output(content), isError: true, timestamp: clock });
  const mixed = errorResult("a", `stdout ${secret} ${"x".repeat(1912)}\n${block("[error] real diagnostic", `[info] ${meter}`)}`);
  const pure = errorResult("b", block(`[info] ${bash}`));
  await harness.commit(async (tx) => {
    await tx.appendEntry(UserEntry, chat.id, { model: [{ role: "user", content: "old", timestamp: clock }] });
    await tx.appendEntry(AssistantEntry, chat.id, { model: [round(...["a", "b"].map((id) => fauxToolCall("bash", { command: "echo fixture" }, { id })))] });
    for (const message of [mixed, pure]) await tx.appendEntry(ToolResultEntry, chat.id, { model: [message], data: { diagnostics: [] } });
    await tx.appendEntry(AssistantEntry, chat.id, { model: [fauxAssistantMessage("old answer")] });
    await tx.appendEntry(UserEntry, chat.id, { model: [{ role: "user", content: "recent ".repeat(180), timestamp: clock }] });
  }, ctx);
  const entries = (await chat.entries({ order: "ascending" }, 20, undefined, ctx)).items;
  const [mixedEntry, pureEntry] = results(entries);
  const display = extractDisplayMessages(entries, { includeToolResults: true });
  const projected = [JSON.stringify(display), summarizeEntryForInspect(mixedEntry!).summary, historyEntryText(mixedEntry!)?.text, extractEntryTextAndRole(mixedEntry!, identity)?.text];
  for (const text of projected) { expect(text).toContain("stdout"); expect(text).not.toMatch(markerPattern); }
  expect(JSON.stringify(display)).toContain("[error] real diagnostic");
  const empty = display.flatMap((item) => item.toolCalls ?? []).find((call) => call.id === "b");
  expect(empty?.result?.text).toBe("");
  expect(empty?.actionMeta?.errorBrief).toBeUndefined();
  expect([historyEntryText(pureEntry!), extractEntryTextAndRole(pureEntry!, identity)]).toEqual([undefined, undefined]);
  expect(serializeCompactionMessages([mixed, pure])).toContain("[error] real diagnostic");
  expect(serializeCompactionMessages([mixed, pure])).not.toMatch(markerPattern);
  const summaryPrompt = vi.fn();
  faux.setResponses([({ messages }) => { summaryPrompt(messages.map(textOf).join("\n")); return fauxAssistantMessage("summary"); }]);
  expect((await harness.waitForTask(await chat.compact(undefined, ctx), ctx)).state.outcome.status).toBe("completed");
  expect(summaryPrompt).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("[error] real diagnostic"));
  expect(summaryPrompt.mock.calls[0]?.[0]).not.toMatch(markerPattern);
  expect(summaryPrompt.mock.calls[0]?.[0]).not.toContain(secret);
});

it("installs the ordered extension chains on actual Hub conversations and closes cleanly", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "kulo-phase1a-hub-"));
  const { models } = modelFixture();
  // Conversation wiring does not use the Env relay socket.
  const server = vi.spyOn(net, "createServer").mockReturnValueOnce(Object.assign(new net.Server(), {
    listen(_port: number, _host: string, ready: () => void) { ready(); return this; },
    address: () => ({ address: "127.0.0.1", port: 9, family: "IPv4" }),
  }));
  onTestFinished(() => server.mockRestore());
  const hub = await openTestHub({ models, providerId: provider, config: { stateDir, memory: { ...resolveHubConfig().memory, enabled: false }, model: { defaultProvider: provider, defaultModel: frontier } } });
  onTestFinished(async () => { await hub.close(); rmSync(stateDir, { recursive: true, force: true }); });
  vi.spyOn(hub.envManager, "createWorkerExecutionEnv").mockImplementation((_envId, cwd) => new NodeExecutionEnv({ cwd }));
  const names = async (id: ConversationId) => (await hub.harness.snapshot(AgentDoc, id, ctx))?.extensions as string[];
  const root = await names(hub.rootConversation.id);
  expect(root.slice(0, 2)).toEqual(["kulo-credential-redaction", "kulo-orchestrator-tool-overflow"]);
  expect(root.indexOf("kulo-orchestrator-bash")).toBeLessThan(root.indexOf("kulo-orchestrator-guard"));
  expect(root.indexOf("kulo-resource-meter")).toBeGreaterThan(root.indexOf("kulo-run-health"));
  const topicNames = await names((await hub.createTopic("Fixture topic")).conversationId as ConversationId);
  expect(topicNames).toEqual(expect.arrayContaining(["kulo-resource-meter", "kulo-batch-tools"]));
  const phone: EnvNodeDescriptor = { id: "phone", name: "Test phone", online: true, kind: "reverse-ws", platform: "android", arch: "arm64", rootDir: "",
    executionKind: "native-device", capabilities: ["android-device", "android-native-v1"], connectedAt: clock, lastSeenAt: clock,
    android: { version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants: ["device", "observe", "control"], capabilities: [] } };
  const local = hub.envManager.getEnvDescriptor.bind(hub.envManager);
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => id === phone.id ? phone : local(id));
  const args = { commandId: "fixture", title: "Fixture", goal: "Inspect", scope: "test", executeAt: new Date(Date.now() + 86_400_000).toISOString() };
  const ticket = await hub.dispatchTicket(args);
  const mobile = await hub.dispatchTicket({ ...args, commandId: "android", envId: phone.id, executionDomain: "android" });
  const state = await hub.harness.snapshot(KuloStateDoc, ctx);
  const worker = await names(state!.tickets[ticket.id]!.workerConversationId as ConversationId);
  expect(worker[0]).toBe("kulo-credential-redaction");
  expect(worker.slice(worker.indexOf("kulo-worker"), worker.indexOf("kulo-worker") + 3)).toEqual(["kulo-worker", "kulo-worker-bash", "kulo-worker-overflow"]);
  expect(worker.indexOf("kulo-resource-meter")).toBeGreaterThan(worker.indexOf("kulo-run-health"));
  expect(await names(state!.tickets[mobile.id]!.workerConversationId as ConversationId)).toEqual([
    "kulo-credential-redaction", "kulo-android", "tool-search", "kulo-worker",
    "kulo-content", "kulo-skills", "kulo-run-health", "kulo-context-compaction",
  ]);
});
