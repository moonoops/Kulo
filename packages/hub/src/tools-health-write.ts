import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
  AssistantEntry, defineExtension, defineTool, GenerationTask, hook, SystemEntry, ToolResultEntry, ToolTask, UserEntry,
  type EntryRecord, type HookApi, type ToolExecutionApi, type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { arr, bool, compile, int, map, nullable, num, obj, oneOf, opt, str, unknown as anyValue, type Schema, type Static } from "@earendil-works/pi-schema";
import {
  AppleHealthProfilePatchRequestSchema, AppleHealthProfileRollbackRequestSchema,
  HealthTrainingLogCreateSchema, HealthTrainingLogUpdateSchema, HealthWorkoutFusionRequestSchema,
  TRAINING_CATEGORIES, TRAINING_EQUIPMENTS, TRAINING_INPUT_UNITS, TRAINING_LATERALITIES, TRAINING_MUSCLE_GROUPS,
  TRAINING_SET_TYPES, TRAINING_SOURCE_APPS, TRAINING_WORKOUT_LINK_ROLES, redactSensitiveText,
  type AppleHealthProfilePatchRequest, type AppleHealthProfileRollbackRequest, type HealthTrainingLogCreate,
  type HealthTrainingLogUpdate, type HealthTrainingSession, type HealthWorkoutFusionRequest,
} from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { MemoryContextEntry, MemoryContextRevocationEntry } from "./builtin-memory-entries.js";
import { redactCredentialData } from "./credential-redaction.js";
import { AppleHealthProfileError, type AppleHealthProfileMutationResult } from "./connectors/apple-health-profile.js";
import { AppleHealthStoreError, type AppleHealthStore } from "./connectors/apple-health-store.js";
import { HealthTrainingStoreError, type TrainingWriteReceipt } from "./connectors/health-training-store.js";
import { WorkoutFusionError, type ManualWorkoutFusionResult } from "./connectors/health-workout-fusion.js";
import { XunjiConnectorError } from "./connectors/xunji-connector.js";
import { isContextSyncEntry } from "./recent-work-sync.js";
import { isMainOrchestratorApi } from "./settings-doc.js";
import { CoordinatorEventEntry } from "./state.js";
import {
  HEALTH_TOOL_LIMITS, HEALTH_TOOL_PRIVACY, healthDataCleared, healthToolResult, healthToolTurnStart, healthToolUnavailable,
  type HealthToolAccessPort,
} from "./tools-health.js";
import { KuloUserEntry } from "./ui-cards.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

const TOOL_NAME = "kulo_health_write";
const WRITE_ACTIONS = ["profile_update", "profile_rollback", "log_training", "update_training", "fuse_workout", "sync_training"] as const;
const nonempty = str({ minLength: 1 });
const version = int({ minimum: 0 });
const localDate = str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const localTime = str({ pattern: "^(?:[01]\\d|2[0-3]):[0-5]\\d$" });
const goalCategory = oneOf(["fat_loss", "muscle_gain", "endurance", "sleep", "general_health", "rehab"]);
const goalStatus = oneOf(["active", "achieved", "paused"]);
const injuryStatus = oneOf(["active", "recovering", "resolved"]);
const goalSummary = str({ maxLength: 160 });
const goalTargets = {
  target_metric: opt(nonempty), target_value: opt(num()), target_date: opt(localDate), updated_at: opt(version),
};
const goal = obj({ id: nonempty, category: goalCategory, summary: goalSummary, status: goalStatus, ...goalTargets });
const goalPatch = obj({ category: opt(goalCategory), summary: opt(goalSummary), status: opt(goalStatus), ...goalTargets });
const injury = obj({
  id: nonempty, body_part: nonempty, description: str(), contraindications: arr(nonempty), status: injuryStatus, noted_at: opt(localDate),
});
const injuryPatch = obj({
  body_part: opt(nonempty), description: opt(str()), contraindications: opt(arr(nonempty)), status: opt(injuryStatus), noted_at: opt(localDate),
});
const note = obj({ id: nonempty, text: str(), updated_at: opt(version) });
const notePatch = obj({ text: opt(str()), updated_at: opt(version) });
const identifier = str({ minLength: 1, maxLength: 128 });
const nonnegative = num({ minimum: 0 });
const effort = num({ minimum: 0, maximum: 10 });
const trainingSet = obj({
  id: opt(identifier), set_index: opt(version), set_type: opt(oneOf(TRAINING_SET_TYPES)), completed: opt(bool()),
  weight_kg: opt(nullable(nonnegative)), input_weight: opt(nullable(nonnegative)), input_unit: opt(oneOf(TRAINING_INPUT_UNITS)),
  reps: opt(nullable(version)), duration_sec: opt(nullable(version)), distance_m: opt(nullable(nonnegative)),
  rpe: opt(nullable(effort)), rir: opt(nullable(effort)),
});
const trainingExercise = obj({
  id: opt(identifier), order_index: opt(version), raw_name: str({ minLength: 1, maxLength: 200 }),
  canonical_name: opt(nullable(str({ minLength: 1, maxLength: 120 }))), muscle_group: opt(nullable(oneOf(TRAINING_MUSCLE_GROUPS))),
  equipment: opt(nullable(oneOf(TRAINING_EQUIPMENTS))), laterality: opt(nullable(oneOf(TRAINING_LATERALITIES))),
  superset_group: opt(nullable(str({ minLength: 1, maxLength: 32 }))), notes: opt(nullable(str({ maxLength: 1000 }))),
  sets: opt(arr(trainingSet, { maxItems: 200 })),
});
const syncFields = { local_date: opt(localDate), force: opt(bool()) };
const validSyncFields = compile(obj(syncFields)).check;

