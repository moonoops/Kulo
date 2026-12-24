import type { KuloHub } from "../../packages/hub/src/hub.js";
import { AssistantSorter } from "../../packages/hub/src/assistant-engine.js";
import { SORTER_BASELINE } from "../../packages/hub/src/assistant-state.js";
import { version } from "./candidates.js";
import { models, type Replay } from "./contracts.js";
import { startup } from "./hub.js";
import type { Recorder } from "./recordings.js";

export async function runSorter(hub: KuloHub, replay: Replay, rec: Recorder) {
  const { task, candidate } = replay, { input } = task;
  if (input.kind !== "sorter") throw new Error("Expected sorter");
  const actor = (await hub.collaboration.listAgents()).find(a => a.id === "orchestrator");
  if (!actor) throw new Error("Missing Orchestrator");
  const modelId = task.fault === "wrong-model" ? "other-model" : models.sorter;
  await hub.collaboration.saveAgent({
    expectedModelRevision: hub.getSettingsView().blocks.model.revision,
    ...actor, assistant: { defaultProvider: "openai", defaultModel: modelId, thinkingLevel: "off" }, allowBackgroundInference: true,
  });
  rec.evidence.startup = await startup(hub, actor.id);
  const reviewer = await hub.collaboration.saveAgent({ name: "Reviewer", instructions: "", memory: "" });
  // No local Env is enabled here. Only this isolated Hub can receive the injected batch.
  await hub.configureAssistantNotifications({ enabled: true });
  for (const rule of input.rules) {
    const created = await hub.assistantWatchRules.create({
      mode: "continuous", label: rule.id,
      ...(rule.keyword ? { keywords: [rule.keyword] } : {}), ...(rule.condition ? { condition: rule.condition } : {}),
      targetTopicId: rule.target === "root" ? "root" : reviewer.topicId,
    });
    rec.ruleIds.set(rule.id, created.id);
  }
  const alias = (id: string) => [...rec.ruleIds].find(([, key]) => key === id)?.[0] ?? "unknown";
  const policy = candidate?.kind === "hermes-gepa" && task.fault !== "stale-policy"
    ? { version: version(candidate), instructions: candidate.instructions } : SORTER_BASELINE;
  const sorter = new AssistantSorter({
    ledger: hub.assistantLedger, ambientModel: hub.ambientModel, redact: text => hub.connectionManager.redact(text),
    getWatchConfig: () => hub.assistantWatchRules.list(), getSorterPolicy: async () => policy,
    onNotifyBrain: event => hub.assistantCoordinator.enqueueEscalation(event),
    onAnalyzed: events => hub.assistantCoordinator.clearUnanalyzed(events),
    onUnanalyzed: (events, rules) => hub.assistantCoordinator.noteUnanalyzed(events, rules),
  });
  try {
    const { inserted } = await hub.assistantLedger.ingestBatch("local", {
      driverId: "macos-notifications", streamId: "replay:local:macos-notifications", sourceEpoch: "first",
      batchId: "batch", cursorAfter: "1", events: input.events.map((event, index) => ({
        ...event, title: event.sender, nativeEventId: String(index), eventVersion: "1", threadHint: "replay",
        appId: "local.replay", appLabel: "Replay", occurredAt: Date.parse(task.time) + index, fidelity: "notification",
      })),
    }, text => hub.connectionManager.redact(text));
    sorter.enqueue(inserted);
    await sorter.flushAll();
    await hub.assistantCoordinator.waitIdle();
    const rows = await hub.assistantLedger.sorterHistory({ eventIds: inserted.map(e => e.id) });
    rec.evidence.events = rows.map(row => ({
      policy: row.decision.policyVersion, model: row.decision.modelVersion, disposition: row.digest.disposition, outcome: row.outcome,
      matches: (row.decision.matchedRuleIds ?? []).map(alias), eventIds: row.events.map(e => e.nativeEventId),
      recipients: row.recipients.map(r => ({ target: r.topicId === reviewer.topicId ? "reviewer" : r.topicId,
        rules: r.ruleIds.map(alias), outcome: r.outcome })),
    }));
  } finally {
    await sorter.close();
  }
}
