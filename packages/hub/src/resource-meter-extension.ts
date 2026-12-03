import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  AgentDoc, LiveDoc, ToolTask, defineExtension, hook,
  type ConversationId, type EntryRecord, type Extension, type Harness, type HookApi, type ModelRef,
} from "@earendil-works/pi-durable";
import type { CompactionConfig } from "@kulo/protocol";
import { HEALTH_PRIVATE_TOOL_NAMES } from "./builtin-memory-entries.js";
import { DEFAULT_COMPACTION_CONFIG, DEFAULT_CONTEXT_WINDOW, computeContextThresholds } from "./config.js";
import {
  resolveCapabilityProfileFromModel, resolveFrontierHarnessMode, unwrapThinkingModelId,
  type CapabilityDowngradeReason, type FrontierHarnessMode, type ModelCapabilityInput, type ModelCapabilityTier,
} from "./model-capability-profile.js";
import { estimateConversationContextTokens } from "./run-health-escalation.js";
import { isTerminatingToolRound, resolveRoleTurnBudget, type RunHealthRole } from "./run-health-policy.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import { SideQuestionsDoc } from "./side-question-store.js";
import { KuloStateDoc, isOrchestratorConversation, resolveTicketExecutionScope } from "./state.js";

const MAX_TRACKED_RUNS = 512;
const ABANDONED_TOOL_CODES = new Set(["aborted", "abandoned", "interrupted", "restart_limit"]);
const CONTEXT_MILESTONES = { frontier: [50, 70, 85], standard: [50, 75] } as const;
const TURN_MILESTONES = [50, 75] as const;

export interface ResourceMeterSample {
  turns: number;
  maxTurns: number;
  ctxTokens: number;
  softLimit: number;
}

export interface ResourceMeterExtensionOptions {
  getHarness: () => Harness | undefined;
  getMode?: () => FrontierHarnessMode;
  getModels?: () => Models;
  getCompactionConfig?: () => CompactionConfig;
  metadataRegistry?: ModelCapabilityInput["registry"];
  resolveFallbackModel?: () => ModelRef | undefined;
  resolveRole?: (conversationId: ConversationId, context: Context) => RunHealthRole | undefined | Promise<RunHealthRole | undefined>;
  estimateContextTokens?: (conversationId: ConversationId, context: Context) => number | Promise<number>;
  now?: () => number;
}

export interface ResourceMeterController {
  readonly extension: Extension;
  markRunDowngraded(conversationId: number | ConversationId, runFirstEntryId: number, reason?: CapabilityDowngradeReason): void;
  isRunDowngraded(conversationId: number | ConversationId, runFirstEntryId: number): boolean;
  clear(): void;
}

function formatTokensK(tokens: number): string {
  return `${Math.round(Math.max(0, tokens) / 1_000)}K`;
}

export function formatResourceMeterLine(sample: ResourceMeterSample, elapsedMs?: number): string {
  const { turns, maxTurns, ctxTokens, softLimit } = sample;
  const pct = softLimit > 0 ? Math.round((Math.max(0, ctxTokens) / softLimit) * 100) : 0;
  const elapsed = elapsedMs !== undefined && Number.isFinite(elapsedMs) && elapsedMs >= 0
    ? ` elapsed=${(elapsedMs / 60_000).toFixed(1)}m` : "";
  return `[KULO_METER turn=${turns}/${maxTurns} ctx=${formatTokensK(ctxTokens)}/${formatTokensK(softLimit)}(${pct}%)${elapsed}]`;
}