function changes<Item, Patch>(item: Schema<Item>, patch: Schema<Patch>) {
  return opt(obj({ add: opt(arr(item)), update: opt(arr(obj({ id: nonempty, patch }))), remove_ids: opt(arr(nonempty)) }));
}

const parameters = obj({
  action: oneOf(WRITE_ACTIONS),
  expected_subjective_version: opt(version),
  target_version: opt(version),
  idempotency_key: opt(str({ minLength: 1, maxLength: 128,
    description: "Optional key shared across calls. Supply local_date for log_training, or updated_at/noted_at for added profile items." })),
  goals: changes(goal, goalPatch), injuries: changes(injury, injuryPatch), custom_notes: changes(note, notePatch),
  training_split: opt(nullable(str())), preferred_activities: opt(nullable(arr(nonempty))),
  sleep_preference: opt(nullable(obj({ target_bedtime: opt(localTime), target_wake_time: opt(localTime), target_duration_min: opt(num({ minimum: 0 })) }))),
  diet_notes: opt(nullable(str())),
  ...syncFields, id: opt(identifier), session_id: opt(identifier), source: opt(oneOf(TRAINING_SOURCE_APPS)),
  external_id: opt(nullable(str({ minLength: 1, maxLength: 256 }))), timezone: opt(identifier), category: opt(oneOf(TRAINING_CATEGORIES)),
  start_ms: opt(nullable(version)), end_ms: opt(nullable(version)), duration_sec: opt(nullable(version)),
  title: opt(nullable(str({ maxLength: 200 }))), rpe: opt(nullable(effort)), notes: opt(nullable(str({ maxLength: 4000 }))),
  raw_meta: opt(nullable(map(anyValue()))), exercises: opt(arr(trainingExercise, { maxItems: 100 })),
  auto_fuse: opt(bool()), recompute_fusion: opt(bool()), workout_hk_uuid: opt(identifier),
  fusion_action: opt(oneOf(["link", "unlink"])), role: opt(oneOf(TRAINING_WORKOUT_LINK_ROLES)),
});
type WriteArgs = Static<typeof parameters>;
const validArguments = compile(parameters).check;
type MutationOptions = { actor: "agent"; expectedClearEpoch: number; idempotencyKey?: string };
type TrainingMutation = { session: HealthTrainingSession; receipt: TrainingWriteReceipt & { linkedWorkoutCount?: number }; replayed: boolean };
type SyncOptions = { localDate?: string; force?: boolean; actor: "agent"; expectedClearEpoch: number };

interface HealthWritePort extends HealthToolAccessPort {
  updateProfile(request: AppleHealthProfilePatchRequest, options: MutationOptions): Promise<AppleHealthProfileMutationResult>;
  rollbackProfile(request: AppleHealthProfileRollbackRequest, options: MutationOptions): Promise<AppleHealthProfileMutationResult>;
  createTrainingSession(request: HealthTrainingLogCreate, options: MutationOptions): Promise<TrainingMutation>;
  updateTrainingSession(sessionId: string, patch: HealthTrainingLogUpdate, options: MutationOptions): Promise<TrainingMutation>;
  fuseWorkout(request: HealthWorkoutFusionRequest, options: MutationOptions): Promise<ManualWorkoutFusionResult>;
  syncXunji(options: SyncOptions): Promise<{ ok: boolean; skipped?: boolean; reason?: string; sessionCount?: number }>;
  assertTrainingWrite(actor?: "agent"): void;
  store: Pick<AppleHealthStore, "executeIdempotentWrite" | "withWriteTransaction" | "withReadDb">;
}

