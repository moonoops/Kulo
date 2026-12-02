import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { UserEntry, type ConversationId, type TaskId, type ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  APPLE_HEALTH_ALL_CATEGORIES, AppleHealthProfileSchema, HealthTrainingLogsResponseSchema,
  HealthTrainingSessionSchema, XunjiSyncStatusSchema, type AppleHealthSyncBatchV2,
} from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { AssistantProactiveWakeService } from "../packages/hub/src/assistant-proactive-wake.js";
import { XUNJI_DEFAULT_BASE_URL, XUNJI_VAULT_REF, type XunjiTransport } from "../packages/hub/src/connectors/xunji-connector.js";
import { createHubAppleHealthService, createHubXunjiConnector } from "../packages/hub/src/health-wiring.js";
import { buildContinuousFlushBatch } from "../packages/hub/src/memory-flush-extract.js";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";
import { startKuloHubServer } from "../packages/hub/src/server.js";
import { createHealthWriteToolsExtension } from "../packages/hub/src/tools-health-write.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { openTestHub } from "./helpers/secure-hub.js";

const phoneId = "training-test-iphone";
const key = "xjllm_" + "synthetic-phase-two-key";
const upstreamCanary = "PrivateXunjiFixture38472";
const writeCanary = "PrivateTrainingFixture97283";
const publicAnchor = "OrdinaryReleaseChecklist246";
const readTool = "kulo_apple_health", writeTool = "kulo_health_write";
const dayMs = 86_400_000;
const midnight = Math.floor(Date.now() / dayMs) * dayMs - dayMs;
const day = (offset = 0) => new Date(midnight + offset * dayMs).toISOString().slice(0, 10);
const wait = { timeout: 10_000, interval: 25 };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function upstream(date: string) {
  return { id: date, date, category: "力量训练", start_time: "11:01", end_time: "11:59", notes: upstreamCanary,
    movements: [{ name: "杠铃卧推", muscle_group: "胸部", equipment: "杠铃", sets: [
      { weight_kg: 60, reps: 5, set_type: "working" }, { weight_kg: 160, reps: 6, set_type: "dropset" },
    ] }], new_training_field: "not retained" };
}
const response = (trains: unknown[] = []) => ({ status: 200, body: JSON.stringify({ data: { trains } }) });
function watch(date: string, backfill = false, hkUuid = randomUUID()): AppleHealthSyncBatchV2 {
  const startMs = Date.parse(date + "T11:00:00Z");
  return {
    protocolVersion: 2, batchId: randomUUID(), contentHash: randomUUID(), sourceKind: "ios", deviceName: "Test iPhone",
    deviceModel: "iPhone", timezone: "UTC", collectorVersion: 2, enabledCategories: [...APPLE_HEALTH_ALL_CATEGORIES],
    clearEpoch: 0, syncedAt: Date.now(), isBackfill: backfill,
    workouts: [{ hkUuid, activityType: "traditional_strength_training", startMs, endMs: startMs + 3_600_000,
      durationSec: 3600, timezone: "UTC", sourceName: "Apple Watch" }],
    workoutHrSeries: [{ workoutHkUuid: hkUuid, localDate: date, stepSec: 10, points: [[0, 102], [10, 136]] }],
  };
}
type RequestOptions = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; phone?: boolean; body?: unknown; status?: number;
  headers?: Record<string, string>; omitConnector?: boolean;
};
async function openScenario(backfillDays = 1) {
  const dir = mkdtempSync(join(tmpdir(), "kulo-phase2-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "hub"), clientToken = randomUUID();
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(join(stateDir, "devices.json"), JSON.stringify({
    version: 1, enabled: true, hubId: randomUUID(), revokedIds: [], devices: [{
      id: phoneId, kind: "reverse-ws", name: "Test iPhone", rootDir: "", clientToken, envToken: randomUUID(),
      pairedAt: Date.now(), mobile: { invitationId: randomUUID(), installationHash: "a".repeat(64) },
      info: { platform: "ios", hostname: "phone", arch: "arm64", release: "26", cpu: "", memoryBytes: 0, ips: [] },
    }],
  }), { mode: 0o600 });
  let connectorToken = "";
  vi.spyOn(MobileConnector.prototype, "ensure").mockImplementation(async function(this: MobileConnector) {
    connectorToken = this.token;
    return { hubId: "test", spkiSHA256: "a".repeat(64), candidates: [], tailscale: { mode: "unavailable", state: "", loginAvailable: false } };
  });
  const provider = fauxProvider({ provider: "training-fixture", models: [{ id: "local", contextWindow: 65_536, maxTokens: 2048 }] });
  const models = createModels();
  models.setProvider(provider.provider);
  const hub = await openTestHub({ models, providerId: "training-fixture", config: {
    stateDir, identityDir: join(dir, "identity"), localEnvRoot: join(dir, "workspace"), host: "127.0.0.1",
    authToken: HUB_TEST_ADMIN_TOKEN, enableLocalEnv: false, memory: { enabled: false },
    model: { defaultProvider: "training-fixture", defaultModel: "local", thinkingLevel: "off", contextWindow: 65_536,
      compaction: { enabled: true, reserveTokens: 2048, keepRecentTokens: 2048, backgroundTokens: 4096 } },
  } });
  cleanups.push(() => hub.close());
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
  cleanups.push(() => server.close());
  async function request(path: string, { phone, body, method, status = 200, headers, omitConnector }: RequestOptions = {}) {
    const res = await fetch(new URL("/api/assistant/health/" + path, server.url), {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { authorization: "Bearer " + (phone ? clientToken : HUB_TEST_ADMIN_TOKEN),
        ...(phone && !omitConnector && { "x-kulo-connector": connectorToken, "x-forwarded-proto": "https" }),
        ...(body !== undefined && { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    expect(text.includes("xjllm_"), path + " leaked a credential").toBe(false);
    const data = JSON.parse(text);
    expect(res.status, path + " " + (data.error ?? "")).toBe(status);
    return data;
  }

  expect(hub.appleHealth.getXunjiConnector()).toBeDefined();
  const network = { now: midnight + 12 * 3_600_000, dates: [] as string[], send: (async () => response()) as XunjiTransport };
  const vault = hub.connectionManager.localVault!;
  const connector = createHubXunjiConnector(hub.appleHealth, {
    vault, canWrite: () => true, rememberSecrets: values => hub.connectionManager.rememberSecrets(values),
    redact: text => hub.connectionManager.redact(text), now: () => network.now,
    dnsLookup: async () => ({ address: "93.184.216.34", family: 4 }), backfillDays, minRequestIntervalMs: 0, maxRetries: 0,
    transport: async req => {
      const payload = JSON.parse(req.body);
      expect(payload.schema_version).toBe("train_open_api_v2");
      expect(req.headers.Authorization === "Bearer " + key).toBe(true);
      network.dates.push(payload.date);
      return network.send(req);
    },
  });
  hub.appleHealth.attachXunjiConnector(connector);
  const sync = await request("sync-state?v=2", { phone: true });
  expect(await request("source/activate", { phone: true, body: {
    protocolVersion: 2, activationNonce: sync.activationNonce, consentRevision: sync.consentRevision, clearEpoch: sync.clearEpoch,
    idempotencyKey: randomUUID(), deviceName: "Test iPhone", deviceModel: "iPhone", enableAiByDefault: true,
  } })).toMatchObject({ sourceState: "receiving" });
  const configure = () => request("training-sources/xunji", { method: "PUT", body: { apiKey: key } });
  return { hub, provider, network, connector, request, configure, stateDir };
}
type Scenario = Awaited<ReturnType<typeof openScenario>>;

function call(name: string, args: Record<string, unknown>, id?: string) {
  return fauxAssistantMessage(fauxToolCall(name, args, id ? { id } : undefined), { stopReason: "toolUse" });
}
const discover = (name: string) => call("tool_search", { query: name, limit: 1 });
function result(messages: readonly Message[], id: string) {
  const found = messages.filter(m => m.role === "toolResult").findLast(m => m.toolCallId === id);
  if (!found) throw new Error("Missing tool result " + id);
  return found;
}
function modelData(messages: readonly Message[], id: string) {
  const message = result(messages, id);
  if (message.isError || message.content[0]?.type !== "text") throw new Error("Invalid tool result " + id);
  return JSON.parse(message.content[0].text);
}
async function bindWatch({ hub }: Scenario) {
  const topic = await hub.createTopic("Review my workouts");
  const rule = await hub.assistantWatchRules.create({ label: "Training review", mode: "continuous",
    apps: ["apple-health"], keywords: ["workout_synced"], targetTopicId: topic.id });
  return { topic, deliveries: () => hub.appleHealth.store.withReadDb(db => db!.prepare(
    "SELECT event_key, topic_id, notified_revision FROM health_event_log WHERE rule_id=? ORDER BY triggered_at",
  ).all(rule.id)) };
}

it("aligns a new Watch workout with one Xunji day before a single bound-topic wake reads both sources", async () => {
  const s = await openScenario(), { request, hub, network, provider } = s;
  await s.configure();
  for (const offset of [-9, -22]) await request("training/sessions", { body: { source: "manual", localDate: day(offset),
    timezone: "UTC", exercises: [{ rawName: "杠铃深蹲", sets: [{ weightKg: 50, reps: 4 }] }] } });
  await hub.appleHealth.drainPostCommit();
  // An older correction must refresh the later training-only day before the first Watch record exists.
  expect((await request("baselines?date=" + day(-9) + "&metrics=strength_acwr")).entries)
    .toContainEqual(expect.objectContaining({ metric: "strength_acwr", localDate: day(-9), valueToday: 2 }));
  const { topic, deliveries } = await bindWatch(s);
  const wake = vi.spyOn(AssistantProactiveWakeService.prototype, "executeWake");
  const date = day(-1), batch = watch(date), id = batch.workouts![0]!.hkUuid;
  const arrived = deferred<void>(), release = deferred<void>();
  network.send = async req => {
    expect(JSON.parse(req.body).date).toBe(date);
    arrived.resolve();
    await release.promise;
    return response([upstream(date)]);
  };
  let wakeMessages: readonly Message[] | undefined;
  const denied = [
    { action: "log_training", local_date: date }, { action: "update_training", session_id: "ignored", notes: "ignored" },
    { action: "fuse_workout", session_id: "ignored", workout_hk_uuid: id, fusion_action: "unlink" },
    { action: "sync_training", local_date: date, force: true },
  ];
  provider.setResponses([discover(readTool), discover(writeTool),
    ...denied.map(args => call(writeTool, args, "denied-" + args.action)),
    call(readTool, { action: "workout_detail", workout_id: id }, "detail"),
    call(readTool, { action: "training_logs", from_date: date, date, source: "xunji", muscle_group: "chest", include_sets: true }, "logs"),
    req => { wakeMessages = req.messages; return fauxAssistantMessage("Training review ready."); }]);
  const started = performance.now();
  const ingest = request("ingest", { phone: true, body: batch });
  try {
    await arrived.promise;
    expect(wake).not.toHaveBeenCalled();
    expect(deliveries()).toEqual([]);
  } finally { release.resolve(); }
  expect(await ingest).toMatchObject({ accepted: { workouts: 1, workoutHrSeries: 1 } });
  await hub.appleHealth.drainPostCommit();
  await vi.waitFor(() => expect(wakeMessages).toBeDefined(), wait);
  expect(performance.now() - started).toBeLessThan(90_000);
  expect(network.dates).toEqual([day(), date]);
  expect(wake.mock.calls.map(([input]) => input)).toEqual([expect.objectContaining({
    matchedRules: [expect.objectContaining({ targetTopicId: topic.id })], privateContext: true,
    digest: expect.objectContaining({ category: "workout_synced" }),
  })]);
  expect(deliveries()).toEqual([{ event_key: expect.any(String), topic_id: topic.id, notified_revision: 1 }]);
  expect(deliveries()[0]!.event_key.toString().split(":")[3]).toBe(encodeURIComponent(id));
  for (const args of denied) {
    const blocked = result(wakeMessages!, "denied-" + args.action);
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toMatch(/initiated solely by the user|健康自主跟进回合/);
  }
  const detail = modelData(wakeMessages!, "detail"), logs = modelData(wakeMessages!, "logs");
  expect(detail.hrSeries).toEqual([{ offsetSec: 0, hrBpm: 102 }, { offsetSec: 10, hrBpm: 136 }]);
  expect(detail.trainingSessions).toHaveLength(1);
  const session = HealthTrainingSessionSchema.parse(detail.trainingSessions[0]);
  expect(session).toMatchObject({ source: "xunji", fusedWorkoutHkUuid: id, canonicalSessionId: id,
    fusionMethod: "exact_overlap", totalHardSets: 2, category: "strength", workoutLinks: [{ workoutHkUuid: id, role: "primary" }],
    exercises: [{ rawName: "杠铃卧推", canonicalName: "barbell_bench_press", muscleGroup: "chest", equipment: "barbell",
      sets: [{ setType: "working", weightKg: 60, e1rmKg: 70 }, { setType: "dropset", weightKg: 160, e1rmKg: null }] }] });
  expect(session.fusionConfidence).toBeCloseTo(58 / 60);
  expect(logs.training.sessions).toEqual([session]);
  for (const payload of [detail, logs]) expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(24_000);
  expect(AppleHealthProfileSchema.parse(await request("profile")).objective).toMatchObject({
    weeklyHardSetsByMuscle4w: { chest: 0.5 }, keyLiftE1rmKg: { barbell_bench_press: { value: 70, date } },
  });
  expect((await request("baselines?date=" + date + "&metrics=strength_acwr")).entries)
    .toContainEqual(expect.objectContaining({ metric: "strength_acwr", localDate: date, valueToday: 2 }));
  const conv = (await hub.harness.conversation(topic.conversationId as ConversationId, context))!;
  const stored = (await conv.context(context)).entries;
  expect(JSON.stringify(stored)).not.toContain(upstreamCanary);
  expect(result(stored.flatMap(e => e.model ?? []), "detail").content).toEqual([]);
}, 45_000);

it.each(["sync", "POST"] as const)("silently enriches a previously delivered Watch workout through %s, hours later", async via => {
  const s = await openScenario(), { hub, network, request, provider } = s;
  await s.configure();
  const { deliveries } = await bindWatch(s);
  const wake = vi.spyOn(AssistantProactiveWakeService.prototype, "executeWake");
  provider.setResponses([fauxAssistantMessage("Workout received.")]);
  const date = day(-1), batch = watch(date), id = batch.workouts![0]!.hkUuid;
  await request("ingest", { phone: true, body: batch });
  await hub.appleHealth.drainPostCommit();
  expect(wake).toHaveBeenCalledTimes(1);
  const before = deliveries();
  expect(before).toHaveLength(1);
  expect(before[0]!.event_key.toString().split(":")[3]).toBe(encodeURIComponent(id));
  expect((await request("workout-detail?id=" + id)).trainingSessions).toEqual([]);
  network.now += 4 * 3_600_000;
  if (via === "sync") {
    network.send = async () => response([upstream(date)]);
    expect(await request("training-sources/xunji/sync", { body: { localDate: date } })).toMatchObject({ ok: true, sessionCount: 1 });
  } else {
    const workout = batch.workouts![0]!;
    await request("training/sessions?v=2", { phone: true, body: { source: "manual", localDate: date, timezone: "UTC",
      startMs: workout.startMs, endMs: workout.endMs, exercises: [{ rawName: "杠铃卧推", sets: [{ weightKg: 60, reps: 5 }] }] } });
  }
  await hub.appleHealth.drainPostCommit();
  expect((await request("workout-detail?id=" + id)).trainingSessions).toMatchObject([{
    canonicalSessionId: id, fusedWorkoutHkUuid: id, fusionMethod: "exact_overlap",
    exercises: [{ sets: expect.arrayContaining([expect.objectContaining({ weightKg: 60 })]) }],
  }]);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(deliveries()).toEqual(before);
});

it("persists neutral write receipts, restores them without side effects and keeps private training out of history, compaction and flush", async () => {
  const s = await openScenario(), { hub, request, provider, network } = s;
  await s.configure();
  const date = day(-1), workout = watch(date, true);
  const hkUuid = workout.workouts![0]!.hkUuid;
  await request("ingest", { phone: true, body: workout });
  const topic = await hub.createTopic("My training log");
  const conv = (await hub.harness.conversation(topic.conversationId as ConversationId, context))!;
  const chat = async (message: string) => (await hub.sendUserMessage(message, { topicId: topic.id })).wait(context);
  const receiptRow = (key: string) => hub.appleHealth.store.withReadDb(db =>
    db!.prepare("SELECT action,result_json FROM health_write_receipts WHERE idempotency_key=?").get(key));
  async function invoke(args: Record<string, unknown>, id: string) {
    let messages: readonly Message[] = [];
    provider.setResponses([discover(writeTool), call(writeTool, args, id), req => {
      messages = req.messages;
      return fauxAssistantMessage("Done.");
    }]);
    await chat("Please run the requested training update.");
    const actual = result(messages, id);
    expect(actual.isError, id + " " + JSON.stringify(actual.content)).toBe(false);
    const receipt = modelData(messages, id);
    const entries = (await conv.context(context)).entries;
    const saved = result(entries.flatMap(e => e.model ?? []), id);
    expect(saved).toMatchObject({ isError: false, content: [], details: { mode: "write", conversationId: Number(conv.id),
      clearEpoch: 0, writeReceipt: receipt } });
    expect(JSON.stringify(saved)).not.toContain(writeCanary);
    expect(JSON.stringify(saved)).not.toContain(upstreamCanary);
    const keys = ["ok", "action", "replayed", "updatedAt", ...(args.action === "sync_training" ? ["synced", "skipped", "sessionCount"] :
      ["sessionId", "canonicalSessionId", "contentRevision", "linkedWorkoutCount", args.action === "fuse_workout" ? "fusionAction" : "fused"])];
    expect(Object.keys(receipt).sort()).toEqual(keys.sort());
    return receipt;
  }

  const create = vi.spyOn(hub.appleHealth, "createTrainingSession");
  const update = vi.spyOn(hub.appleHealth, "updateTrainingSession");
  const fuse = vi.spyOn(hub.appleHealth, "fuseWorkout");
  const args = { action: "log_training", local_date: date, auto_fuse: false, title: writeCanary,
    exercises: [{ raw_name: "杠铃卧推", notes: writeCanary, sets: [{ set_type: "working", weight_kg: 55, reps: 4 }] }],
    idempotency_key: "phase-two-create" };
  const initial = await invoke(args, "log-first");
  expect(initial).toMatchObject({ action: "log_training", replayed: false, fused: false });
  const sessionId = String(initial.sessionId);
  expect(await invoke(args, "log-retry")).toEqual({ ...initial, replayed: true });
  expect(create).toHaveBeenCalledTimes(2);
  expect(hub.appleHealth.queryTrainingLogs({ fromDate: date, toDate: date }).totalSessions).toBe(1);
  expect(hub.appleHealth.getTrainingSession(sessionId)).toMatchObject({ title: writeCanary, timezone: "UTC", source: "manual" });
  const edit = { action: "update_training", session_id: sessionId, notes: writeCanary, idempotency_key: "phase-two-update" };
  const edited = await invoke(edit, "edit-first");
  expect(edited.contentRevision).toBe(initial.contentRevision + 1);
  expect(await invoke(edit, "edit-retry")).toEqual({ ...edited, replayed: true });
  expect(update).toHaveBeenCalledTimes(2);
  const link = { action: "fuse_workout", session_id: sessionId, workout_hk_uuid: hkUuid,
    fusion_action: "link", role: "primary", idempotency_key: "phase-two-link" };
  const linked = await invoke(link, "link-first");
  expect(linked).toMatchObject({ action: "fuse_workout", replayed: false, linkedWorkoutCount: 1, fusionAction: "link" });
  expect(await invoke(link, "link-retry")).toEqual({ ...linked, replayed: true });
  expect(fuse).toHaveBeenCalledTimes(2);

  const syncKey = "phase-two-remote-sync";
  const sync = { action: "sync_training", force: true, local_date: date, idempotency_key: syncKey };
  const remoteStarted = deferred<void>(), releaseRemote = deferred<void>();
  network.send = async () => {
    remoteStarted.resolve();
    await releaseRemote.promise;
    return response([upstream(date)]);
  };
  const first = invoke(sync, "sync-first");
  try {
    await remoteStarted.promise;
    const pending = receiptRow(syncKey);
    expect(pending?.action).toBe("sync_training");
    expect(JSON.stringify(pending)).not.toContain(writeCanary);
    // A fresh execution sees only SQLite and the user conversation while the first task is awaiting its remote reply.
    const resuming = createHealthWriteToolsExtension(() => hub.appleHealth).tools![0]!;
    const api = { conversationId: conv.id, callId: "crash-replay", entries: conv.entries.bind(conv),
      snapshot: hub.harness.snapshot.bind(hub.harness) } as unknown as ToolExecutionApi;
    const resumed = await resuming.execute(sync, api, context);
    expect(resumed.details).toMatchObject({ writeReceipt: { action: "sync_training", replayed: true,
      skipped: true, synced: false, sessionCount: 0, reason: "sync_unconfirmed" } });
    expect(network.dates).toEqual([day(), date]);
  } finally { releaseRemote.resolve(); }
  const synced = await first;
  expect(synced).toMatchObject({ synced: true, skipped: false, sessionCount: 1, replayed: false });
  expect(await invoke(sync, "sync-retry")).toEqual({ ...synced, replayed: true });
  expect(network.dates).toEqual([day(), date]);
  const receipts = [args.idempotency_key, edit.idempotency_key, link.idempotency_key, syncKey].map(receiptRow);
  expect(receipts.every(Boolean)).toBe(true);
  for (const marker of [writeCanary, upstreamCanary, "杠铃卧推", "xjllm_"]) expect(JSON.stringify(receipts)).not.toContain(marker);

  const implicit = await invoke({ action: "log_training", exercises: [{ raw_name: "Plank" }] }, "log-default-date");
  const savedDate = new Date(implicit.updatedAt).toISOString().slice(0, 10);
  expect(hub.appleHealth.getTrainingSession(implicit.sessionId)).toMatchObject({ source: "manual", timezone: "UTC", localDate: savedDate });
  expect(receiptRow("toolcall:" + Number(conv.id) + ":log-default-date")?.action).toBe("training_log_create");

  // The remote-only marker never appeared in the user's or model's tool arguments.
  let readMessages: readonly Message[] = [];
  provider.setResponses([discover(readTool), call(readTool, { action: "training_logs", from_date: date, to_date: date }, "private-read"),
    req => { readMessages = req.messages; return fauxAssistantMessage("Training found."); }]);
  await chat("Read today's training entries.");
  expect(JSON.stringify(modelData(readMessages, "private-read"))).toContain(upstreamCanary);
  provider.setResponses([fauxAssistantMessage(publicAnchor)]);
  await chat("What is on the release checklist?");
  const entries = (await conv.entries({ order: "ascending" }, 400, undefined, context)).items;
  expect(hub.appleHealth.store.withReadDb(db => db!.prepare("SELECT count(*) n FROM health_training_tool_inputs").get()!.n)).toBe(0);
  expect(JSON.stringify(entries)).not.toContain(upstreamCanary);
  const leakedWrites = entries.filter(entry => JSON.stringify(entry).includes(writeCanary));
  expect(leakedWrites.map(entry => entry.kind), "Raw durable entries carrying training write arguments").toEqual([]);
  const view = await hub.getTopicView(topic.id);
  const renderedSteps = view.messages.flatMap(message => message.toolCalls ?? []);
  expect(renderedSteps.some(step => step.id === "edit-first")).toBe(true);
  const flush = buildContinuousFlushBatch(entries, 0, 0, 24_000, text => text);
  expect(JSON.stringify(flush.items)).toContain(publicAnchor);
  for (const marker of [upstreamCanary, writeCanary]) {
    expect(JSON.stringify(renderedSteps)).not.toContain(marker);
    expect((await hub.history.search(Number(conv.id), { query: marker })).matches).toEqual([]);
    expect(JSON.stringify(flush.items)).not.toContain(marker);
  }
  expect((await hub.history.search(Number(conv.id), { query: publicAnchor })).matches.length).toBeGreaterThan(0);

  const anchor = flush.items.find(item => item.text === publicAnchor)!;
  await conv.commit(async tx => {
    for (let i = 0; i < 20; i++) await tx.appendEntry(UserEntry, conv.id, {
      model: [{ role: "user", content: publicAnchor + " release notes".repeat(160), timestamp: Date.now() }],
    });
  }, context);
  const prompts: string[] = [], memoryPrompts: string[] = [];
  const extract = (req: { messages: readonly Message[] }) => {
    memoryPrompts.push(JSON.stringify(req.messages));
    return fauxAssistantMessage(JSON.stringify({ items: [{
      category: "fact", summary: publicAnchor, anchorEntryId: anchor.entryId, scope: "local", status: "active",
    }] }));
  };
  provider.setResponses([req => { prompts.push(JSON.stringify(req.messages)); return fauxAssistantMessage(publicAnchor); }, extract, extract, extract]);
  const compact = await hub.compactTopic(topic.id);
  if (!compact.compacted) throw new Error("Expected training conversation to compact");
  await hub.harness.waitForTask(compact.taskId as TaskId, context);
  const head = (await conv.context(context)).head;
  expect(head?.kind).toBe("pi.compaction");
  await vi.waitFor(async () => {
    const working = await hub.harness.snapshot(KuloWorkingMemoryDoc, context);
    expect(working?.buckets["topic:" + topic.id]).toContainEqual(expect.objectContaining({ summary: publicAnchor }));
    for (const marker of [writeCanary, upstreamCanary]) expect(JSON.stringify(working)).not.toContain(marker);
  }, wait);
  for (const text of [prompts.join(" "), memoryPrompts.join(" ")]) {
    expect(text).toContain(publicAnchor);
    for (const marker of [writeCanary, upstreamCanary]) expect(text).not.toContain(marker);
  }
  expect(JSON.stringify(head)).not.toMatch(new RegExp(writeCanary + "|" + upstreamCanary));
}, 60_000);

it.each(["owner", "paired iOS"] as const)("serves every Phase 2 route for %s and keeps credentials at the Vault boundary", async actor => {
  const { hub, network, request } = await openScenario();
  const date = day(), batch = watch(date, true), hkUuid = batch.workouts![0]!.hkUuid;
  await request("ingest", { phone: true, body: batch });
  const phone = actor === "paired iOS", opts = { phone };
  const source = "training-sources/xunji", sessions = "training/sessions";
  const route = (path: string) => phone ? path + (path.includes("?") ? "&" : "?") + "v=2" : path;
  const req = (path: string, options?: RequestOptions) => request(route(path), { ...opts, ...options });
  const initial = XunjiSyncStatusSchema.parse(await req(source));
  expect(initial).toMatchObject({ configured: false, enabled: false, authStatus: "unconfigured" });
  const config = XunjiSyncStatusSchema.parse(await req(source, { method: "PUT", body: { protocolVersion: 2, apiKey: key } }));
  expect(config).toMatchObject({ configured: true, enabled: true, authStatus: "ok", boundOrigin: XUNJI_DEFAULT_BASE_URL });
  expect(config.maskedKeyHint).toBeTruthy();
  expect(hub.connectionManager.redact(key).includes(key)).toBe(false);
  const secret = await hub.connectionManager.localVault!.get(XUNJI_VAULT_REF);
  expect(secret?.apiKey === key && secret?.boundOrigin === XUNJI_DEFAULT_BASE_URL).toBe(true);

  const create = { protocolVersion: 2, source: "manual", localDate: date, timezone: "UTC", title: "Leg day", autoFuse: false,
    exercises: [{ rawName: "杠铃深蹲", sets: [{ weightKg: 60, reps: 6 }] }], idempotencyKey: "route-create" };
  const made = await req(sessions, { body: create });
  expect(made).toMatchObject({ created: true, replayed: false, session: { title: "Leg day" }, receipt: { ok: true } });
  expect(await req(sessions, { body: create })).toMatchObject({ created: false, replayed: true });
  const sessionId = HealthTrainingSessionSchema.parse(made.session).id;
  const filters = new URLSearchParams({ fromDate: date, toDate: date, days: "2", source: "manual", category: "strength",
    muscleGroup: "legs", exercise: "杠铃深蹲", includeMirrorDedup: "false", includeSets: "false", limit: "1", offset: "0" });
  const page = HealthTrainingLogsResponseSchema.parse(await req(sessions + "?" + filters));
  expect(page).toMatchObject({ totalSessions: 1, sessions: [{ id: sessionId, exercises: [{ sets: [] }] }] });
  expect(await req(sessions + "?includeSets=maybe", { status: 400 })).toHaveProperty("error");
  expect(await req(sessions + "?limit=2.5", { status: 400 })).toHaveProperty("error");
  const idPath = sessions + "/" + sessionId;
  const update = { protocolVersion: 2, title: "Updated", idempotencyKey: "route-update" };
  expect(await req(idPath, { method: "PATCH", body: update })).toMatchObject({ replayed: false, session: { id: sessionId, title: "Updated" } });
  expect(await req(idPath, { method: "PATCH", body: update })).toMatchObject({ replayed: true });
  const fusion = { sessionId, workoutHkUuid: hkUuid, action: "link", role: "primary", idempotencyKey: "route-link" };
  expect(await req("training/fuse", { body: fusion })).toMatchObject({ ok: true, fusedWorkoutHkUuid: hkUuid, replayed: false });
  expect(await req("training/fuse", { body: fusion })).toMatchObject({ replayed: true });
  expect(await req("training/fuse", { body: { ...fusion, action: "unlink" }, status: 409 })).toMatchObject({ error: "idempotency_payload_mismatch" });
  expect(await req(idPath + "?idempotencyKey=route-delete", { method: "DELETE" })).toMatchObject({ ok: true, sessionId, deleted: true, replayed: false });
  expect(await req(idPath + "?idempotencyKey=route-delete", { method: "DELETE" })).toMatchObject({ ok: true, sessionId, replayed: true });
  expect(await req(idPath, { method: "DELETE", status: 404 })).toEqual({ error: "training_session_not_found" });

  expect(await req(source + "/sync", { method: "POST" })).toMatchObject({ ok: true, sessionCount: 0, status: { configured: true } });
  network.send = async () => response([upstream(date)]);
  for (let i = 1; i <= 2; i++) {
    const synced = await req(source + "/sync", { body: { date, force: true } });
    expect(XunjiSyncStatusSchema.parse(synced.status)).toMatchObject({ schemaDriftCount: i, schemaDriftKeys: ["session.new_training_field"] });
    expect(hub.appleHealth.readXunjiSyncState()?.config).toMatchObject({ schemaDriftCounts: { "session.new_training_field": i } });
  }
  network.send = async () => ({ status: 401, body: key + " " + upstreamCanary });
  const failed = await req(source + "/sync", { method: "POST", status: 502, body: { localDate: date, force: true } });
  expect(failed).toMatchObject({ error: "xunji_auth_failed", message: expect.any(String) });
  expect(JSON.stringify(failed)).not.toContain(upstreamCanary);
  const status = XunjiSyncStatusSchema.parse(await req(source));
  expect(status.consecutiveAuthFails).toBe(1);
  const state = hub.appleHealth.store.withReadDb(db => db!.prepare("SELECT * FROM health_training_sync_state").all());
  expect(state).toHaveLength(1);
  for (const fragment of ["xjllm_", upstreamCanary, "not retained"]) expect(JSON.stringify(state)).not.toContain(fragment);
  expect(XunjiSyncStatusSchema.parse(await req(source, { method: "DELETE" }))).toMatchObject({ configured: false, authStatus: "unconfigured" });
  expect(await hub.connectionManager.localVault!.get(XUNJI_VAULT_REF)).toBeUndefined();
  await req(source, { method: "PUT", body: { protocolVersion: 3, apiKey: key }, status: 400 });
  if (phone) {
    expect(await request(sessions, { phone: true, headers: { "x-kulo-health-protocol": "2" } })).toHaveProperty("sessions");
    expect(await request(sessions, { phone: true, body: { ...create, idempotencyKey: "body-only" } })).toMatchObject({ created: true });
    await request(route(sessions), { phone: true, omitConnector: true, status: 403 });
  }
});

it("aborts active backfill at clear, ignores its late response and leaves every structured training table empty", async () => {
  const s = await openScenario(4), { hub, network, request } = s;
  const health = hub.appleHealth;
  await request("ingest", { phone: true, body: watch(day(), true) });
  const blocked = deferred<AbortSignal>(), release = deferred<void>();
  network.send = async req => {
    const date = JSON.parse(req.body).date as string;
    if (date === day(-2)) {
      blocked.resolve(req.signal);
      // A late transport ignores cancellation and returns a successful body after the erasure.
      await release.promise;
    }
    return response([upstream(date)]);
  };
  await s.configure();
  const signal = await blocked.promise;
  const tables = ["health_training_sessions", "health_training_exercises", "health_training_sets", "health_training_workout_links", "health_training_sync_state"];
  const counts = () => health.store.withReadDb(db => Object.fromEntries(tables.map(table =>
    [table, Number(db!.prepare("SELECT COUNT(*) AS n FROM " + table).get()!.n)])));
  expect(Object.values(counts()).every(n => n > 0)).toBe(true);
  expect(health.getXunjiStatus()).toMatchObject({ backfillInProgress: true, backfillProgressDays: expect.any(Number) });
  const oldEpoch = health.getClearState().clearEpoch;
  try {
    const clearing = health.clearAll(oldEpoch);
    await vi.waitFor(() => expect(signal.aborted).toBe(true), wait);
    expect(await clearing).toMatchObject({ clearEpoch: oldEpoch + 1 });
  } finally { release.resolve(); }
  await s.connector.stop();
  await expect(health.commitXunjiSessions({ localDate: day(-2), isBackfill: true, expectedClearEpoch: oldEpoch, sessions: [{
    source: "xunji", externalId: "stale", category: "strength", localDate: day(-2), timezone: "UTC", exercises: [],
  }] })).rejects.toMatchObject({ body: { error: "clear_epoch_mismatch" } });
  await health.drainPostCommit();
  expect(network.dates).toEqual([day(), day(-1), day(-2)]);
  expect(Object.values(counts())).toEqual([0, 0, 0, 0, 0]);
  const status = XunjiSyncStatusSchema.parse(health.getXunjiStatus());
  expect(status).toMatchObject({ configured: false, backfillInProgress: false });
  expect(status.backfillProgressDays ?? 0).toBe(0);
  expect(status.lastSyncedDate).toBeUndefined();
});

it("releases a stalled alignment at its deadline, keeps a late successful reply silent and tolerates an upstream failure", async () => {
  const s = await openScenario();
  const late = deferred<void>(), entered = deferred<void>();
  const health = createHubAppleHealthService(s.hub.harness, {
    stateDir: join(s.stateDir, "short-deadline"), identityDir: join(s.stateDir, "alignment-identity"), canWrite: () => true,
    xunjiAlignTimeoutMs: 30, vault: s.hub.connectionManager.localVault!, xunjiOptions: {
      backfillDays: 1, minRequestIntervalMs: 0, maxRetries: 0, now: () => s.network.now,
      dnsLookup: async () => ({ address: "93.184.216.34", family: 4 }),
      transport: async req => {
        const date = JSON.parse(req.body).date;
        if (date === day(-2)) return { status: 502, body: "" };
        if (date === day(-1)) { entered.resolve(); await late.promise; return response([upstream(date)]); }
        return response();
      },
    },
  });
  cleanups.push(() => health.close());
  await health.start(s.hub.appleHealth.getConfig(), s.hub.appleHealth.getExtConfig());
  await health.configureXunji({ apiKey: key });
  const wakes: string[] = [];
  health.onCommit(events => {
    for (const event of events) if (event.type === "workout_synced") wakes.push(event.canonicalSessionId);
  });
  const connector = health.getXunjiConnector()!;
  const pull = vi.spyOn(connector, "syncDateOnDemand");
  const first = watch(day(-1)), firstId = first.workouts![0]!.hkUuid;
  const ingest = health.ingest(phoneId, first);
  try {
    await entered.promise;
    expect(await ingest).toMatchObject({ accepted: { workouts: 1 } });
    await health.drainPostCommit();
    expect(wakes).toEqual([firstId]);
    expect(health.getTrainingSessionsForWorkout(firstId)).toEqual([]);
  } finally { late.resolve(); }
  await pull.mock.results[0]!.value;
  await health.drainPostCommit();
  expect(wakes).toEqual([firstId]);
  expect(health.getTrainingSessionsForWorkout(firstId)).toMatchObject([{ canonicalSessionId: firstId, fusionMethod: "exact_overlap" }]);
  const second = watch(day(-2)), secondId = second.workouts![0]!.hkUuid;
  expect(await health.ingest(phoneId, second)).toMatchObject({ accepted: { workouts: 1 } });
  await health.drainPostCommit();
  expect(pull.mock.calls.map(args => args[0])).toEqual([day(-1), day(-2)]);
  expect(wakes).toEqual([firstId, secondId]);
});

it("keeps a session-first identity through Watch edits, tombstones, XML import and source erasure", async () => {
  const s = await openScenario(), { hub, request, provider } = s;
  const health = hub.appleHealth, date = day(-1);
  const { deliveries } = await bindWatch(s);
  provider.setResponses([fauxAssistantMessage("Session received.")]);
  const workout = watch(date), original = workout.workouts![0]!;
  // This canonical ID contains reserved URI characters. The bridge persists the encoded fourth segment.
  const sessionId = "manual:session/%42";
  const session = await request("training/sessions", { body: { id: sessionId, source: "manual", localDate: date, timezone: "UTC",
    startMs: original.startMs, endMs: original.endMs, exercises: [{ rawName: "杠铃卧推", sets: [{ weightKg: 50, reps: 5 }] }] } });
  expect(session.session).toMatchObject({ id: sessionId, canonicalSessionId: sessionId, fusedWorkoutHkUuid: null });
  await health.drainPostCommit();
  const first = deliveries();
  expect(first).toHaveLength(1);
  expect(first[0]!.event_key.toString().split(":")[3]).toBe(encodeURIComponent(sessionId));
  await request("ingest", { phone: true, body: workout });
  await health.drainPostCommit();
  expect(health.getTrainingSession(sessionId)).toMatchObject({ fusedWorkoutHkUuid: original.hkUuid, canonicalSessionId: sessionId });
  expect(deliveries()).toEqual(first);

  const moved = watch(day(-4), false, original.hkUuid);
  await request("ingest", { phone: true, body: moved });
  expect(health.getTrainingSession(sessionId)).toMatchObject({ fusedWorkoutHkUuid: null, fusionMethod: null, workoutLinks: [] });
  const replacement = watch(date), replacementId = replacement.workouts![0]!.hkUuid;
  await request("ingest", { phone: true, body: replacement });
  expect(health.getTrainingSession(sessionId)).toMatchObject({ fusedWorkoutHkUuid: replacementId, canonicalSessionId: sessionId });
  await request("ingest", { phone: true, body: { ...watch(date), workouts: [], workoutHrSeries: [],
    deletedUuids: [{ domain: "workouts", hkUuid: replacementId, localDate: date }] } });
  expect(health.getTrainingSession(sessionId)).toMatchObject({ fusedWorkoutHkUuid: null, fusionMethod: null, workoutLinks: [] });

  const xml = '<HealthData><Workout workoutActivityType="HKWorkoutActivityTypeTraditionalStrengthTraining" sourceName="Apple Watch" '
    + 'startDate="' + date + ' 11:00:00 +0000" endDate="' + date + ' 12:00:00 +0000" duration="60" durationUnit="min"/></HealthData>';
  const job = await health.startUpload(Readable.from([Buffer.from(xml)]), "export.xml");
  await vi.waitFor(() => expect(health.getImportJob(job.jobId)).toMatchObject({ status: "succeeded", importedWorkouts: 1 }), wait);
  await health.drainPostCommit();
  const imported = health.getTrainingSession(sessionId);
  expect(imported).toMatchObject({ canonicalSessionId: sessionId, fusionMethod: "exact_overlap", workoutLinks: [{ role: "primary" }] });
  expect(imported!.fusedWorkoutHkUuid).toBeTruthy();
  await request("sources/apple-health-export", { method: "DELETE" });
  expect(health.getTrainingSession(sessionId)).toMatchObject({ fusedWorkoutHkUuid: null, fusionMethod: null, workoutLinks: [] });
  expect(deliveries()).toEqual(first);
});

it("serializes two cross-midnight workout deliveries by canonical session while the first wake is still awaiting admission", async () => {
  const s = await openScenario(), { hub, request, provider } = s;
  const { deliveries } = await bindWatch(s);
  const health = hub.appleHealth, canonical = "manual:midnight/split", startMs = midnight - 30 * 60_000;
  await health.createTrainingSession({ id: canonical, source: "manual", localDate: day(-1), timezone: "UTC",
    startMs, endMs: midnight + 30 * 60_000, exercises: [{ rawName: "杠铃卧推" }] }, { suppressProactiveEvents: true });
  const pending = deferred<void>(), release = deferred<void>();
  const execute = AssistantProactiveWakeService.prototype.executeWake;
  const wake = vi.spyOn(AssistantProactiveWakeService.prototype, "executeWake").mockImplementation(async function(...args) {
    pending.resolve();
    await release.promise;
    return execute.apply(this, args);
  });
  provider.setResponses([fauxAssistantMessage("Training review ready.")]);
  const proposed: string[] = [];
  health.onCommit(events => {
    for (const event of events) if (event.type === "workout_synced" && event.canonicalSessionId === canonical) proposed.push(event.localDate);
  });
  const halves = [day(-1), day()].map((date, index) => {
    const batch = watch(date), begin = startMs + index * 30 * 60_000;
    Object.assign(batch.workouts![0]!, { startMs: begin, endMs: begin + 30 * 60_000, durationSec: 1800 });
    return batch;
  });
  try {
    await request("ingest", { phone: true, body: halves[0] });
    await pending.promise;
    await request("ingest", { phone: true, body: halves[1] });
    await vi.waitFor(() => expect(proposed).toEqual([day(-1), day()]), wait);
    expect(deliveries()).toEqual([]);
  } finally { release.resolve(); }
  await health.drainPostCommit();
  expect(wake).toHaveBeenCalledTimes(1);
  expect(deliveries()).toHaveLength(1);
  for (const part of halves) expect(health.getTrainingSessionsForWorkout(part.workouts![0]!.hkUuid))
    .toMatchObject([{ canonicalSessionId: canonical, fusionMethod: "multi_segment_union" }]);
});

it("pulls the three most recent distinct compatible days and skips cardio and historical Watch batches", async () => {
  const s = await openScenario();
  await s.configure();
  const pull = vi.spyOn(s.connector, "syncDateOnDemand");
  await s.request("ingest", { phone: true, body: watch(day(-8), true) });
  const cardio = watch(day());
  cardio.workouts![0]!.activityType = "running";
  await s.request("ingest", { phone: true, body: cardio });
  expect(pull).not.toHaveBeenCalled();
  const parts = [-5, -2, -4, -3, -1, -1].map(offset => watch(day(offset)));
  parts[1]!.workouts![0]!.activityType = "functional_strength_training";
  parts[3]!.workouts![0]!.activityType = "cross_training";
  parts[5]!.workouts![0]!.activityType = "core_training";
  const group = { ...parts[0]!, workouts: parts.flatMap(part => part.workouts!), workoutHrSeries: parts.flatMap(part => part.workoutHrSeries!) };
  expect(await s.request("ingest", { phone: true, body: group })).toMatchObject({ accepted: { workouts: 6 } });
  expect(pull.mock.calls.map(([date]) => date)).toEqual([day(-1), day(-2), day(-3)]);
  expect(s.network.dates).toEqual([day(), day(-1), day(-2), day(-3)]);
});

it("clears a private training tool input staged before execution and rejects its stale reference", async () => {
  const { hub, provider } = await openScenario(), health = hub.appleHealth;
  const topic = await hub.createTopic("Training log erasure");
  const conv = (await hub.harness.conversation(topic.conversationId as ConversationId, context))!;
  const staged = deferred<string>(), release = deferred<void>();
  const write = health.store.withWriteTransaction.bind(health.store);
  let paused = false;
  vi.spyOn(health.store, "withWriteTransaction").mockImplementation(async (work, options) => {
    const value = await write(work, options);
    if (!paused) {
      const parent = health.store.withReadDb(db => db?.prepare(
        "SELECT idempotency_key,result_json FROM health_write_receipts WHERE action='training_tool_input'",
      ).get());
      if (parent) {
        paused = true;
        expect(String(parent.result_json)).not.toContain(writeCanary);
        staged.resolve(String(parent.idempotency_key));
        await release.promise;
      }
    }
    return value;
  });
  const create = vi.spyOn(health, "createTrainingSession");
  let continuation: readonly Message[] = [];
  provider.setResponses([discover(writeTool), call(writeTool, { action: "log_training", local_date: day(), notes: writeCanary }, "pending-write"),
    req => { continuation = req.messages; return fauxAssistantMessage("Finished."); }]);
  const running = await hub.sendUserMessage("Add a training entry.", { topicId: topic.id });
  try {
    const ref = await staged.promise;
    const getInput = () => health.store.withReadDb(db => db!.prepare("SELECT payload_json FROM health_training_tool_inputs WHERE ref=?").get(ref));
    expect(String(getInput()?.payload_json)).toContain(writeCanary);
    const otherCall = createHealthWriteToolsExtension(() => health).tools![0]!;
    const api = { conversationId: conv.id, callId: "another-call", entries: conv.entries.bind(conv),
      snapshot: hub.harness.snapshot.bind(hub.harness) } as unknown as ToolExecutionApi;
    const borrowed = await otherCall.execute({ action: "log_training", idempotency_key: ref }, api, context);
    expect(borrowed.isError).toBe(true);
    expect(JSON.stringify(borrowed)).not.toContain(writeCanary);
    expect(create).not.toHaveBeenCalled();
    expect(await health.clearAll(0)).toMatchObject({ clearEpoch: 1 });
    expect(getInput()).toBeUndefined();
  } finally { release.resolve(); }
  await running.wait(context);
  const refused = result(continuation, "pending-write");
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused)).not.toContain(writeCanary);
  expect(create).not.toHaveBeenCalled();
  expect(health.queryTrainingLogs().totalSessions).toBe(0);
  const entries = (await conv.entries({ order: "ascending" }, 150, undefined, context)).items;
  expect(JSON.stringify(entries)).not.toContain(writeCanary);
});

it("rejects training arguments from a delayed provider reply after the owner clears its offered epoch", async () => {
  const { hub, provider, request } = await openScenario(), health = hub.appleHealth;
  const topic = await hub.createTopic("Pending training response");
  const conv = (await hub.harness.conversation(topic.conversationId as ConversationId, context))!;
  const offered = deferred<boolean>(), release = deferred<void>();
  const create = vi.spyOn(health, "createTrainingSession");
  let continuation: readonly Message[] = [];
  provider.setResponses([discover(writeTool), async req => {
    offered.resolve(getCurrentTools(req.messages).some(tool => tool.name === writeTool));
    await release.promise;
    return call(writeTool, { action: "log_training", local_date: day(), notes: writeCanary }, "late-provider-call");
  }, req => { continuation = req.messages; return fauxAssistantMessage("Finished."); }]);
  const running = await hub.sendUserMessage("Record my training.", { topicId: topic.id });
  try {
    expect(await offered.promise).toBe(true);
    expect(await request("clear", { body: { confirm: true, expectedClearEpoch: 0 } })).toMatchObject({ clearEpoch: 1 });
    expect(health.getConfig()).toMatchObject({ enabled: true, aiAccessEnabled: true });
  } finally { release.resolve(); }
  await running.wait(context);
  expect(result(continuation, "late-provider-call").isError).toBe(true);
  expect(create).not.toHaveBeenCalled();
  expect(health.queryTrainingLogs().totalSessions).toBe(0);
  expect(health.store.withReadDb(db => db!.prepare("SELECT count(*) n FROM health_write_receipts").get()!.n)).toBe(0);
  const entries = (await conv.entries({ order: "ascending" }, 150, undefined, context)).items;
  expect(JSON.stringify(entries)).not.toContain(writeCanary);

  provider.setResponses([discover(writeTool), call(writeTool, { action: "log_training", local_date: day() }, "new-epoch-call"),
    req => { continuation = req.messages; return fauxAssistantMessage("Recorded."); }]);
  await (await hub.sendUserMessage("Record a new training session now.", { topicId: topic.id })).wait(context);
  expect(modelData(continuation, "new-epoch-call")).toMatchObject({ ok: true, action: "log_training", replayed: false });
  expect(health.queryTrainingLogs().totalSessions).toBe(1);
});
