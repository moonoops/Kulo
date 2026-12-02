import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { UserEntry, type Conversation, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import {
  APPLE_HEALTH_ALL_CATEGORIES, AppleHealthActivateResponseSchema, AppleHealthBaselinesSchema, AppleHealthClearResponseSchema,
  AppleHealthProfileSchema, AppleHealthSourceSyncStateV2Schema, AppleHealthSyncBatchResponseV2Schema,
  type AppleHealthDailyMetricInputV2, type AppleHealthSyncBatchV2, type MainSessionNotificationEvent,
} from "@kulo/protocol";
import { expect, it, vi } from "vitest";
import { AssistantProactiveWakeService } from "../packages/hub/src/assistant-proactive-wake.js";
import { AssistantDoc, NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH } from "../packages/hub/src/assistant-state.js";
import { buildContinuousFlushBatch } from "../packages/hub/src/memory-flush-extract.js";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";
import { startKuloHubServer } from "../packages/hub/src/server.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { openTestHub } from "./helpers/secure-hub.js";

const injury = "CANARY_INJURY_SHOULDER_98123";
const publicMarker = "OrdinaryChecklist799";
const dayMs = 86_400_000;
const dateString = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const timezone = "UTC";
const phoneId = "phase-one-phone";
const readTool = "kulo_apple_health";
const writeTool = "kulo_health_write";
const readReceiptId = "profile-before-erasure";
const writeReceiptId = "update-before-erasure";
const privacyNotice = NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH;

function workoutBatch(midnight: number, isBackfill: boolean): AppleHealthSyncBatchV2 {
  const startMs = midnight + 12 * 3_600_000;
  return {
    protocolVersion: 2, batchId: randomUUID(), contentHash: randomUUID(), sourceKind: "ios", deviceName: "Test iPhone",
    deviceModel: "iPhone", timezone, collectorVersion: 2, enabledCategories: [...APPLE_HEALTH_ALL_CATEGORIES],
    clearEpoch: 0, syncedAt: Date.now(), isBackfill,
    sleepSegments: [{ hkUuid: randomUUID(), startMs: midnight, endMs: midnight + 7 * 3_600_000, stage: "asleep_core", timezone }],
    workouts: [{ hkUuid: randomUUID(), activityType: "running", startMs, endMs: startMs + 1800_000, durationSec: 1800, timezone }],
  };
}

function historicalBatch(midnight: number): AppleHealthSyncBatchV2 {
  const localDate = dateString(midnight), base = workoutBatch(midnight, true), computedAt = Date.now();
  const dailyMetrics: AppleHealthDailyMetricInputV2[] = [];
  for (let offset = 7; offset >= 0; offset--) {
    const common = { localDate: dateString(midnight - offset * dayMs), category: "heart", timezone, computedAt } as const;
    dailyMetrics.push({ ...common, metric: "resting_heart_rate_bpm", unit: "bpm", avg: 60 },
      { ...common, metric: "hrv_sdnn_ms", unit: "ms", avg: 50 });
  }
  dailyMetrics.push({ localDate, metric: "state_of_mind_valence", category: "lifestyle", avg: -0.42, unit: "score", timezone, computedAt });
  const workout = base.workouts![0]!;
  return {
    ...base, dailyMetrics, characteristics: { birthYear: 1990 },
    bodySamples: [{ hkUuid: randomUUID(), measuredAtMs: workout.startMs, metric: "body_mass_kg", value: 73.4, unit: "kg", timezone }],
    timeseriesSamples: [{ metric: "hr_5m", localDate, bucketStartMs: workout.startMs, resolutionSec: 300, valAvg: 125,
      sampleCount: 10, unit: "bpm", timezone, computedAt }],
    workoutHrSeries: [{ workoutHkUuid: workout.hkUuid, localDate, stepSec: 10, points: [[0, 120], [10, 150], [20, 150]] }],
    activitySummaries: [{ localDate, moveMode: "active_energy", activeEnergyKcal: 401, exerciseMin: 30, isPaused: false, computedAt }],
    metricCoverage: [{ metric: "state_of_mind_valence", category: "lifestyle", status: "ok", lastSampleDate: localDate }],
  };
}

function toolCall(name: string, args: Record<string, unknown>, id?: string) {
  return fauxAssistantMessage(fauxToolCall(name, args, id ? { id } : undefined), { stopReason: "toolUse" });
}
const discover = (name: string) => toolCall("tool_search", { query: name, limit: 1 });
function toolResults(messages: readonly Message[]) {
  return messages.filter(message => message.role === "toolResult");
}
const waitOptions = { timeout: 12_000, interval: 30 };

async function openScenario(dir: string) {
  const stateDir = join(dir, "hub"), clientToken = randomUUID();
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(join(stateDir, "devices.json"), JSON.stringify({
    version: 1, enabled: true, hubId: randomUUID(), revokedIds: [],
    devices: [{ id: phoneId, kind: "reverse-ws", name: "Test iPhone", rootDir: "", clientToken, envToken: randomUUID(),
      pairedAt: Date.now(), mobile: { invitationId: randomUUID(), installationHash: "a".repeat(64) },
      info: { platform: "ios", hostname: "test-phone", arch: "arm64", release: "26", cpu: "", memoryBytes: 0, ips: [] } }],
  }), { mode: 0o600 });
  // Exercise connector authentication at the HTTP server without launching its external transport process.
  let connectorToken = "";
  const connector = vi.spyOn(MobileConnector.prototype, "ensure").mockImplementation(async function(this: MobileConnector) {
    connectorToken = this.token;
    return { hubId: "test", spkiSHA256: "a".repeat(64), candidates: [], tailscale: { mode: "unavailable", state: "", loginAvailable: false } };
  });
  const provider = fauxProvider({ provider: "health-e2e", models: [{ id: "local", contextWindow: 65_536, maxTokens: 2048 }] });
  const models = createModels();
  models.setProvider(provider.provider);
  const hub = await openTestHub({ models, providerId: "health-e2e", config: {
    stateDir, identityDir: join(dir, "identity"), localEnvRoot: join(dir, "workspace"),
    host: "127.0.0.1", authToken: HUB_TEST_ADMIN_TOKEN, enableLocalEnv: false, memory: { enabled: false },
    model: { defaultProvider: "health-e2e", defaultModel: "local", thinkingLevel: "off", contextWindow: 65_536,
      compaction: { enabled: true, reserveTokens: 2048, keepRecentTokens: 2048, backgroundTokens: 4096 } },
  } });
  try {
    const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
    async function request(route: string, options: { phone?: boolean; body?: unknown; status?: number } = {}) {
      const { phone, body, status = 200 } = options;
      if (phone) expect(connectorToken).toBeTruthy();
      const response = await fetch(new URL("/api/assistant/health/" + route, server.url), {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer " + (phone ? clientToken : HUB_TEST_ADMIN_TOKEN),
          ...(phone && { "x-kulo-connector": connectorToken, "x-forwarded-proto": "https" }),
          ...(body !== undefined && { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const result = await response.json();
      expect(response.status, route + " " + JSON.stringify(result.error ?? "")).toBe(status);
      return result;
    }
    return { hub, provider, request, stateDir, close: async () => {
      try { await server.close(); } finally { try { await hub.close(); } finally { connector.mockRestore(); } }
    } };
  } catch (error) {
    await hub.close();
    connector.mockRestore();
    throw error;
  }
}
type Scenario = Awaited<ReturnType<typeof openScenario>>;

async function activateAndSync({ request }: Scenario, midnight: number) {
  const state = AppleHealthSourceSyncStateV2Schema.parse(await request("sync-state?v=2", { phone: true }));
  expect(state).toMatchObject({ sourceDeviceId: phoneId, sourceState: "never_configured", aiAccessSetBy: "unset", activationNonce: expect.any(String) });
  const activation = { protocolVersion: 2, activationNonce: state.activationNonce, consentRevision: state.consentRevision,
    clearEpoch: state.clearEpoch, idempotencyKey: randomUUID(), deviceName: "Test iPhone", deviceModel: "iPhone", enableAiByDefault: true };
  const active = AppleHealthActivateResponseSchema.parse(await request("source/activate", { phone: true, body: activation }));
  expect(active).toMatchObject({ ok: true, alreadyActive: false, sourceState: "receiving", aiAccessSetBy: "phone_activate" });
  expect(await request("source/activate", { phone: true, body: activation })).toEqual(active);
  expect(await request("config")).toMatchObject({ enabled: true, aiAccessEnabled: true });
  const data = historicalBatch(midnight);
  const receipt = AppleHealthSyncBatchResponseV2Schema.parse(await request("ingest", { phone: true, body: data }));
  expect(receipt.accepted).toMatchObject({ dailyMetrics: 17, workouts: 1, sleepSegments: 1, bodySamples: 1, workoutHrSeries: 1,
    timeseriesSamples: 1, activitySummaries: 1, characteristicsUpdated: true, metricCoverageUpdated: 1 });
  const profile = AppleHealthProfileSchema.parse(await request("profile?v=2", { phone: true }));
  expect(profile).toMatchObject({ subjectiveVersion: 0, objective: {
    estimatedMaxHrBpm: 150, rhrBaseline30d: 60, hrvBaseline30d: 50, latestWeightKg: 73.4, birthYear: 1990,
  } });
  const date = dateString(midnight);
  const baselines = AppleHealthBaselinesSchema.parse(await request("baselines?date=" + date + "&metrics=rhr"));
  expect(baselines.entries).toEqual([expect.objectContaining({ localDate: date, metric: "rhr", valueToday: 60, mean30d: 60, validDays30d: 7 })]);
  expect(await request("digest")).toMatchObject({ date, today: { lifestyle: { stateOfMind: -0.42 }, heart: { rhrBpm: 60, hrvMs: 50 },
    sleep: { coreMin: 420 }, activity: { rings: { activeEnergyKcal: 401 } } } });
  expect(await request("workout-detail?id=" + data.workouts![0]!.hkUuid)).toMatchObject({
    hrSeries: [{ offsetSec: 0, hrBpm: 120 }, { offsetSec: 10, hrBpm: 150 }, { offsetSec: 20, hrBpm: 150 }],
  });
  return activation;
}

async function verifyMemoryBoundaries({ hub, provider, stateDir }: Scenario, topicId: string, conv: Conversation) {
  const entries = (await conv.entries({ order: "ascending" }, 300, undefined, context)).items;
  expect(JSON.stringify(entries)).toContain(injury);
  const flush = buildContinuousFlushBatch(entries, 0, 0, 24_000, text => text);
  expect(JSON.stringify(flush.items)).toContain(publicMarker);
  expect(JSON.stringify(flush.items)).not.toContain(injury);
  expect((await hub.history.search(Number(conv.id), { query: publicMarker })).matches.length).toBeGreaterThan(0);
  expect((await hub.history.search(Number(conv.id), { query: injury })).matches).toEqual([]);
  const index = new DatabaseSync(join(stateDir, "conversation-history.sqlite"), { readOnly: true });
  try {
    expect(index.prepare("SELECT count(*) n FROM history_search WHERE history_search MATCH ?").get('"' + injury + '"')?.n).toBe(0);
    expect(index.prepare("SELECT count(*) n FROM history_entries WHERE instr(normalized, ?) > 0").get(injury.toLowerCase())?.n).toBe(0);
  } finally { index.close(); }

  // Keep enough ordinary material behind the cut so the real compactor must summarize the private turns.
  await conv.commit(async tx => {
    for (let i = 0; i < 20; i++) {
      await tx.appendEntry(UserEntry, conv.id, { model: [{ role: "user", content: publicMarker + " release notes".repeat(160), timestamp: Date.now() }] });
    }
  }, context);
  const prompts: string[] = [], flushPrompts: string[] = [];
  const publicAnchor = flush.items.find(item => item.text === publicMarker)!.entryId;
  function extractMemory(req: TranscriptContext) {
    flushPrompts.push(JSON.stringify(req.messages));
    return fauxAssistantMessage(JSON.stringify({ items: [{
      category: "fact", summary: publicMarker, anchorEntryId: publicAnchor, scope: "local", status: "active",
    }] }));
  }
  provider.setResponses([request => {
    prompts.push(JSON.stringify(request.messages));
    return fauxAssistantMessage("Release notes are ready.");
  }, extractMemory, extractMemory, extractMemory]);
  const compact = await hub.compactTopic(topicId);
  if (!compact.compacted) throw new Error("Expected a compactable conversation");
  await hub.harness.waitForTask(compact.taskId as TaskId, context);
  const head = (await conv.context(context)).head;
  expect(head?.kind).toBe("pi.compaction");
  expect(JSON.stringify(head)).not.toContain(injury);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(publicMarker);
  expect(prompts[0]).toContain(writeTool);
  expect(prompts[0]).not.toContain(injury);
  await vi.waitFor(async () => {
    const working = await hub.harness.snapshot(KuloWorkingMemoryDoc, context);
    expect(working?.cursors[String(conv.id)]?.lastFlushedEntryId ?? 0).toBeGreaterThanOrEqual(Number(head!.head) - 1);
    expect(working?.buckets["topic:" + topicId]).toContainEqual(expect.objectContaining({ summary: publicMarker }));
    expect(JSON.stringify(working)).not.toContain(injury);
  }, waitOptions);
  expect(flushPrompts.join("\n")).toContain(publicMarker);
  expect(flushPrompts.join("\n")).not.toContain(injury);
}

it("activates a paired phone, maintains a private profile, wakes the bound chat and erases stale model receipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kulo-phase1-e2e-"));
  const wake = vi.spyOn(AssistantProactiveWakeService.prototype, "executeWake");
  let fixture: Scenario | undefined;
  try {
    fixture = await openScenario(dir);
    const { hub, provider, request } = fixture;
    const midnight = Math.floor(Date.now() / dayMs) * dayMs - 3 * dayMs;
    const activation = await activateAndSync(fixture, midnight);
    const topic = await hub.createTopic("Training follow-up");
    const conv = (await hub.harness.conversation(topic.conversationId as ConversationId, context))!;
    const chat = async (message: string) => (await hub.sendUserMessage(message, { topicId: topic.id })).wait(context);
    const notifications: MainSessionNotificationEvent[] = [];
    hub.subscribe({ onNotification: notice => { if (notice.topicId === topic.id) notifications.push(notice); } });
    async function latestPreview() { return (await hub.listTopics()).find(item => item.id === topic.id)?.lastMessagePreview; }
    const injuryArgs = { action: "profile_update", expected_subjective_version: 0, injuries: { add: [{
      id: "right-shoulder", body_part: "shoulder", description: injury, contraindications: [], status: "active", noted_at: dateString(midnight),
    }] } };
    const writeId = "update-shoulder";
    let writeForModel: Message | undefined;
    provider.setResponses([discover(writeTool), toolCall(writeTool, injuryArgs, writeId), req => {
      writeForModel = toolResults(req.messages).find(m => m.toolCallId === writeId);
      return fauxAssistantMessage("Understood. " + injury);
    }]);
    await chat("My shoulder injury is " + injury + ". Please take this into account.");
    expect(AppleHealthProfileSchema.parse(await request("profile"))).toMatchObject({ subjectiveVersion: 1, updatedBy: "agent",
      subjective: { injuries: [expect.objectContaining({ id: "right-shoulder", description: injury })] } });
    const stored = toolResults((await conv.context(context)).entries.flatMap(e => e.model ?? [])).find(m => m.toolCallId === writeId);
    expect(stored).toMatchObject({ isError: false, content: [], details: { mode: "write", conversationId: Number(conv.id),
      clearEpoch: 0, writeReceipt: { ok: true, action: "profile_update", subjectiveVersion: 1 } } });
    expect(JSON.stringify(stored)).not.toContain(injury);
    const durableWrite = hub.appleHealth.store.withReadDb(db => db?.prepare(
      "SELECT action, result_json FROM health_write_receipts WHERE idempotency_key = ?",
    ).get("toolcall:" + Number(conv.id) + ":" + writeId));
    expect(durableWrite?.action).toBe("profile_update");
    expect(JSON.parse(String(durableWrite?.result_json))).toMatchObject({ subjectiveVersion: 1, updatedBy: "agent" });
    expect(durableWrite?.result_json).not.toContain(injury);
    expect(JSON.stringify(writeForModel?.content)).toContain("subjectiveVersion");
    expect(JSON.stringify(writeForModel?.content)).not.toContain(injury);
    await vi.waitFor(async () => expect(await latestPreview()).toBe(privacyNotice), waitOptions);
    await vi.waitFor(async () => {
      const state = await hub.harness.snapshot(KuloStateDoc, context);
      expect(state?.topics?.[topic.id]?.lastMessagePreview).toBe(privacyNotice);
    }, waitOptions);
    const step = (await hub.getTopicView(topic.id)).messages.flatMap(m => m.toolCalls ?? []).find(call => call.id === writeId);
    expect(step?.actionMeta).toEqual({ category: "write", labelKey: writeTool, status: "ok" });
    expect(step?.argsSummary).not.toMatch(/injuries|SHOULDER_98123/);
    await vi.waitFor(() => expect(notifications).toContainEqual(expect.objectContaining({ privateContext: true, summary: privacyNotice })), waitOptions);
    provider.setResponses([fauxAssistantMessage(publicMarker)]);
    await chat("Which release checklist is ready?");
    await vi.waitFor(async () => expect(await latestPreview()).toBe(publicMarker), waitOptions);

    provider.setResponses([discover("kulo_assistant_watch"), discover("kulo_main_checkin"),
      toolCall("kulo_assistant_watch", { action: "create", label: "Workout follow-up", apps: ["apple-health"], keywords: ["workout_synced"] }),
      toolCall("kulo_main_checkin", { action: "create", domain: "health", title: "Training review", instruction: "Review current activity.",
        schedule_kind: "interval", every_seconds: 86_400 }), fauxAssistantMessage("Scheduled.")]);
    await chat("Alert this chat after each synced workout and check in about my training every day.");
    const rule = (await hub.assistantWatchRules.list()).rules.find(r => r.targetTopicId === topic.id);
    expect(rule).toMatchObject({ apps: ["apple-health"], mode: "continuous" });
    expect(await request("checkins", { phone: true })).toMatchObject({ checkins: [{
      title: "Training review", topicId: topic.id, boundConversationId: Number(conv.id), domain: "health", enabled: true,
    }] });

    const live = workoutBatch(midnight + dayMs, false);
    let wakeResults: ReturnType<typeof toolResults> = [];
    const deniedId = "autonomous-mutation", allowedId = "autonomous-read";
    const writeAttempt = { action: "profile_update", expected_subjective_version: 1, training_split: "unsolicited" };
    provider.setResponses([discover(writeTool), toolCall(writeTool, writeAttempt, deniedId), toolCall(readTool, { action: "profile_get" }, allowedId),
      req => { wakeResults = toolResults(req.messages); return fauxAssistantMessage("A workout was synced. " + injury); }]);
    const noticesBeforeWake = notifications.length;
    expect(await request("ingest", { phone: true, body: live })).toMatchObject({ accepted: { workouts: 1, sleepSegments: 1 } });
    await hub.appleHealth.drainPostCommit();
    expect(wake.mock.calls.map(([input]) => input)).toEqual([expect.objectContaining({
      skipAssistantCard: true, privateContext: true, matchedRules: [expect.objectContaining({ id: rule!.id, targetTopicId: topic.id })],
      digest: expect.objectContaining({ category: "workout_synced" }),
    })]);
    await vi.waitFor(() => expect(wakeResults.find(m => m.toolCallId === deniedId)).toMatchObject({ isError: true }), waitOptions);
    expect(JSON.stringify(wakeResults.find(m => m.toolCallId === deniedId)?.content)).toMatch(/initiated solely by the user|健康自主跟进回合/);
    const allowed = wakeResults.find(m => m.toolCallId === allowedId);
    expect(allowed?.isError).toBe(false);
    expect(JSON.stringify(allowed?.content)).toContain(injury);
    await vi.waitFor(() => expect(notifications.slice(noticesBeforeWake)).toContainEqual(expect.objectContaining({
      topicId: topic.id, privateContext: true, summary: privacyNotice,
    })), waitOptions);
    const wakeEntry = (await conv.context(context)).entries.find(e => CoordinatorEventEntry.is(e) && e.data.eventKind === "assistant_proactive_wake");
    expect(wakeEntry?.data).toMatchObject({ triggerSourceApp: "apple-health", privateContext: true });
    expect((await hub.harness.snapshot(AssistantDoc, context))?.items).toEqual([]);
    expect(await latestPreview()).toBe(privacyNotice);
    expect(AppleHealthProfileSchema.parse(await request("profile")).subjectiveVersion).toBe(1);
    const deniedStep = (await hub.getTopicView(topic.id)).messages.flatMap(m => m.toolCalls ?? []).find(call => call.id === deniedId);
    expect(deniedStep?.actionMeta).toEqual({ category: "write", labelKey: writeTool, status: "error" });
    expect(deniedStep?.argsSummary).not.toContain("training_split");
    const deliveries = () => hub.appleHealth.store.withReadDb(db =>
      Number(db?.prepare("SELECT count(*) n FROM health_event_log WHERE rule_id = ?").get(rule!.id)?.n));
    await vi.waitFor(() => expect(deliveries()).toBe(1), waitOptions);
    const silent = workoutBatch(midnight + 2 * dayMs, true);
    expect(await request("ingest", { phone: true, body: silent })).toMatchObject({ accepted: { workouts: 1, sleepSegments: 1 } });
    await hub.appleHealth.drainPostCommit();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(deliveries()).toBe(1);

    const beforeClear = AppleHealthSourceSyncStateV2Schema.parse(await request("sync-state?v=2", { phone: true }));
    expect(beforeClear.activationNonce).toBeTruthy();
    let priorRead = "", priorWrite = "", restoredRead = "", restoredWrite = "", clearEpoch: number | undefined;
    const receiptContent = (req: TranscriptContext, id: string) => JSON.stringify(toolResults(req.messages).find(m => m.toolCallId === id)?.content);
    provider.setResponses([discover(readTool), discover(writeTool),
      toolCall(writeTool, { action: "profile_update", expected_subjective_version: 1, training_split: "alternating days" }, writeReceiptId),
      toolCall(readTool, { action: "profile_get" }, readReceiptId),
      async req => {
        priorRead = receiptContent(req, readReceiptId);
        priorWrite = receiptContent(req, writeReceiptId);
        // Interleave owner erasure between model continuations of the very same user turn.
        const clear = AppleHealthClearResponseSchema.parse(await request("clear", { body: { confirm: true, expectedClearEpoch: 0 } }));
        clearEpoch = clear.clearEpoch;
        return toolCall(readTool, { action: "status" });
      },
      req => {
        restoredRead = receiptContent(req, readReceiptId);
        restoredWrite = receiptContent(req, writeReceiptId);
        return fauxAssistantMessage("Done.");
      },
    ]);
    await chat("I now train on alternating days. Update my split, read my profile and check the connection status.");
    expect(priorRead).toContain(injury);
    expect(priorWrite).toContain("subjectiveVersion");
    expect(clearEpoch).toBe(1);
    expect(restoredRead).toContain("health_data_cleared");
    expect(restoredRead).not.toContain(injury);
    expect(restoredWrite).toContain("health_data_cleared");
    expect(restoredWrite).not.toContain("subjectiveVersion");
    expect(AppleHealthProfileSchema.parse(await request("profile"))).toMatchObject({
      subjective: { injuries: [], goals: [], customNotes: [] }, subjectiveVersion: 0, objectiveVersion: 0, objective: { recomputedAt: 0 },
    });
    expect(AppleHealthBaselinesSchema.parse(await request("baselines")).entries).toEqual([]);
    expect(await request("status")).toMatchObject({ clearEpoch: 1, totalDays: 0, totalWorkouts: 0, totalSleepNights: 0, sources: [] });
    expect(await request("source/activate", { phone: true, status: 409, body: { ...activation, idempotencyKey: randomUUID(),
      activationNonce: beforeClear.activationNonce, consentRevision: beforeClear.consentRevision, clearEpoch } })).toMatchObject({ error: "nonce_invalid" });
    expect(deliveries()).toBe(0);
    await verifyMemoryBoundaries(fixture, topic.id, conv);
    expect(JSON.stringify(notifications)).not.toContain(injury);
  } finally {
    try { await fixture?.close(); } finally {
      wake.mockRestore();
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 60_000);