const MAIN_CHAT_REQUIRED = "Health updates are available in the main chat.";
const USER_TURN_REQUIRED = "Updating health data requires a conversation turn initiated solely by the user.";
const BAD_WRITE = "The health request is invalid. Check the action and its required fields.";

function passiveSystemEntry(entry: EntryRecord): boolean {
  if (!SystemEntry.is(entry) || entry.byTaskId === undefined || entry.model?.length !== 1) return false;
  const message = entry.model[0];
  // Durable emits positional section/tool changes after user input, including after tool_search.
  return message?.role === "system" && message.content === "" &&
    (message.sections !== undefined || message.toolsAdded !== undefined || message.toolsRemoved !== undefined);
}

async function isPureUserTurn(api: Pick<HookApi, "entries">, context: Context): Promise<boolean> {
  let hasUser = false;
  let cursor;
  for (;;) {
    const page = await api.entries({ order: "descending" }, 80, cursor, context);
    for (const entry of page.items) {
      if (isNonToolCallAssistantEntry(entry)) return hasUser;
      if (CoordinatorEventEntry.is(entry)) return false;
      if (UserEntry.is(entry) || KuloUserEntry.is(entry) || (VoiceTranscriptEntry.is(entry) && entry.data?.role === "user")) {
        hasUser = true;
        continue;
      }
      if (AssistantEntry.is(entry) || ToolResultEntry.is(entry) || MemoryContextEntry.is(entry) ||
          MemoryContextRevocationEntry.is(entry) || isContextSyncEntry(entry) || passiveSystemEntry(entry)) continue;
      return false;
    }
    if (!page.next) return hasUser;
    cursor = page.next;
  }
}

function hasEntryReader(api: ToolExecutionApi): api is ToolExecutionApi & Pick<HookApi, "entries"> {
  return "entries" in api && typeof api.entries === "function";
}

function wireValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(wireValue);
  return value && typeof value === "object" ? wireFields(value) : value;
}

function wireFields(fields: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) =>
    [key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), key === "raw_meta" ? value : wireValue(value)]));
}

type ArgumentApi = Pick<ToolExecutionApi, "callId" | "conversationId" | "memo"> & Partial<Pick<ToolExecutionApi, "now">>;
async function mutationInput(args: WriteArgs, api: ArgumentApi, context: Context, validating = false) {
  const { action, idempotency_key, ...fields } = args;
  const explicitKey = idempotency_key?.trim();
  if (idempotency_key !== undefined && !explicitKey && action !== "profile_update" && action !== "profile_rollback") return;
  if ([fields.id, fields.session_id, fields.workout_hk_uuid].some(id => id !== undefined && !isReceiptId(id))) return;
  if (!explicitKey && !api.callId) return;
  const idempotencyKey = explicitKey || `toolcall:${Number(api.conversationId)}:${api.callId}`;
  if (action === "profile_rollback") {
    const parsed = AppleHealthProfileRollbackRequestSchema.safeParse({ ...wireFields(fields), idempotencyKey });
    return parsed.success ? { action, request: parsed.data } : undefined;
  }
  if (action === "sync_training") {
    if (!validSyncFields(fields) || (fields.local_date !== undefined && !HealthTrainingLogCreateSchema.shape.localDate.safeParse(fields.local_date).success)) return;
    return { action, request: { localDate: fields.local_date, force: fields.force ?? false }, idempotencyKey };
  }
  if (action === "log_training") {
    const timezone = fields.timezone ?? "UTC";
    if (!fields.local_date && !explicitKey) {
      if (!validating && typeof api.memo !== "function") return;
      const now = api.now?.() ?? Date.now();
      // A retried task must keep its original local date even if the clock has passed midnight.
      let today: string;
      try { today = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(now); }
      catch (error) { if (error instanceof RangeError) return; throw error; }
      fields.local_date = validating ? today : await api.memo("health_training_local_date", today, context);
    }
    const parsed = HealthTrainingLogCreateSchema.safeParse({ ...wireFields(fields), source: fields.source ?? "manual", timezone, idempotencyKey });
    return parsed.success ? { action, request: parsed.data } : undefined;
  }
  if (action === "update_training") {
    const parsed = HealthTrainingLogUpdateSchema.safeParse({ ...wireFields(fields), idempotencyKey });
    return parsed.success && parsed.data.sessionId ? { action, request: parsed.data, sessionId: parsed.data.sessionId } : undefined;
  }
  if (action === "fuse_workout") {
    const { fusion_action, ...rest } = fields;
    const parsed = HealthWorkoutFusionRequestSchema.safeParse({ ...wireFields(rest), action: fusion_action, idempotencyKey });
    return parsed.success ? { action, request: parsed.data } : undefined;
  }
  const { goals, custom_notes, injuries } = fields;
  if (goals?.add?.some(item => item.updated_at === undefined) || custom_notes?.add?.some(item => item.updated_at === undefined) ||
      injuries?.add?.some(item => item.noted_at === undefined)) {
    // A task's memo survives a crash; independent tasks sharing an explicit key must supply their own stable timestamps.
    if (explicitKey) return;
    const now = api.now?.() ?? Date.now();
    const timestamp = typeof api.memo === "function" ? await api.memo("health_profile_field_timestamp", now, context) : now;
    const today = new Date(timestamp).toISOString().slice(0, 10);
    if (goals?.add) fields.goals = { ...goals, add: goals.add.map(item => ({ ...item, updated_at: item.updated_at ?? timestamp })) };
    if (custom_notes?.add) fields.custom_notes = { ...custom_notes, add: custom_notes.add.map(item => ({ ...item, updated_at: item.updated_at ?? timestamp })) };
    if (injuries?.add) fields.injuries = { ...injuries, add: injuries.add.map(item => ({ ...item, noted_at: item.noted_at ?? today })) };
  }
  const parsed = AppleHealthProfilePatchRequestSchema.safeParse({ ...wireFields(fields), idempotencyKey });
  return parsed.success ? { action, request: parsed.data } : undefined;
}

