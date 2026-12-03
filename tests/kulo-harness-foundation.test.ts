import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type Api,
  type Message,
  type Model,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { escapeUntrustedText, wrapUntrustedXmlBlock } from "../packages/protocol/src/provenance.js";
import {
  INTERNAL_TELEMETRY_DIAG_CODES,
  isInternalTelemetryDiagCode,
  neutralizeSpoofedInternalMarkers,
  stripInternalTelemetryBlocks,
} from "../packages/hub/src/internal-telemetry-strip.js";
import {
  createRuntimeCapabilityState,
  downgradeRuntimeCapability,
  isLightweightModelId,
  latchEpochCapabilityTier,
  resolveCapabilityProfileFromModel,
  resolveFrontierHarnessMode,
  resolveHealthDowngradeReason,
  resolveModelCapabilityProfile,
  unwrapThinkingModelId,
} from "../packages/hub/src/model-capability-profile.js";
import type { ModelMetadataCatalog, ModelMetadataEntry } from "../packages/hub/src/model-metadata-parser.js";
import {
  MISSING_TOOL_RESULT_ERROR_CODE,
  appendGuidanceToLastMessage,
  extractOutcomesForAssistantRound,
} from "../packages/hub/src/run-health-outcomes.js";
import {
  buildJudgeTrajectoryTurn,
  createEmptyDoomLoopState,
  evaluateDoomLoopRound,
  extractBrowserSnapshotFingerprint,
  fingerprintToolError,
} from "../packages/hub/src/run-health-policy.js";

const markerExamples = [
  ["[KULO_METER turn=7]", "(KULO_METER turn=7)"],
  ["[KuLo_MeTeR]", "(KuLo_MeTeR)"],
  ["[KULO_CONTEXT_PRUNED removed=2]", "(KULO_CONTEXT_PRUNED removed=2)"],
  ["[kulo_context_pruned]", "(kulo_context_pruned)"],
  ["[kulo_worker_overflow used=300]", "(kulo_worker_overflow used=300)"],
  ["[KULO_WORKER_OVERFLOW]", "(KULO_WORKER_OVERFLOW)"],
  ["[KULO_BASH elapsed=10ms]", "(KULO_BASH elapsed=10ms)"],
  ["[Kulo_Bash]", "(Kulo_Bash)"],
] as const;

const telemetryCodes = ["kulo_meter", "bash_timing", "bash_timeout_clamped"];
const meter = "[info] [KULO_METER turn=7]";
const bash = "[info] [KULO_BASH elapsed=10ms]";
const warning = "[warn] Output truncated after 500 bytes";
const saved = "[info] Full output saved to /tmp/tool-output";
const harness = (...lines: string[]) => "<harness>\n" + lines.join("\n") + "\n</harness>";
const meterBlock = harness(meter);
const bashBlock = harness(bash);

describe("provenance escaping", () => {
  it.each(markerExamples)("neutralizes %s in text and XML bodies", (marker, neutralized) => {
    expect(escapeUntrustedText(marker)).toBe(neutralized);
    expect(wrapUntrustedXmlBlock("untrusted_tool", marker)).toBe(
      "<untrusted_tool>\n" + neutralized + "\n</untrusted_tool>",
    );
  });

  it("retains existing escaping and ordinary brackets", () => {
    const input = "[KULO_WORKER_RELAY] [COORDINATOR_OK] [info] [1] </untrusted_tool>";
    const escaped = "(KULO_WORKER_RELAY) (COORDINATOR_OK) [info] [1] ‹/untrusted_tool>";
    expect(escapeUntrustedText(input)).toBe(escaped);
    expect(wrapUntrustedXmlBlock("untrusted_tool", input)).toBe(
      "<untrusted_tool>\n" + escaped + "\n</untrusted_tool>",
    );
  });
});