export function evaluateResourceMeterMilestones(
  sample: ResourceMeterSample, tier: ModelCapabilityTier, emitted?: ReadonlySet<string>,
): string[] {
  const ctxPct = sample.softLimit > 0 ? (sample.ctxTokens / sample.softLimit) * 100 : 0;
  const turnPct = sample.maxTurns > 0 ? (sample.turns / sample.maxTurns) * 100 : 0;
  const crossed: string[] = [];
  for (const threshold of CONTEXT_MILESTONES[tier]) {
    if (ctxPct >= threshold) crossed.push(`ctx_${threshold}`);
  }
  for (const threshold of TURN_MILESTONES) {
    if (turnPct >= threshold) crossed.push(`turn_${threshold}`);
  }
  if (tier === "frontier" && sample.turns > 0 && sample.turns % 4 === 0) {
    crossed.push(`turn_periodic:${sample.turns}`);
  }
  return crossed.filter((key) => !emitted?.has(key));
}

async function resolveConversationRole(api: HookApi, context: Context): Promise<RunHealthRole | undefined> {
  const id = api.conversationId;
  const [state, settings, sideQuestions] = await Promise.all([
    api.snapshot(KuloStateDoc, context),
    api.snapshot(SettingsAssistantDoc, context),
    api.snapshot(SideQuestionsDoc, context),
  ]);
  if (isActiveSettingsConversation(id, settings)) return undefined;
  if (Object.values(sideQuestions?.records ?? {}).some((record) => record?.conversationId === Number(id))) return undefined;
  const scope = resolveTicketExecutionScope(state, id);
  if (scope) {
    if (scope.ticket.executionDomain === "android") return undefined;
    return scope.isSubagent ? "subagent" : "worker";
  }
  return isOrchestratorConversation(id, state) ? "orchestrator" : undefined;
}

function firstEntryTimestamp(entry: EntryRecord | undefined): number | null {
  const data = entry?.data as { createdAt?: unknown } | undefined;
  const record = entry as (EntryRecord & { createdAt?: unknown; at?: unknown }) | undefined;
  return [entry?.model?.[0]?.timestamp, data?.createdAt, record?.createdAt, record?.at].find(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0,
  ) ?? null;
}