const summaryPart = /^(?:(?:added|updated|removed)_(?:goals|injuries|custom_notes)_\d+|updated_(?:profile|multiple_profile_fields|preferred_activities|training_split|sleep_preference|diet_notes)|rolled_back_to_v\d+)$/;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isReceiptId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 128 && redactSensitiveText(id) === id;
const syncReasons = new Set(["read_only", "disabled", "workouts_disallowed", "unconfigured", "reauth_required", "origin_mismatch", "throttled", "sync_unconfirmed"]);
const neutralReason = (reason: unknown) => typeof reason === "string" && syncReasons.has(reason) ? reason : undefined;

function neutralReceipt(value: unknown) {
  if (!value || typeof value !== "object") return;
  const item = value as Record<string, unknown>;
  if (item.ok !== true || !isCount(item.updatedAt) || typeof item.replayed !== "boolean") return;
  if (item.action === "sync_training") {
    if (typeof item.synced !== "boolean" || typeof item.skipped !== "boolean" || !isCount(item.sessionCount)) return;
    const reason = neutralReason(item.reason);
    return { ok: true, action: item.action, synced: item.synced, skipped: item.skipped, sessionCount: item.sessionCount,
      updatedAt: item.updatedAt, replayed: item.replayed, ...(reason ? { reason } : {}) };
  }
  if (item.action === "log_training" || item.action === "update_training" || item.action === "fuse_workout") {
    if (!isReceiptId(item.sessionId) || !isReceiptId(item.canonicalSessionId) || !isCount(item.contentRevision) ||
        item.contentRevision < 1 || !isCount(item.linkedWorkoutCount)) return;
    const base = { ok: true, action: item.action, sessionId: item.sessionId, canonicalSessionId: item.canonicalSessionId,
      contentRevision: item.contentRevision, updatedAt: item.updatedAt, replayed: item.replayed, linkedWorkoutCount: item.linkedWorkoutCount };
    if (item.action === "fuse_workout") return item.fusionAction === "link" || item.fusionAction === "unlink"
      ? { ...base, fusionAction: item.fusionAction } : undefined;
    return { ...base, fused: item.linkedWorkoutCount > 0 };
  }
  if ((item.action !== "profile_update" && item.action !== "profile_rollback") || item.updatedBy !== "agent" ||
      !isCount(item.subjectiveVersion) || (item.targetVersion !== undefined && !isCount(item.targetVersion))) return;
  const summary = item.changeSummary;
  const changeSummary = typeof summary === "string" && summary.length <= 160 && summary.split(",").every(part => summaryPart.test(part))
    ? summary : "updated_profile";
  return { ok: true, action: item.action, subjectiveVersion: item.subjectiveVersion, updatedAt: item.updatedAt,
    updatedBy: "agent", changeSummary, replayed: item.replayed, ...(item.targetVersion === undefined ? {} : { targetVersion: item.targetVersion }) };
}