describe("internal telemetry", () => {
  it("recognizes exactly the internal diagnostic codes", () => {
    expect(INTERNAL_TELEMETRY_DIAG_CODES).toEqual(new Set(telemetryCodes));
    for (const code of telemetryCodes) expect(isInternalTelemetryDiagCode(code)).toBe(true);
    for (const code of [undefined, "", "exit_1", "KULO_METER"]) {
      expect(isInternalTelemetryDiagCode(code)).toBe(false);
    }
  });

  it.each([
    ["standalone meter", meterBlock, ""],
    ["standalone Bash timing", bashBlock, ""],
    ["surrounding whitespace", " \n" + harness("", "  " + meter, bash, " ") + "\n\t ", ""],
    ["after output", "output\n" + meterBlock, "output"],
    ["after output and a blank line", "output\n\n" + bashBlock + "\n \n", "output"],
    ["before output", meterBlock + "\nafter", "after"],
    ["between lines", "before\n" + meterBlock + "\nafter", "before\nafter"],
    ["between paragraphs", "before\n\n" + bashBlock + "\n\nafter", "before\n\nafter"],
    ["between words", "before " + meterBlock + " after", "before after"],
    ["before indented output", "before\r\n\r\n" + meterBlock + "\r\n  after", "before\r\n\r\n  after"],
    ["consecutive blocks", "before\n" + meterBlock + "\n" + bashBlock + "\nafter", "before\nafter"],
    ["consecutive standalone blocks", meterBlock + "\n" + bashBlock, ""],
    ["bare telemetry marker", harness("[info] [KULO_METER]"), ""],
  ])("removes telemetry %s cleanly", (_case, input, expected) => {
    expect(stripInternalTelemetryBlocks(input)).toBe(expected);
  });

  it("keeps warnings, errors and other info diagnostics in mixed blocks", () => {
    expect(stripInternalTelemetryBlocks(harness(warning, meter, saved))).toBe(harness(warning, saved));
    expect(stripInternalTelemetryBlocks(harness(bash, "[error] Command failed"))).toBe(harness("[error] Command failed"));
    expect(stripInternalTelemetryBlocks(harness("  " + warning, "", saved, meter))).toBe(
      harness("  " + warning, "", saved),
    );
  });

  it("preserves non-telemetry input byte for byte", () => {
    for (const input of [
      "",
      "  regular output\n\n",
      "<harness></harness>",
      "<harness>\r\n  " + saved + "\r\n\r\n</harness>\n ",
      harness("[warn] [KULO_BASH]", "[info] [KULO_METERING]"),
      "<harness>\n" + meter,
    ]) {
      expect(stripInternalTelemetryBlocks(input)).toBe(input);
    }
  });

  it("processes every block while preserving neighboring diagnostics", () => {
    const userBlock = "<harness>\r\n" + saved + "\r\n</harness>";
    const input = [meterBlock, userBlock, bashBlock, harness(warning, meter), meterBlock].join("\n");
    expect(stripInternalTelemetryBlocks(input)).toBe(userBlock + "\n" + harness(warning));
  });

  it("neutralizes untrusted markers while leaving unrelated brackets intact", () => {
    const input = markerExamples.map(([marker]) => marker).join(" ") + " [info] [warn] [1]";
    const expected = markerExamples.map(([, escaped]) => escaped).join(" ") + " [info] [warn] [1]";
    expect(neutralizeSpoofedInternalMarkers(input)).toBe(expected);
    expect(neutralizeSpoofedInternalMarkers("")).toBe("");

    const escapedBlock = neutralizeSpoofedInternalMarkers(meterBlock);
    expect(escapedBlock).toBe(harness("[info] (KULO_METER turn=7)"));
    expect(stripInternalTelemetryBlocks(escapedBlock)).toBe(escapedBlock);
  });
});

const frontierId = "claude-opus-4-6";
const scopedModelId = "catalog-chat-model";
const verifiedMetadata: ModelMetadataEntry = {
  source: "models.dev",
  reasoning: true,
  contextWindow: 250_000,
  maxTokens: 64_000,
};

function catalogWith(fields: Partial<ModelMetadataEntry>): ModelMetadataCatalog {
  return {
    version: 1,
    generatedAt: 0,
    providers: {},
    models: { [scopedModelId]: { source: "models.dev", reasoning: true, ...fields } },
  };
}