function entryRunKey(conversationId: number | ConversationId, runFirstEntryId: number): string {
  return `${Number(conversationId)}:${runFirstEntryId}`;
}

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.size >= MAX_TRACKED_RUNS && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createResourceMeterController(options: ResourceMeterExtensionOptions): ResourceMeterController {
  const milestonesByRun = new Map<string, Set<string>>();
  const downgradedRuns = new Map<string, CapabilityDowngradeReason>();
  const runStartTimestamps = new Map<string, number | null>();
  const now = options.now ?? Date.now;

  const extension = defineExtension({
    name: "kulo-resource-meter",
    hooks: [hook(ToolTask, {
      async afterTool(call, result, api, context) {
        const mode = options.getMode?.() ?? resolveFrontierHarnessMode();
        if (mode === "off" || call.parent !== undefined || context.abortSignal?.aborted ||
            result.diagnostics?.some((diagnostic) => ABANDONED_TOOL_CODES.has(diagnostic.code ?? ""))) return;

        const id = api.conversationId;
        const live = await api.snapshot(LiveDoc, id, context);
        const run = live?.run;
        const tools = live?.tools;
        if (!run || !tools?.length || tools.some((slot) => HEALTH_PRIVATE_TOOL_NAMES.has(slot.name))) return;
        const offered = tools.filter((slot) => !slot.unoffered);
        if (isTerminatingToolRound(offered.map((slot) => slot.name)) || call.id !== offered.at(-1)?.callId) return;

        const role = options.resolveRole ? await options.resolveRole(id, context) : await resolveConversationRole(api, context);
        if (!role) return;
        const agent = await api.snapshot(AgentDoc, id, context);
        const ref = agent?.model ?? options.resolveFallbackModel?.();
        let model: ReturnType<Models["getModel"]>;
        if (ref) {
          try {
            model = (options.getModels?.() ?? api.models).getModel(ref.provider, ref.modelId);
          } catch {
            model = undefined;
          }
        }
        const contextWindow = model?.contextWindow && model.contextWindow > 0 ? model.contextWindow : DEFAULT_CONTEXT_WINDOW;
        const baseCompaction = options.getCompactionConfig?.() ?? DEFAULT_COMPACTION_CONFIG;
        const unwrappedId = model?.id ?? (ref ? unwrapThinkingModelId(ref.modelId) : "");
        const modelCompaction = ref
          ? (unwrappedId ? agent?.compaction?.modelOverrides?.[`${ref.provider}/${unwrappedId}`] : undefined)
            ?? agent?.compaction?.modelOverrides?.[`${ref.provider}/${ref.modelId}`]
          : undefined;
        const agentCompaction = agent?.compaction;
        const compaction: CompactionConfig = {
          enabled: modelCompaction?.enabled ?? agentCompaction?.enabled ?? baseCompaction.enabled,
          reserveTokens: modelCompaction?.reserveTokens ?? agentCompaction?.reserveTokens ?? baseCompaction.reserveTokens,
          keepRecentTokens: modelCompaction?.keepRecentTokens ?? agentCompaction?.keepRecentTokens ?? baseCompaction.keepRecentTokens,
          backgroundTokens: modelCompaction?.backgroundTokens ?? agentCompaction?.backgroundTokens ?? baseCompaction.backgroundTokens,
        };
        const { softLimit } = computeContextThresholds(compaction, contextWindow);
        const { maxTurns } = resolveRoleTurnBudget(role, agent?.maxTurns);
        const { turns, first } = run;
        const runKey = first !== undefined ? entryRunKey(id, Number(first)) : `${Number(id)}:task:${String(run.taskId)}`;

        const harness = options.getHarness();
        const estimate = options.estimateContextTokens?.(id, context) ??
          (harness ? estimateConversationContextTokens(harness, id, context) : 0);
        let startedAt = runStartTimestamps.get(runKey);
        const firstEntry = startedAt === undefined && first !== undefined ? api.entry(first, context) : undefined;
        const [contextTokens, entry] = await Promise.all([estimate, firstEntry]);
        if (context.abortSignal?.aborted) return;
        if (firstEntry) {
          startedAt = firstEntryTimestamp(entry);
          setBounded(runStartTimestamps, runKey, startedAt);
        }
        // This slot's output has not been appended to the conversation yet.
        const outputChars = result.output?.reduce((chars, part) => chars + (part.type === "text" ? part.text.length : 0), 0) ?? 0;
        const ctxTokens = contextTokens + Math.ceil(outputChars / 4);

        const profile = resolveCapabilityProfileFromModel(model, { mode, registry: options.metadataRegistry });
        const tier = profile.tier === "frontier" && !downgradedRuns.has(runKey) && (role !== "orchestrator" || turns >= 3)
          ? "frontier" : "standard";
        const sample = { turns, maxTurns, ctxTokens, softLimit };
        const emitted = milestonesByRun.get(runKey);
        const milestones = evaluateResourceMeterMilestones(sample, tier, emitted);
        if (milestones.length === 0) return;

        const elapsedMs = startedAt != null ? now() - startedAt : undefined;
        const meterLine = formatResourceMeterLine(sample, elapsedMs);
        setBounded(milestonesByRun, runKey, new Set([...(emitted ?? []), ...milestones]));
        return {
          ...result,
          diagnostics: [...(result.diagnostics ?? []), { severity: "info", code: "kulo_meter", message: meterLine }],
        };
      },
    })],
  });

  return {
    extension,
    markRunDowngraded(conversationId, runFirstEntryId, reason = "doom_loop_brake") {
      const key = entryRunKey(conversationId, runFirstEntryId);
      if (!downgradedRuns.has(key)) setBounded(downgradedRuns, key, reason);
    },
    isRunDowngraded(conversationId, runFirstEntryId) {
      return downgradedRuns.has(entryRunKey(conversationId, runFirstEntryId));
    },
    clear() {
      milestonesByRun.clear();
      downgradedRuns.clear();
      runStartTimestamps.clear();
    },
  };
}