type SyncOutcome = { ok: true; action: "sync_training"; synced: boolean; skipped: boolean; sessionCount: number; updatedAt: number; reason?: string };
type StoredSyncOutcome = SyncOutcome | { error: XunjiConnectorError["code"] };
type WriteInput = NonNullable<Awaited<ReturnType<typeof mutationInput>>>;

async function syncTrainingOnce(host: HealthWritePort, input: Extract<WriteInput, { action: "sync_training" }>, options: MutationOptions) {
  const { action, idempotencyKey, request } = input;
  host.assertTrainingWrite(options.actor);
  // Commit a reservation before the network call. A crash can leave its outcome unknown, but replay must never send it again.
  const entry = await host.store.executeIdempotentWrite<StoredSyncOutcome>({ idempotencyKey, action, payload: request,
    expectedClearEpoch: options.expectedClearEpoch }, (_db, ctx) => {
    host.assertTrainingWrite(options.actor);
    return { ok: true, action, synced: false, skipped: true, reason: "sync_unconfirmed", sessionCount: 0, updatedAt: ctx.now };
  });
  if (entry.replayed) {
    if ("error" in entry.result) throw new XunjiConnectorError(entry.result.error);
    return { ...entry.result, replayed: true };
  }
  const finish = (outcome: StoredSyncOutcome) => host.store.withWriteTransaction(db => {
    host.assertTrainingWrite(options.actor);
    db.prepare("UPDATE health_write_receipts SET result_json=? WHERE idempotency_key=? AND action=?")
      .run(JSON.stringify(outcome), idempotencyKey, action);
  }, { expectedClearEpoch: options.expectedClearEpoch });
  let result: Awaited<ReturnType<HealthWritePort["syncXunji"]>>;
  try { result = await host.syncXunji({ ...request, actor: options.actor, expectedClearEpoch: options.expectedClearEpoch }); }
  catch (error) {
    if (error instanceof XunjiConnectorError) await finish({ error: error.code });
    throw error;
  }
  const reason = neutralReason(result.reason);
  const receipt: SyncOutcome = { ok: true, action, synced: result.ok, skipped: result.skipped ?? false,
    sessionCount: result.sessionCount ?? 0, updatedAt: Date.now(), ...(reason ? { reason } : {}) };
  await finish(receipt);
  return { ...receipt, replayed: false };
}

async function executeMutation(host: HealthWritePort, input: WriteInput, options: MutationOptions) {
  switch (input.action) {
    case "profile_update":
    case "profile_rollback": {
      const result = input.action === "profile_update" ? await host.updateProfile(input.request, options) : await host.rollbackProfile(input.request, options);
      return { ...result.receipt, replayed: result.replayed };
    }
    case "log_training":
    case "update_training": {
      try {
        const result = input.action === "log_training" ? await host.createTrainingSession(input.request, options) :
          await host.updateTrainingSession(input.sessionId, input.request, options);
        return { ...result.receipt, action: input.action, replayed: result.replayed,
          linkedWorkoutCount: result.receipt.linkedWorkoutCount ?? result.session.workoutLinks.length };
      } catch (error) {
        // The private session may since have been deleted. Its original neutral receipt still acknowledges the completed call.
        if (error instanceof HealthTrainingStoreError && error.body.error === "training_session_not_found" && error.body.replayed === true) {
          const saved = error.body.receipt;
          if (saved && typeof saved === "object" && "linkedWorkoutCount" in saved && isCount(saved.linkedWorkoutCount)) {
            return { ...saved, action: input.action, replayed: true };
          }
        }
        throw error;
      }
    }
    case "fuse_workout": {
      const result = await host.fuseWorkout(input.request, options);
      const receipt: TrainingWriteReceipt & { linkedWorkoutCount?: number } = result.receipt;
      return { ...receipt, action: input.action, replayed: result.replayed, fusionAction: result.action,
        linkedWorkoutCount: receipt.linkedWorkoutCount ?? result.linkedWorkoutUuids.length };
    }
    case "sync_training": return syncTrainingOnce(host, input, options);
  }
}