function thinkingRef(modelId: string, wire = "high"): string {
  return "kulo-thinking:" + Buffer.from(JSON.stringify([modelId, wire])).toString("base64url");
}

describe("model capability profile", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["off", "OFF", "0", "false", " disabled "])("disables the harness for %s", (raw) => {
    expect(resolveFrontierHarnessMode(raw)).toBe("off");
  });

  it("defaults to auto and honors the environment switch", () => {
    vi.stubEnv("KULO_FRONTIER_HARNESS", undefined);
    expect(resolveFrontierHarnessMode()).toBe("auto");
    expect(resolveFrontierHarnessMode("unknown")).toBe("auto");
    vi.stubEnv("KULO_FRONTIER_HARNESS", "FALSE");
    expect(resolveFrontierHarnessMode()).toBe("off");
    expect(resolveModelCapabilityProfile({ modelId: frontierId })).toMatchObject({
      tier: "standard", confidence: "none", reason: "env_disabled", catalogMatched: false,
    });
  });

  it("rejects missing IDs before consulting mode or the catalog", () => {
    const lookup = vi.fn();
    expect(resolveModelCapabilityProfile({ modelId: " \t ", mode: "off", registry: { lookup } })).toEqual({
      tier: "standard", confidence: "none", reason: "missing_model_id", modelId: "", catalogMatched: false,
    });
    expect(resolveModelCapabilityProfile({ modelId: frontierId, mode: "off", registry: { lookup } })).toMatchObject({
      tier: "standard", confidence: "none", reason: "env_disabled", catalogMatched: false,
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    "http://127.0.0.1:11434/v1",
    "http://localhost:8080/v1",
    "http://192.168.1.50:8000/v1",
    "http://my-mac.local:8080/v1",
  ])("rejects the private endpoint %s before looking up a frontier ID", (baseUrl) => {
    const lookup = vi.fn();
    expect(resolveModelCapabilityProfile({ modelId: frontierId, baseUrl, mode: "auto", registry: { lookup } })).toMatchObject({
      tier: "standard", confidence: "none", reason: "private_local_endpoint", catalogMatched: false,
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(["image", "tts", "live"] as const)("rejects the explicit %s purpose", (purpose) => {
    expect(resolveModelCapabilityProfile({ modelId: frontierId, purpose, mode: "auto" })).toMatchObject({
      tier: "standard", confidence: "none", reason: "non_chat_purpose", catalogMatched: true,
    });
  });

  it.each(["gpt-image-1", "whisper-1", "gemini-2.5-flash-preview-tts"])("rejects non-chat model %s", (modelId) => {
    expect(resolveModelCapabilityProfile({ modelId, mode: "auto" })).toMatchObject({
      tier: "standard", confidence: "none", reason: "non_chat_purpose",
    });
  });

  it("infers a non-chat purpose from output modalities", () => {
    const catalog = catalogWith({ ...verifiedMetadata, outputModalities: ["image"] });
    const input = { modelId: scopedModelId, catalog, mode: "auto" } as const;
    expect(resolveModelCapabilityProfile(input).reason).toBe("non_chat_purpose");
    expect(resolveModelCapabilityProfile({ ...input, outputModalities: ["text"] }).reason).toBe("tier_a_verified");
  });

  it.each([
    "gpt-5.4-mini", "gpt-4.1-nano", "gemini-2.5-flash", "gemini-3-flashx", "claude-haiku-4-5",
    "gemini-3.1-flash-lite", "mistral-small-2503", "model-tiny", "gpt-6.2-sol", "gemini-4-luna",
    "model-terra", "model-spark", "model-air", "gpt-4-turbo", "grok-code-fast-1", "model-lightning",
    "model-highspeed", "deepseek-r1-distill-qwen-32b", "qwen3-32b", "qwen3-235b-a22b",
    "gemini-2.5-flash@001",
  ])("rejects lightweight model %s even with qualifying metadata", (modelId) => {
    const registry = { lookup: () => verifiedMetadata };
    expect(isLightweightModelId(modelId)).toBe(true);
    expect(resolveModelCapabilityProfile({ modelId, mode: "auto", registry, tierBAllowlist: [modelId] })).toMatchObject({
      tier: "standard", confidence: "none", reason: "lightweight_model", catalogMatched: true,
    });
  });

  it("rejects unknown gateway IDs with synthetic frontier dimensions", () => {
    const modelId = "my-gateway-custom-model";
    expect(resolveModelCapabilityProfile({
      modelId,
      provider: "api-gateway",
      api: "openai-responses",
      baseUrl: "https://gateway.example.com/v1",
      reasoning: true,
      contextWindow: 256_000,
      maxTokens: 64_000,
      mode: "auto",
      tierBAllowlist: [modelId],
    })).toEqual({
      tier: "standard", confidence: "none", reason: "unverified_catalog_model", modelId, catalogMatched: false,
    });
  });

  it("requires catalog reasoning and respects an explicit runtime veto", () => {
    for (const input of [
      { modelId: "gpt-4o", reasoning: true },
      { modelId: frontierId, reasoning: false },
    ]) {
      expect(resolveModelCapabilityProfile({ ...input, mode: "auto" })).toMatchObject({
        tier: "standard", confidence: "none", reason: "no_reasoning", catalogMatched: true,
      });
    }
  });

  it("uses conservative dimensions and enforces both thresholds", () => {
    expect(resolveModelCapabilityProfile({
      modelId: frontierId, mode: "auto", contextWindow: 64_000,
    })).toMatchObject({ tier: "standard", reason: "small_context_window", contextWindow: 64_000 });
    expect(resolveModelCapabilityProfile({
      modelId: "deepseek-reasoner", mode: "auto", contextWindow: 500_000,
    })).toMatchObject({ tier: "standard", reason: "below_tier_a_threshold", contextWindow: 131_072 });
    expect(resolveModelCapabilityProfile({
      modelId: scopedModelId, mode: "auto", catalog: catalogWith({ contextWindow: 200_000, maxTokens: 16_384 }),
    })).toMatchObject({ tier: "standard", reason: "below_tier_a_threshold", contextWindow: 200_000, maxTokens: 16_384 });
    expect(resolveModelCapabilityProfile({
      modelId: frontierId, mode: "auto", contextWindow: 200_000, maxTokens: 32_000,
    })).toMatchObject({ tier: "frontier", confidence: "tier_a", contextWindow: 200_000, maxTokens: 32_000 });
  });

  it.each([NaN, Infinity, 0, -1, 250_000.5])("ignores invalid runtime dimensions (%s)", (value) => {
    expect(resolveModelCapabilityProfile({
      modelId: scopedModelId, mode: "auto", catalog: catalogWith(verifiedMetadata),
      contextWindow: value, maxTokens: value,
    })).toMatchObject({ tier: "frontier", contextWindow: 250_000, maxTokens: 64_000 });
  });

  it("requires valid catalog dimensions before considering runtime dimensions", () => {
    const input = { modelId: scopedModelId, mode: "auto", contextWindow: 256_000, maxTokens: 64_000 } as const;
    for (const fields of [{ maxTokens: 64_000 }, { contextWindow: 256_000.5, maxTokens: 64_000 }]) {
      const profile = resolveModelCapabilityProfile({ ...input, catalog: catalogWith(fields) });
      expect(profile).toMatchObject({ tier: "standard", reason: "small_context_window", catalogMatched: true });
      expect(profile).not.toHaveProperty("contextWindow");
    }
    for (const fields of [{ contextWindow: 256_000 }, { contextWindow: 256_000, maxTokens: Infinity }]) {
      const profile = resolveModelCapabilityProfile({ ...input, catalog: catalogWith(fields) });
      expect(profile).toMatchObject({ tier: "standard", reason: "below_tier_a_threshold", contextWindow: 256_000 });
      expect(profile).not.toHaveProperty("maxTokens");
    }
  });

  it.each([
    frontierId, "claude-opus-5-5", "claude-sonnet-4-6", "gpt-5.4", "gpt-6.2-astra",
    "gemini-4-hydrogen", "gemini-3.1-pro-preview", "o3",
  ])("verifies %s against the bundled catalog", (modelId) => {
    expect(resolveModelCapabilityProfile({ modelId, mode: "auto" })).toMatchObject({
      tier: "frontier", confidence: "tier_a", reason: "tier_a_verified", modelId, catalogMatched: true,
    });
  });

  it("unwraps thinking references and rejects malformed references", () => {
    expect(unwrapThinkingModelId(" " + frontierId + "\t")).toBe(frontierId);
    const modelId = thinkingRef(" " + frontierId + " ");
    expect(unwrapThinkingModelId(modelId)).toBe(frontierId);
    expect(resolveModelCapabilityProfile({ modelId, mode: "auto" })).toMatchObject({
      tier: "frontier", confidence: "tier_a", modelId: frontierId,
    });
    expect(isLightweightModelId(thinkingRef("GEMINI-2.5-FLASH@001"))).toBe(true);
    for (const ref of ["kulo-thinking:not-json", thinkingRef(frontierId, ""), thinkingRef("", "high")]) {
      expect(resolveModelCapabilityProfile({ modelId: ref, mode: "auto" })).toMatchObject({
        tier: "standard", confidence: "none", reason: "missing_model_id",
      });
    }
  });

  it("uses the injected registry with its scoped lookup hints", () => {
    const lookup = vi.fn().mockReturnValue(verifiedMetadata);
    const input = { modelId: scopedModelId, provider: "gateway", mode: "auto", registry: { lookup } } as const;
    expect(resolveModelCapabilityProfile({ ...input, preset: "anthropic", api: "anthropic-messages" }).tier).toBe("frontier");
    expect(lookup).toHaveBeenLastCalledWith(scopedModelId, { preset: "anthropic", api: "anthropic-messages" });
    expect(resolveModelCapabilityProfile({ ...input, api: "custom-unknown" }).tier).toBe("frontier");
    expect(lookup).toHaveBeenLastCalledWith(scopedModelId, { preset: "gateway" });

    lookup.mockReturnValue(undefined);
    expect(resolveModelCapabilityProfile({ ...input, modelId: frontierId }).reason).toBe("unverified_catalog_model");
  });

  it("resolves a pi-ai model with its runtime limits and handles an absent model", () => {
    const model: Model<Api> = {
      id: frontierId,
      name: "Claude Opus",
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: true,
      contextWindow: 250_000,
      maxTokens: 32_000,
    };
    expect(resolveCapabilityProfileFromModel(model, { mode: "auto" })).toMatchObject({
      tier: "frontier", confidence: "tier_a", contextWindow: 250_000, maxTokens: 32_000,
    });
    expect(resolveCapabilityProfileFromModel(undefined)).toEqual({
      tier: "standard", confidence: "none", reason: "missing_model_id", modelId: "", catalogMatched: false,
    });
  });

  it("promotes only explicitly allowlisted Tier-A models using normalized candidates", () => {
    const modelId = "publishers/anthropic/models/claude-opus-4-6@001";
    const input = { modelId, mode: "auto" } as const;
    for (const tierBAllowlist of [["CLAUDE-OPUS-4-6"], new Set(["claude-opus-4-6"])] as const) {
      expect(resolveModelCapabilityProfile({ ...input, tierBAllowlist })).toMatchObject({
        tier: "frontier", confidence: "tier_b", reason: "tier_b_verified", modelId, catalogMatched: true,
      });
    }
    expect(resolveModelCapabilityProfile({ ...input, tierBAllowlist: ["claude-opus-5-5"] }).confidence).toBe("tier_a");
    expect(resolveModelCapabilityProfile({
      modelId: "deepseek-reasoner", mode: "auto", tierBAllowlist: ["deepseek-reasoner"],
    })).toMatchObject({ tier: "standard", confidence: "none", reason: "below_tier_a_threshold" });
  });

  it("downgrades immutably and preserves the first reason and turn", () => {
    const profile = resolveModelCapabilityProfile({ modelId: frontierId, mode: "auto" });
    const state = Object.freeze(createRuntimeCapabilityState(profile));
    const downgraded = downgradeRuntimeCapability(state, "doom_loop_brake", 0);
    expect(state).toEqual({ baseProfile: profile, effectiveTier: "frontier", downgraded: false });
    expect(downgraded).toEqual({
      baseProfile: profile, effectiveTier: "standard", downgraded: true,
      downgradeReason: "doom_loop_brake", downgradedAtTurn: 0,
    });
    expect(downgradeRuntimeCapability(downgraded, "judge_stuck", 9)).toBe(downgraded);
    expect(downgradeRuntimeCapability(state, "judge_stuck")).not.toHaveProperty("downgradedAtTurn");

    const standard = createRuntimeCapabilityState(resolveModelCapabilityProfile({ modelId: frontierId, mode: "off" }));
    expect(downgradeRuntimeCapability(standard, "model_escalation", 3)).toBe(standard);
  });

  it("prioritizes wrap-up causes and retains the epoch tier through model changes", () => {
    expect(resolveHealthDowngradeReason({ forceWrapUpSource: "doom_loop", escalated: true })).toBe("doom_loop_brake");
    expect(resolveHealthDowngradeReason({ forceWrapUpSource: "judge_stuck", escalated: true })).toBe("judge_stuck");
    expect(resolveHealthDowngradeReason({ forceWrapUpSource: "turn_ceiling", escalated: true })).toBe("model_escalation");
    expect(resolveHealthDowngradeReason({ forceWrapUpSource: "turn_ceiling", escalated: false })).toBeUndefined();
    expect(resolveHealthDowngradeReason({})).toBeUndefined();
    expect(latchEpochCapabilityTier(undefined, "frontier")).toBe("frontier");
    expect(latchEpochCapabilityTier(undefined, "standard")).toBe("standard");
    expect(latchEpochCapabilityTier("frontier", "standard")).toBe("frontier");
    expect(latchEpochCapabilityTier("standard", "frontier")).toBe("standard");
  });
});

function entry(id: number, kind: string, model?: readonly Message[], data?: EntryRecord["data"]): EntryRecord {
  return {
    id: id as EntryRecord["id"],
    conversationId: 1 as EntryRecord["conversationId"],
    kind,
    ...(model !== undefined ? { model } : {}),
    ...(data !== undefined ? { data } : {}),
  };
}

function resultMessage(
  call: ToolCall,
  texts: readonly string[],
  options: Partial<Pick<ToolResultMessage, "isError" | "durationMs">> = {},
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: texts.map(fauxText),
    timestamp: 1,
    isError: false,
    ...options,
  };
}

const shellCall = fauxToolCall("bash", { command: "example" }, { id: "shell-call" });
const shellRound = entry(1, "pi.assistant", [fauxAssistantMessage(shellCall)]);

describe("assistant-round outcomes", () => {
  it.each(telemetryCodes)("ignores the diagnostic code %s on an error", (code) => {
    const message = resultMessage(shellCall, ["command failed\n" + meterBlock], { isError: true });
    const data = { diagnostics: [{ severity: "info", code, message: meter }] };
    const [outcome] = extractOutcomesForAssistantRound(shellRound, [entry(2, "pi.tool", [message], data)]);
    expect(outcome).toEqual({
      name: shellCall.name, arguments: shellCall.arguments, isError: true,
      outputText: "command failed", errorText: "command failed",
    });
  });

  it("chooses the real error diagnostic ahead of telemetry and earlier warnings", () => {
    const message = resultMessage(shellCall, ["command failed\n" + bashBlock], { isError: true });
    const data = { diagnostics: [
      { severity: "info", code: "kulo_meter", message: meter },
      { severity: "warn", code: "truncated", message: "output truncated" },
      { severity: "error", code: "exit_1", message: "boom" },
    ] };
    const [outcome] = extractOutcomesForAssistantRound(shellRound, [entry(2, "pi.tool", [message], data)]);
    expect(outcome).toMatchObject({ isError: true, errorCode: "exit_1", errorText: "boom command failed" });
  });

  it("handles malformed diagnostic payloads and skips telemetry-only text parts", () => {
    const message = resultMessage(shellCall, [meterBlock, bashBlock], { isError: true });
    for (const data of [
      { diagnostics: "invalid" },
      { diagnostics: [null, false, { severity: "error", code: 7, message: {} }] },
    ]) {
      expect(extractOutcomesForAssistantRound(shellRound, [entry(2, "pi.tool", [message], data)])).toEqual([
        { name: shellCall.name, arguments: shellCall.arguments, isError: true },
      ]);
    }
  });

  it.each([[42.25, 42], [0, 0]])("carries tool duration %s into the judge trajectory", (durationMs, rounded) => {
    const message = resultMessage(shellCall, ["done"], { durationMs });
    const result = { ...entry(2, "pi.tool", [message]), durationMs: 900 };
    const outcomes = extractOutcomesForAssistantRound(shellRound, [result]);
    expect(outcomes[0]?.durationMs).toBe(durationMs);
    expect(buildJudgeTrajectoryTurn(1, outcomes).tools[0]).toMatchObject({ ok: true, durationMs: rounded });
  });

  it.each([undefined, -1, NaN, Infinity])("ignores invalid or absent tool message duration %s", (durationMs) => {
    const message = resultMessage(shellCall, ["done"], durationMs === undefined ? {} : { durationMs });
    const result = { ...entry(2, "pi.tool", [message]), durationMs: 900 };
    const outcomes = extractOutcomesForAssistantRound(shellRound, [result]);
    expect(outcomes[0]).not.toHaveProperty("durationMs");
    expect(buildJudgeTrajectoryTurn(1, outcomes).tools[0]).not.toHaveProperty("durationMs");
  });

  it("ignores entries without an assistant tool call", () => {
    expect(extractOutcomesForAssistantRound(entry(1, "pi.assistant"), [])).toEqual([]);
    expect(extractOutcomesForAssistantRound(entry(1, "pi.user", [{ role: "user", content: "request", timestamp: 0 }]), [])).toEqual([]);
    expect(extractOutcomesForAssistantRound(entry(1, "pi.assistant", [fauxAssistantMessage("reply")]), [])).toEqual([]);
  });

  it("reports absent, empty and mismatched results as failed dispatches", () => {
    const call = fauxToolCall("kulo_dispatch", { goal: "Inspect the report" }, { id: "dispatch-call" });
    const round = entry(1, "pi.assistant", [fauxAssistantMessage(call)]);
    expect(MISSING_TOOL_RESULT_ERROR_CODE).toBe("missing_result");
    for (const results of [
      [],
      [entry(2, "pi.tool")],
      [entry(2, "pi.tool", [])],
      [entry(2, "pi.tool", [fauxAssistantMessage("unexpected role")])],
      [entry(2, "pi.tool", [resultMessage(shellCall, ["another call"])])],
    ]) {
      const outcomes = extractOutcomesForAssistantRound(round, results);
      expect(outcomes).toEqual([{
        name: "kulo_dispatch", arguments: call.arguments, isError: true,
        errorCode: MISSING_TOOL_RESULT_ERROR_CODE, errorText: "Tool result missing or aborted",
      }]);
      expect(buildJudgeTrajectoryTurn(1, outcomes).tools[0]).toMatchObject({ ok: false, errorCode: "missing_result" });
      expect(evaluateDoomLoopRound(createEmptyDoomLoopState(), outcomes).state.dispatchedInRun).toBe(false);
    }
  });

  it("keeps call order and matches results by call ID", () => {
    const second = fauxToolCall("bash", { command: "second example" }, { id: "second-call" });
    const round = entry(1, "pi.assistant", [fauxAssistantMessage([shellCall, fauxText("then"), second])]);
    const outcomes = extractOutcomesForAssistantRound(round, [
      entry(2, "pi.tool", [resultMessage(second, ["second"])]),
      entry(3, "pi.tool", [resultMessage(shellCall, ["first"])]),
    ]);
    expect(outcomes.map((outcome) => outcome.outputText)).toEqual(["first", "second"]);
  });

  it("keeps the same browser fingerprint with telemetry in primary and extra output", () => {
    const call = fauxToolCall("kulo_browser", { action: "snapshot" }, { id: "browser-call" });
    const round = entry(1, "pi.assistant", [fauxAssistantMessage(call)]);
    const output = JSON.stringify({ ok: true, data: { url: "https://example.com/" } });
    const snapshot = '- button "Continue" [ref=e1]';
    const plain = resultMessage(call, [output, snapshot]);
    const instrumented = resultMessage(call, [meterBlock, output + "\n\n" + meterBlock, bashBlock, snapshot + "\n" + bashBlock]);
    const [baseline] = extractOutcomesForAssistantRound(round, [entry(2, "pi.tool", [plain])]);
    const [withTelemetry] = extractOutcomesForAssistantRound(round, [entry(2, "pi.tool", [instrumented])]);
    expect(withTelemetry).toEqual(baseline);
    expect(withTelemetry).toMatchObject({ outputText: output, extraOutputTexts: [snapshot] });
    const fingerprint = extractBrowserSnapshotFingerprint(baseline?.outputText, baseline?.extraOutputTexts);
    expect(fingerprint).not.toBeNull();
    expect(extractBrowserSnapshotFingerprint(withTelemetry?.outputText, withTelemetry?.extraOutputTexts)).toEqual(fingerprint);
  });

  it("keeps the same failure fingerprint across telemetry turn numbers", () => {
    const output = "command failed";
    const expected = fingerprintToolError(shellCall.name, undefined, output);
    for (const turn of [2, 9]) {
      const timing = "[info] [KULO_METER turn=" + turn + "]";
      const message = resultMessage(shellCall, [output + "\n" + harness(timing)], { isError: true });
      const data = { diagnostics: [{ code: "kulo_meter", severity: "info", message: timing }] };
      const [outcome] = extractOutcomesForAssistantRound(shellRound, [entry(2, "pi.tool", [message], data)]);
      expect(fingerprintToolError(shellCall.name, outcome?.errorCode, outcome?.errorText)).toBe(expected);
    }
  });
});

describe("appendGuidanceToLastMessage", () => {
  const guidance = "Wrap up now.";
  const reply = fauxAssistantMessage("reply");

  it.each([["request", "request\n\nWrap up now."], ["", guidance]])(
    "appends guidance to user string content %j",
    (content, expected) => {
      const user = Object.freeze({ role: "user", content, timestamp: 0 } as const);
      const messages = Object.freeze([user, reply]);
      const updated = appendGuidanceToLastMessage(messages, guidance);
      expect(updated).not.toBe(messages);
      expect(updated[0]).toEqual({ ...user, content: expected });
      expect(updated[1]).toBe(reply);
      expect(messages[0]).toEqual({ role: "user", content, timestamp: 0 });
    },
  );

  it("adds a text part to user array content", () => {
    const user: Message = { role: "user", content: [fauxText("request")], timestamp: 0 };
    Object.freeze(user.content);
    Object.freeze(user);
    const other = Object.freeze({ role: "user", content: "earlier", timestamp: 0 } as const);
    const messages = Object.freeze([other, user, reply]);
    const updated = appendGuidanceToLastMessage(messages, guidance);
    expect(updated[0]).toBe(other);
    expect(updated[1]).toEqual({ ...user, content: [fauxText("request"), fauxText("\n\n" + guidance)] });
    expect(updated[2]).toBe(reply);
    expect(user.content).toEqual([fauxText("request")]);
  });

  it("updates the last tool result when it follows a user message", () => {
    const user = Object.freeze({ role: "user", content: "request", timestamp: 0 } as const);
    const result = Object.freeze(resultMessage(shellCall, ["done"]));
    Object.freeze(result.content);
    const messages = Object.freeze([user, result, reply]);
    const updated = appendGuidanceToLastMessage(messages, guidance);
    expect(updated[0]).toBe(user);
    expect(updated[1]).toEqual({ ...result, content: [fauxText("done"), fauxText("\n\n" + guidance)] });
    expect(updated[2]).toBe(reply);
    expect(result.content).toEqual([fauxText("done")]);
  });

  it("returns the original array when there is no eligible message", () => {
    const messages = Object.freeze([reply]);
    expect(appendGuidanceToLastMessage(messages, guidance)).toBe(messages);
  });
});