function writeError(error: unknown) {
  if (error instanceof AppleHealthProfileError) {
    const reason = error.body.error;
    if (reason === "profile_version_conflict") return healthToolResult({
      reason, currentSubjectiveVersion: error.body.currentSubjectiveVersion,
      message: "Health profile changed concurrently. Re-read with kulo_apple_health(action='profile_get') before retrying.",
    }, true);
    const messages = {
      invalid_profile_patch: BAD_WRITE, invalid_profile_rollback: BAD_WRITE,
      duplicate_profile_item_id: "The profile already contains this item.",
      profile_item_not_found: "The profile item to update no longer exists.",
      revision_expired: "The requested profile revision is no longer retained.",
      revision_not_found: "The requested profile revision does not exist.",
      idempotency_payload_mismatch: "This idempotency key was already used for a different request.",
    };
    return healthToolResult({ reason, message: messages[reason] }, true);
  }
  if (error instanceof XunjiConnectorError) {
    const safe = new XunjiConnectorError(error.code);
    if (safe.message) return healthToolResult({ reason: safe.code, message: safe.message }, true);
  }
  if (error instanceof HealthTrainingStoreError || error instanceof WorkoutFusionError || error instanceof AppleHealthStoreError) {
    const reason = error.body.error;
    if (reason === "clear_epoch_mismatch") return { ...healthDataCleared(), isError: true };
    const messages = new Map([
      ["training_session_not_found", "The training session no longer exists."], ["workout_not_found", "The workout no longer exists."],
      ["idempotency_payload_mismatch", "This idempotency key was already used for a different request."],
      ["duplicate_training_id", "A training record already uses that ID."],
      ["health_agent_access_disabled", "AI access to health data is disabled."],
      ["health_unavailable", "The Hub cannot currently modify health data."], ["health_clear_in_progress", "Health data is being cleared."],
      ...["invalid_training_session", "invalid_training_patch", "invalid_training_interval", "invalid_training_session_id",
        "invalid_training_write", "training_volume_out_of_range", "training_session_id_mismatch", "invalid_workout_fusion_request",
        "invalid_fusion_timestamp"].map(code => [code, BAD_WRITE] as const),
    ]);
    const message = messages.get(reason);
    if (message) return healthToolResult({ reason, message }, true);
  }
  return healthToolResult({ reason: "health_write_failed", message: "The Hub could not complete the health update." }, true);
}

const privateInputAction = "training_tool_input";
const privateInputRef = /^training-input:[0-9a-f-]{36}$/;
const privateInputTtl = 86_400_000;
const offeredEpochMemo = "health_training_offered_epoch";
const isTrainingAction = (value: unknown): value is Exclude<WriteArgs["action"], "profile_update" | "profile_rollback"> =>
  value === "log_training" || value === "update_training" || value === "fuse_workout" || value === "sync_training";

// Durable persists a model's tool call before beforeTool, and checkpoints the post-beforeTool arguments as well.
// Only the reference belongs on either surface. Its payload stays in the private database until the round settles.
async function stageTrainingInputs(message: AssistantMessage, api: HookApi, context: Context, getHealth: () => HealthWritePort,
  redact: (text: string) => string) {
  let hasPrivateCall = false;
  const candidates = message.content.flatMap(block => {
    if (block.type !== "toolCall" || block.name !== TOOL_NAME) return [];
    const original = block.arguments, action = original.action;
    if (action === "profile_update" || action === "profile_rollback") return [];
    hasPrivateCall = true;
    const ref = "training-input:" + randomUUID();
    block.arguments = isTrainingAction(action) ? { action, idempotency_key: ref } : {};
    Reflect.deleteProperty(block, "nativeContent");
    Reflect.deleteProperty(block, "kuloNativeContent");
    if (block.argumentsError !== undefined) { block.argumentsError = BAD_WRITE; return []; }
    return isTrainingAction(action) ? [{ original, action, ref, callId: block.id }] : [];
  });
  if (!hasPrivateCall) return;
  Reflect.deleteProperty(message, "nativeContent");
  Reflect.deleteProperty(message, "kuloNativeContent");
  delete message.diagnostics;
  if (message.errorMessage) message.errorMessage = BAD_WRITE;
  if (!candidates.length || message.stopReason !== "toolUse") return;
  const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
  if (!allowed || isSettings || !await isPureUserTurn(api, context)) return;
  const clearEpoch = await api.memo<number>(offeredEpochMemo, context);
  if (!isCount(clearEpoch)) return;
  const host = getHealth();
  try {
    host.assertTrainingWrite("agent");
    const inputs: Array<{ action: string; ref: string; callId: string; json: string }> = [];
    for (const { original, action, ref, callId } of candidates) {
      const args = redactCredentialData(original, redact);
      const binding = { conversationId: api.conversationId, callId, memo: api.memo.bind(api) };
      if (validArguments(args) && await mutationInput(args, binding, context, true)) inputs.push({ action, ref, callId, json: JSON.stringify(args) });
    }
    if (!inputs.length) return;
    await host.store.withWriteTransaction((db, { now }) => {
      host.assertTrainingWrite("agent");
      // The neutral parent is removed by both clearAll and the existing receipt retention job, including on lost rounds.
      db.exec(`CREATE TABLE IF NOT EXISTS health_training_tool_inputs (
        ref TEXT PRIMARY KEY REFERENCES health_write_receipts(idempotency_key) ON DELETE CASCADE,
        conversation_id INTEGER NOT NULL, call_id TEXT NOT NULL, action TEXT NOT NULL, clear_epoch INTEGER NOT NULL, payload_json TEXT NOT NULL
      ) WITHOUT ROWID`);
      db.prepare("DELETE FROM health_write_receipts WHERE action=? AND created_at<?").run(privateInputAction, now - privateInputTtl);
      const parent = db.prepare("INSERT INTO health_write_receipts(idempotency_key,action,payload_hash,result_json,created_at) VALUES(?,?,?,'{}',?)");
      const save = db.prepare("INSERT INTO health_training_tool_inputs(ref,conversation_id,call_id,action,clear_epoch,payload_json) VALUES(?,?,?,?,?,?)");
      for (const { ref, action, callId, json } of inputs) {
        parent.run(ref, privateInputAction, createHash("sha256").update(json).digest("hex"), now);
        save.run(ref, Number(api.conversationId), callId, action, clearEpoch, json);
      }
    }, { expectedClearEpoch: clearEpoch });
  } catch (error) {
    // The scrubbed call fails closed at execute if consent changed or the private writer was unavailable.
    if (!(error instanceof AppleHealthStoreError)) console.warn("[AppleHealth] Private training tool input could not be saved.");
  }
}

function trainingReference(args: Record<string, unknown>) {
  return isTrainingAction(args.action) && Object.keys(args).length === 2 && typeof args.idempotency_key === "string" &&
    privateInputRef.test(args.idempotency_key) ? args.idempotency_key : undefined;
}

function resolveTrainingInput(host: HealthWritePort, args: WriteArgs, api: ToolExecutionApi, clearEpoch: number) {
  const ref = trainingReference(args);
  if (!ref) return args;
  host.assertTrainingWrite("agent");
  return host.store.withReadDb(db => {
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='health_training_tool_inputs'").get()) return;
    const row = db.prepare(`SELECT i.payload_json FROM health_training_tool_inputs i JOIN health_write_receipts r ON r.idempotency_key=i.ref
      WHERE i.ref=? AND i.conversation_id=? AND i.call_id=? AND i.action=? AND i.clear_epoch=? AND r.created_at>=?`)
      .get(ref, Number(api.conversationId), api.callId, args.action, clearEpoch, Date.now() - privateInputTtl);
    if (!row) return;
    const original: unknown = JSON.parse(String(row.payload_json));
    return validArguments(original) && original.action === args.action ? original : undefined;
  });
}

async function discardTrainingInputs(host: HealthWritePort, refs: string[]) {
  try {
    // Denied or malformed attempts have a scrubbed call but no retained input or database.
    const keys = JSON.stringify(refs);
    if (!host.store.withReadDb((db, version) => version >= 2 && db?.prepare(`SELECT 1 FROM health_write_receipts
      WHERE action=? AND idempotency_key IN (SELECT value FROM json_each(?)) LIMIT 1`).get(privateInputAction, keys))) return;
    host.assertTrainingWrite();
    await host.store.withWriteTransaction(db => {
      host.assertTrainingWrite();
      db.prepare("DELETE FROM health_write_receipts WHERE action=? AND idempotency_key IN (SELECT value FROM json_each(?))").run(privateInputAction, keys);
    });
  } catch (error) {
    if (!(error instanceof AppleHealthStoreError)) console.warn("[AppleHealth] Private training tool input cleanup deferred.");
  }
}

export function createHealthWriteToolsExtension(getHealth: () => HealthWritePort, redact: (text: string) => string = redactSensitiveText) {
  return defineExtension({
    name: "kulo-health-write",
    tools: [defineTool({
      name: TOOL_NAME, parameters, replay: "unsafe", deferred: true, outputLimits: HEALTH_TOOL_LIMITS,
      description: "Maintain the user's private health profile and training logs in a user-initiated chat. Use expected_subjective_version from profile_get for profile updates, target_version for rollbacks. Log exercises and sets, edit a session, link or unlink a workout, or sync Xunji. 健康档案 目标 伤病 禁忌 习惯 训练记录 动作 组数 重量 训记",
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
        if (!allowed || isSettings) return healthToolResult({ reason: "main_chat_required", message: MAIN_CHAT_REQUIRED }, true);
        if (hasEntryReader(api) && !await isPureUserTurn(api, context)) return healthToolResult({ reason: "user_turn_required", message: USER_TURN_REQUIRED }, true);
        if (!validArguments(args)) return healthToolResult({ reason: "invalid_health_write", message: BAD_WRITE }, true);
        try {
          const host = getHealth();
          const unavailable = healthToolUnavailable(host);
          if (unavailable) return { ...unavailable, isError: true };
          const { clearEpoch } = host.getClearState();
          const original = resolveTrainingInput(host, args, api, clearEpoch);
          const input = original && await mutationInput(original, api, context);
          if (!input) return healthToolResult({ reason: "invalid_health_write", message: BAD_WRITE }, true);
          const idempotencyKey = input.action === "sync_training" ? input.idempotencyKey : input.request.idempotencyKey;
          const options = { actor: "agent", expectedClearEpoch: clearEpoch, idempotencyKey } as const;
          const writeReceipt = neutralReceipt(await executeMutation(host, input, options));
          if (!writeReceipt) throw new Error("Invalid health write receipt");
          return { ...healthToolResult(writeReceipt), details: { ...HEALTH_TOOL_PRIVACY, mode: "write", clearEpoch, writeReceipt } };
        } catch (error) {
          return writeError(error);
        }
      },
    })],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (call.name !== TOOL_NAME) return;
          const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
          if (!allowed || isSettings) return { block: MAIN_CHAT_REQUIRED };
          if (!await isPureUserTurn(api, context)) return { block: USER_TURN_REQUIRED };
        },
        afterTool: (call, reply, api) => {
          if (call.name !== TOOL_NAME) return;
          if (reply.isError) {
            // Harness validation diagnostics may quote the rejected arguments.
            if (reply.diagnostics?.length) return { isError: true, output: [], diagnostics: reply.diagnostics.map(({ code, severity }) => ({
              code, severity, message: code === "blocked" ? USER_TURN_REQUIRED : BAD_WRITE,
            })) };
            return;
          }
          const details = reply.details;
          if (!details || typeof details !== "object" || !("mode" in details) || details.mode !== "write" ||
              details.dataSource !== HEALTH_TOOL_PRIVACY.dataSource || !isCount(details.clearEpoch)) return;
          const writeReceipt = neutralReceipt(details.writeReceipt);
          return { output: [], details: { ...HEALTH_TOOL_PRIVACY, mode: "write", conversationId: Number(api.conversationId),
            clearEpoch: details.clearEpoch, ...(writeReceipt ? { writeReceipt } : {}) } };
        },
      }),
      hook(GenerationTask, {
        afterResponse: (message, api, context) => stageTrainingInputs(message, api, context, getHealth, redact),
        afterTools: async (assistant, _results, api, context) => {
          const entry = await api.entry(assistant, context);
          const refs = entry?.model?.flatMap(message => message.role === "assistant" ? message.content.flatMap(block => {
            const ref = block.type === "toolCall" && block.name === TOOL_NAME && trainingReference(block.arguments);
            return ref ? [ref] : [];
          }) : []) ?? [];
          if (refs.length) await discardTrainingInputs(getHealth(), refs);
        },
        beforeRequest: async ({ messages }, api, context) => {
          if (getCurrentTools(messages).some(tool => tool.name === TOOL_NAME)) {
            const host = getHealth();
            if (!healthToolUnavailable(host)) await api.memo(offeredEpochMemo, host.getClearState().clearEpoch, context);
          }
          const start = healthToolTurnStart(messages);
          if (!messages.slice(start).some(message => message.role === "toolResult" && message.toolName === TOOL_NAME && !message.isError)) return;
          const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
          return { messages: messages.map((message, index) => {
            if (index < start || message.role !== "toolResult" || message.toolName !== TOOL_NAME || message.isError) return message;
            const receipt = message.details;
            if (!receipt || typeof receipt !== "object" || !("mode" in receipt) || receipt.mode !== "write" ||
                receipt.dataSource !== HEALTH_TOOL_PRIVACY.dataSource || receipt.conversationId !== Number(api.conversationId) || !isCount(receipt.clearEpoch)) return message;
            const saved = neutralReceipt(receipt.writeReceipt);
            if (!saved) return message;
            try {
              if (!allowed || isSettings) return { ...message, content: [] };
              const host = getHealth();
              const unavailable = healthToolUnavailable(host);
              if (unavailable) return { ...message, content: unavailable.output };
              if (host.getClearState().clearEpoch !== receipt.clearEpoch) return { ...message, content: healthDataCleared().output };
              return { ...message, content: [{ type: "text" as const, text: JSON.stringify(saved) }] };
            } catch {
              return { ...message, content: healthToolResult({ reason: "health_subsystem_degraded" }).output };
            }
          }) };
        },
      }),
    ],
  });
}
