import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
  AssistantEntry, defineExtension, defineTool, GenerationTask, hook, SystemEntry, ToolResultEntry, ToolTask, UserEntry,
  type EntryRecord, type HookApi, type ToolExecutionApi, type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { arr, compile, int, map, nullable, num, obj, oneOf, opt, str, unknown as anyValue, type Schema, type Static } from "@earendil-works/pi-schema";
import {
  AppleHealthProfilePatchRequestSchema, AppleHealthProfileRollbackRequestSchema, HealthTrainingLogCreateSchema,
  HealthTrainingLogUpdateSchema, HealthWorkoutFusionRequestSchema, TRAINING_CATEGORIES, TRAINING_EQUIPMENTS,
  TRAINING_INPUT_UNITS, TRAINING_LATERALITIES, TRAINING_MUSCLE_GROUPS, TRAINING_SET_TYPES, TRAINING_SOURCE_APPS,
  TRAINING_WORKOUT_LINK_ROLES, redactSensitiveText,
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
import { optBool, optEnum, toolObj } from "./core/tool-helpers.js";
import { isRecord } from "./core/validation.js";
import { isContextSyncEntry } from "./recent-work.js";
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
const nonempty = str({ minLength: 1 }), version = int({ minimum: 0 }), identifier = str({ minLength: 1, maxLength: 128 });
const localDate = str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }), localTime = str({ pattern: "^(?:[01]\\d|2[0-3]):[0-5]\\d$" });
const goalCat = oneOf(["fat_loss", "muscle_gain", "endurance", "sleep", "general_health", "rehab"]);
const goalStatus = oneOf(["active", "achieved", "paused"]), injuryStatus = oneOf(["active", "recovering", "resolved"]);
const goalSummary = str({ maxLength: 160 }), nonneg = num({ minimum: 0 }), effort = num({ minimum: 0, maximum: 10 });
const goalTargets = { target_metric: opt(nonempty), target_value: opt(num()), target_date: opt(localDate), updated_at: opt(version) };
const changes = <I, P>(item: Schema<I>, patch: Schema<P>) =>
  opt(obj({ add: opt(arr(item)), update: opt(arr(obj({ id: nonempty, patch }))), remove_ids: opt(arr(nonempty)) }));
const goal = obj({ id: nonempty, category: goalCat, summary: goalSummary, status: goalStatus, ...goalTargets });
const goalPatch = obj({ category: opt(goalCat), summary: opt(goalSummary), status: opt(goalStatus), ...goalTargets });
const injury = obj({ id: nonempty, body_part: nonempty, description: str(), contraindications: arr(nonempty), status: injuryStatus, noted_at: opt(localDate) });
const injuryPatch = obj({
  body_part: opt(nonempty), description: opt(str()), contraindications: opt(arr(nonempty)),
  status: opt(injuryStatus), noted_at: opt(localDate),
});
const note = obj({ id: nonempty, text: str(), updated_at: opt(version) }), notePatch = obj({ text: opt(str()), updated_at: opt(version) });
const trainingSet = obj({
  id: opt(identifier), set_index: opt(version), set_type: optEnum(TRAINING_SET_TYPES), completed: optBool(),
  weight_kg: opt(nullable(nonneg)), input_weight: opt(nullable(nonneg)), input_unit: optEnum(TRAINING_INPUT_UNITS),
  reps: opt(nullable(version)), duration_sec: opt(nullable(version)), distance_m: opt(nullable(nonneg)),
  rpe: opt(nullable(effort)), rir: opt(nullable(effort)),
});
const trainingExercise = obj({
  id: opt(identifier), order_index: opt(version), raw_name: str({ minLength: 1, maxLength: 200 }),
  canonical_name: opt(nullable(str({ minLength: 1, maxLength: 120 }))), muscle_group: opt(nullable(oneOf(TRAINING_MUSCLE_GROUPS))),
  equipment: opt(nullable(oneOf(TRAINING_EQUIPMENTS))), laterality: opt(nullable(oneOf(TRAINING_LATERALITIES))),
  superset_group: opt(nullable(str({ minLength: 1, maxLength: 32 }))), notes: opt(nullable(str({ maxLength: 1000 }))),
  sets: opt(arr(trainingSet, { maxItems: 200 })),
});
const syncFields = { local_date: opt(localDate), force: optBool() }, validSyncFields = compile(obj(syncFields)).check;

const parameters = toolObj({
  action: oneOf(WRITE_ACTIONS), expected_subjective_version: opt(version), target_version: opt(version),
  idempotency_key: opt(str({
    minLength: 1, maxLength: 128,
    description: "Optional key shared across calls. Supply local_date for log_training, or updated_at/noted_at for added profile items.",
  })),
  goals: changes(goal, goalPatch), injuries: changes(injury, injuryPatch), custom_notes: changes(note, notePatch),
  training_split: opt(nullable(str())), preferred_activities: opt(nullable(arr(nonempty))),
  sleep_preference: opt(nullable(obj({ target_bedtime: opt(localTime), target_wake_time: opt(localTime), target_duration_min: opt(nonneg) }))),
  diet_notes: opt(nullable(str())), ...syncFields,
  id: opt(identifier), session_id: opt(identifier), source: optEnum(TRAINING_SOURCE_APPS),
  external_id: opt(nullable(str({ minLength: 1, maxLength: 256 }))), timezone: opt(identifier), category: optEnum(TRAINING_CATEGORIES),
  start_ms: opt(nullable(version)), end_ms: opt(nullable(version)), duration_sec: opt(nullable(version)),
  title: opt(nullable(str({ maxLength: 200 }))), rpe: opt(nullable(effort)), notes: opt(nullable(str({ maxLength: 4000 }))),
  raw_meta: opt(nullable(map(anyValue()))), exercises: opt(arr(trainingExercise, { maxItems: 100 })),
  auto_fuse: optBool(), recompute_fusion: optBool(), workout_hk_uuid: opt(identifier),
  fusion_action: optEnum(["link", "unlink"] as const), role: optEnum(TRAINING_WORKOUT_LINK_ROLES),
});
type WriteArgs = Static<typeof parameters>;
const validArguments = compile(parameters).check;
type MutationOptions = { actor: "agent"; expectedClearEpoch: number; idempotencyKey?: string };
type TrainingMutation = { session: HealthTrainingSession; receipt: TrainingWriteReceipt & { linkedWorkoutCount?: number }; replayed: boolean };

interface HealthWritePort extends HealthToolAccessPort {
  updateProfile(request: AppleHealthProfilePatchRequest, options: MutationOptions): Promise<AppleHealthProfileMutationResult>;
  rollbackProfile(request: AppleHealthProfileRollbackRequest, options: MutationOptions): Promise<AppleHealthProfileMutationResult>;
  createTrainingSession(request: HealthTrainingLogCreate, options: MutationOptions): Promise<TrainingMutation>;
  updateTrainingSession(sessionId: string, patch: HealthTrainingLogUpdate, options: MutationOptions): Promise<TrainingMutation>;
  fuseWorkout(request: HealthWorkoutFusionRequest, options: MutationOptions): Promise<ManualWorkoutFusionResult>;
  syncXunji(options: { localDate?: string; force?: boolean; actor: "agent"; expectedClearEpoch: number }): Promise<{
    ok: boolean; skipped?: boolean; reason?: string; sessionCount?: number;
  }>;
  assertTrainingWrite(actor?: "agent"): void;
  store: Pick<AppleHealthStore, "executeIdempotentWrite" | "withWriteTransaction" | "withReadDb">;
}

const MAIN_CHAT_REQUIRED = "Health updates are available in the main chat.";
const USER_TURN_REQUIRED = "Updating health data requires a conversation turn initiated solely by the user.";
const BAD_WRITE = "The health request is invalid. Check the action and its required fields.";

function passiveSystemEntry(entry: EntryRecord): boolean {
  if (!SystemEntry.is(entry) || entry.byTaskId === undefined || entry.model?.length !== 1) return false;
  const m = entry.model[0];
  return m?.role === "system" && m.content === "" && (m.sections !== undefined || m.toolsAdded !== undefined || m.toolsRemoved !== undefined);
}

async function isPureUserTurn(api: Pick<HookApi, "entries">, context: Context): Promise<boolean> {
  let hasUser = false, cursor;
  for (;;) {
    const page = await api.entries({ order: "descending" }, 80, cursor, context);
    for (const entry of page.items) {
      if (isNonToolCallAssistantEntry(entry)) return hasUser;
      if (CoordinatorEventEntry.is(entry)) return false;
      if (UserEntry.is(entry) || KuloUserEntry.is(entry) || (VoiceTranscriptEntry.is(entry) && entry.data?.role === "user")) { hasUser = true; continue; }
      if (AssistantEntry.is(entry) || ToolResultEntry.is(entry) || MemoryContextEntry.is(entry)
        || MemoryContextRevocationEntry.is(entry) || isContextSyncEntry(entry) || passiveSystemEntry(entry)) continue;
      return false;
    }
    if (!page.next) return hasUser;
    cursor = page.next;
  }
}

const hasEntryReader = (api: ToolExecutionApi): api is ToolExecutionApi & Pick<HookApi, "entries"> => "entries" in api && typeof api.entries === "function";
const wireValue = (v: unknown): unknown => (Array.isArray(v) ? v.map(wireValue) : v && typeof v === "object" ? wireFields(v) : v);
const wireFields = (fields: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k.replace(/_([a-z])/g, (_, l: string) => l.toUpperCase()), k === "raw_meta" ? v : wireValue(v)]));

const SUMMARY_PART = /^(?:(?:added|updated|removed)_(?:goals|injuries|custom_notes)_\d+|updated_(?:profile|multiple_profile_fields|preferred_activities|training_split|sleep_preference|diet_notes)|rolled_back_to_v\d+)$/;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isReceiptId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 128 && redactSensitiveText(id) === id;
const SYNC_REASONS = new Set([
  "read_only", "disabled", "workouts_disallowed", "unconfigured",
  "reauth_required", "origin_mismatch", "throttled", "sync_unconfirmed",
]);
const neutralReason = (r: unknown) => (typeof r === "string" && SYNC_REASONS.has(r) ? r : undefined);
const isWriteDetails = (d: unknown, convId?: number): d is Record<string, unknown> & { clearEpoch: number } =>
  isRecord(d) && d.mode === "write" && d.dataSource === HEALTH_TOOL_PRIVACY.dataSource
  && isCount(d.clearEpoch) && (convId === undefined || d.conversationId === convId);

type ArgumentApi = Pick<ToolExecutionApi, "callId" | "conversationId" | "memo"> & Partial<Pick<ToolExecutionApi, "now">>;
async function mutationInput(args: WriteArgs, api: ArgumentApi, context: Context, validating = false) {
  const { action, idempotency_key, ...fields } = args, explicitKey = idempotency_key?.trim();
  if (idempotency_key !== undefined && !explicitKey && action !== "profile_update" && action !== "profile_rollback") return;
  if ([fields.id, fields.session_id, fields.workout_hk_uuid].some((id) => id !== undefined && !isReceiptId(id))) return;
  if (!explicitKey && !api.callId) return;
  const idempotencyKey = explicitKey || `toolcall:${Number(api.conversationId)}:${api.callId}`;
  if (action === "profile_rollback") {
    const p = AppleHealthProfileRollbackRequestSchema.safeParse({ ...wireFields(fields), idempotencyKey });
    return p.success ? { action, request: p.data } : undefined;
  }
  if (action === "sync_training") {
    if (!validSyncFields(fields) || (fields.local_date !== undefined && !HealthTrainingLogCreateSchema.shape.localDate.safeParse(fields.local_date).success)) return;
    return { action, request: { localDate: fields.local_date, force: fields.force ?? false }, idempotencyKey };
  }
  if (action === "log_training") {
    const timezone = fields.timezone ?? "UTC";
    if (!fields.local_date && !explicitKey) {
      if (!validating && typeof api.memo !== "function") return;
      let today: string;
      try { today = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(api.now?.() ?? Date.now()); }
      catch (err) { if (err instanceof RangeError) return; throw err; }
      fields.local_date = validating ? today : await api.memo("health_training_local_date", today, context);
    }
    const p = HealthTrainingLogCreateSchema.safeParse({ ...wireFields(fields), source: fields.source ?? "manual", timezone, idempotencyKey });
    return p.success ? { action, request: p.data } : undefined;
  }
  if (action === "update_training") {
    const p = HealthTrainingLogUpdateSchema.safeParse({ ...wireFields(fields), idempotencyKey });
    return p.success && p.data.sessionId ? { action, request: p.data, sessionId: p.data.sessionId } : undefined;
  }
  if (action === "fuse_workout") {
    const { fusion_action, ...rest } = fields;
    const p = HealthWorkoutFusionRequestSchema.safeParse({ ...wireFields(rest), action: fusion_action, idempotencyKey });
    return p.success ? { action, request: p.data } : undefined;
  }
  const { goals, custom_notes, injuries } = fields;
  if (goals?.add?.some((i) => i.updated_at === undefined) || custom_notes?.add?.some((i) => i.updated_at === undefined)
    || injuries?.add?.some((i) => i.noted_at === undefined)) {
    if (explicitKey) return;
    const now = api.now?.() ?? Date.now();
    const ts = typeof api.memo === "function" ? await api.memo("health_profile_field_timestamp", now, context) : now;
    const today = new Date(ts).toISOString().slice(0, 10);
    if (goals?.add) fields.goals = { ...goals, add: goals.add.map((i) => ({ ...i, updated_at: i.updated_at ?? ts })) };
    if (custom_notes?.add) fields.custom_notes = { ...custom_notes, add: custom_notes.add.map((i) => ({ ...i, updated_at: i.updated_at ?? ts })) };
    if (injuries?.add) fields.injuries = { ...injuries, add: injuries.add.map((i) => ({ ...i, noted_at: i.noted_at ?? today })) };
  }
  const p = AppleHealthProfilePatchRequestSchema.safeParse({ ...wireFields(fields), idempotencyKey });
  return p.success ? { action, request: p.data } : undefined;
}

function neutralReceipt(value: unknown) {
  if (!isRecord(value) || value.ok !== true || !isCount(value.updatedAt) || typeof value.replayed !== "boolean") return;
  if (value.action === "sync_training") {
    if (typeof value.synced !== "boolean" || typeof value.skipped !== "boolean" || !isCount(value.sessionCount)) return;
    const reason = neutralReason(value.reason);
    return {
      ok: true, action: value.action, synced: value.synced, skipped: value.skipped,
      sessionCount: value.sessionCount, updatedAt: value.updatedAt, replayed: value.replayed, ...(reason ? { reason } : {}),
    };
  }
  if (value.action === "log_training" || value.action === "update_training" || value.action === "fuse_workout") {
    if (!isReceiptId(value.sessionId) || !isReceiptId(value.canonicalSessionId)
      || !isCount(value.contentRevision) || value.contentRevision < 1 || !isCount(value.linkedWorkoutCount)) return;
    const base = {
      ok: true, action: value.action, sessionId: value.sessionId, canonicalSessionId: value.canonicalSessionId,
      contentRevision: value.contentRevision, updatedAt: value.updatedAt, replayed: value.replayed, linkedWorkoutCount: value.linkedWorkoutCount,
    };
    if (value.action === "fuse_workout") {
      return value.fusionAction === "link" || value.fusionAction === "unlink" ? { ...base, fusionAction: value.fusionAction } : undefined;
    }
    return { ...base, fused: value.linkedWorkoutCount > 0 };
  }
  if ((value.action !== "profile_update" && value.action !== "profile_rollback") || value.updatedBy !== "agent"
    || !isCount(value.subjectiveVersion) || (value.targetVersion !== undefined && !isCount(value.targetVersion))) return;
  const s = value.changeSummary;
  const changeSummary = typeof s === "string" && s.length <= 160 && s.split(",").every((p) => SUMMARY_PART.test(p)) ? s : "updated_profile";
  return {
    ok: true, action: value.action, subjectiveVersion: value.subjectiveVersion, updatedAt: value.updatedAt,
    updatedBy: "agent", changeSummary, replayed: value.replayed, ...(value.targetVersion === undefined ? {} : { targetVersion: value.targetVersion }),
  };
}

type SyncOutcome = { ok: true; action: "sync_training"; synced: boolean; skipped: boolean; sessionCount: number; updatedAt: number; reason?: string };
type StoredSyncOutcome = SyncOutcome | { error: XunjiConnectorError["code"] };
type WriteInput = NonNullable<Awaited<ReturnType<typeof mutationInput>>>;

async function syncTrainingOnce(host: HealthWritePort, input: Extract<WriteInput, { action: "sync_training" }>, opts: MutationOptions) {
  const { action, idempotencyKey, request } = input;
  host.assertTrainingWrite(opts.actor);
  const entry = await host.store.executeIdempotentWrite<StoredSyncOutcome>(
    { idempotencyKey, action, payload: request, expectedClearEpoch: opts.expectedClearEpoch },
    (_db, ctx) => {
      host.assertTrainingWrite(opts.actor);
      return { ok: true, action, synced: false, skipped: true, reason: "sync_unconfirmed", sessionCount: 0, updatedAt: ctx.now };
    },
  );
  if (entry.replayed) {
    if ("error" in entry.result) throw new XunjiConnectorError(entry.result.error);
    return { ...entry.result, replayed: true };
  }
  const finish = (outcome: StoredSyncOutcome) => host.store.withWriteTransaction((db) => {
    host.assertTrainingWrite(opts.actor);
    db.prepare("UPDATE health_write_receipts SET result_json=? WHERE idempotency_key=? AND action=?").run(JSON.stringify(outcome), idempotencyKey, action);
  }, { expectedClearEpoch: opts.expectedClearEpoch });
  let res: Awaited<ReturnType<HealthWritePort["syncXunji"]>>;
  try { res = await host.syncXunji({ ...request, actor: opts.actor, expectedClearEpoch: opts.expectedClearEpoch }); }
  catch (err) { if (err instanceof XunjiConnectorError) await finish({ error: err.code }); throw err; }
  const reason = neutralReason(res.reason);
  const receipt: SyncOutcome = {
    ok: true, action, synced: res.ok, skipped: res.skipped ?? false,
    sessionCount: res.sessionCount ?? 0, updatedAt: Date.now(), ...(reason ? { reason } : {}),
  };
  await finish(receipt);
  return { ...receipt, replayed: false };
}

async function executeMutation(host: HealthWritePort, input: WriteInput, opts: MutationOptions) {
  switch (input.action) {
    case "profile_update":
    case "profile_rollback": {
      const r = input.action === "profile_update" ? await host.updateProfile(input.request, opts) : await host.rollbackProfile(input.request, opts);
      return { ...r.receipt, replayed: r.replayed };
    }
    case "log_training":
    case "update_training": {
      try {
        const r = input.action === "log_training" ? await host.createTrainingSession(input.request, opts)
          : await host.updateTrainingSession(input.sessionId, input.request, opts);
        return { ...r.receipt, action: input.action, replayed: r.replayed, linkedWorkoutCount: r.receipt.linkedWorkoutCount ?? r.session.workoutLinks.length };
      } catch (err) {
        if (err instanceof HealthTrainingStoreError && err.body.error === "training_session_not_found" && err.body.replayed === true
          && isRecord(err.body.receipt) && isCount(err.body.receipt.linkedWorkoutCount)) return { ...err.body.receipt, action: input.action, replayed: true };
        throw err;
      }
    }
    case "fuse_workout": {
      const r = await host.fuseWorkout(input.request, opts);
      const rec: TrainingWriteReceipt & { linkedWorkoutCount?: number } = r.receipt;
      return {
        ...rec, action: input.action, replayed: r.replayed,
        fusionAction: r.action, linkedWorkoutCount: rec.linkedWorkoutCount ?? r.linkedWorkoutUuids.length,
      };
    }
    case "sync_training": return syncTrainingOnce(host, input, opts);
  }
}

const BAD_WRITE_CODES = new Set([
  "invalid_profile_patch", "invalid_profile_rollback", "invalid_training_session", "invalid_training_patch",
  "invalid_training_interval", "invalid_training_session_id", "invalid_training_write", "training_volume_out_of_range",
  "training_session_id_mismatch", "invalid_workout_fusion_request", "invalid_fusion_timestamp",
]);
const WRITE_ERROR_MESSAGES: Record<string, string> = {
  duplicate_profile_item_id: "The profile already contains this item.", profile_item_not_found: "The profile item to update no longer exists.",
  revision_expired: "The requested profile revision is no longer retained.", revision_not_found: "The requested profile revision does not exist.",
  idempotency_payload_mismatch: "This idempotency key was already used for a different request.",
  training_session_not_found: "The training session no longer exists.", workout_not_found: "The workout no longer exists.",
  duplicate_training_id: "A training record already uses that ID.", health_agent_access_disabled: "AI access to health data is disabled.",
  health_unavailable: "The Hub cannot currently modify health data.", health_clear_in_progress: "Health data is being cleared.",
};

function writeError(error: unknown) {
  if (error instanceof AppleHealthProfileError && error.body.error === "profile_version_conflict") {
    return healthToolResult({
      reason: error.body.error, currentSubjectiveVersion: error.body.currentSubjectiveVersion,
      message: "Health profile changed concurrently. Re-read with kulo_apple_health(action='profile_get') before retrying.",
    }, true);
  }
  if (error instanceof XunjiConnectorError) {
    const safe = new XunjiConnectorError(error.code);
    if (safe.message) return healthToolResult({ reason: safe.code, message: safe.message }, true);
  }
  if (
    error instanceof AppleHealthProfileError || error instanceof HealthTrainingStoreError
    || error instanceof WorkoutFusionError || error instanceof AppleHealthStoreError
  ) {
    const reason = error.body.error;
    if (reason === "clear_epoch_mismatch") return { ...healthDataCleared(), isError: true };
    const message = BAD_WRITE_CODES.has(reason) ? BAD_WRITE : WRITE_ERROR_MESSAGES[reason];
    if (message) return healthToolResult({ reason, message }, true);
  }
  return healthToolResult({ reason: "health_write_failed", message: "The Hub could not complete the health update." }, true);
}

const PRIVATE_INPUT_ACTION = "training_tool_input", PRIVATE_INPUT_REF = /^training-input:[0-9a-f-]{36}$/;
const PRIVATE_INPUT_TTL = 86_400_000, OFFERED_EPOCH_MEMO = "health_training_offered_epoch";
const isTrainingAction = (v: unknown): v is Exclude<WriteArgs["action"], "profile_update" | "profile_rollback"> =>
  v === "log_training" || v === "update_training" || v === "fuse_workout" || v === "sync_training";
const trainingRef = (args: Record<string, unknown>) =>
  isTrainingAction(args.action) && Object.keys(args).length === 2
  && typeof args.idempotency_key === "string" && PRIVATE_INPUT_REF.test(args.idempotency_key) ? args.idempotency_key : undefined;

async function stageTrainingInputs(message: AssistantMessage, api: HookApi, context: Context, getHealth: () => HealthWritePort, redact: (text: string) => string) {
  let hasPrivateCall = false;
  const candidates = message.content.flatMap((block) => {
    if (block.type !== "toolCall" || block.name !== TOOL_NAME) return [];
    const original = block.arguments, action = original.action;
    if (action === "profile_update" || action === "profile_rollback") return [];
    hasPrivateCall = true;
    const ref = `training-input:${randomUUID()}`;
    block.arguments = isTrainingAction(action) ? { action, idempotency_key: ref } : {};
    Reflect.deleteProperty(block, "nativeContent"); Reflect.deleteProperty(block, "kuloNativeContent");
    if (block.argumentsError !== undefined) { block.argumentsError = BAD_WRITE; return []; }
    return isTrainingAction(action) ? [{ original, action, ref, callId: block.id }] : [];
  });
  if (!hasPrivateCall) return;
  Reflect.deleteProperty(message, "nativeContent"); Reflect.deleteProperty(message, "kuloNativeContent");
  delete message.diagnostics;
  if (message.errorMessage) message.errorMessage = BAD_WRITE;
  if (!candidates.length || message.stopReason !== "toolUse") return;
  const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
  if (!allowed || isSettings || !(await isPureUserTurn(api, context))) return;
  const clearEpoch = await api.memo<number>(OFFERED_EPOCH_MEMO, context);
  if (!isCount(clearEpoch)) return;
  const host = getHealth();
  try {
    host.assertTrainingWrite("agent");
    const inputs: Array<{ action: string; ref: string; callId: string; json: string }> = [];
    for (const { original, action, ref, callId } of candidates) {
      const args = redactCredentialData(original, redact);
      if (validArguments(args) && (await mutationInput(args, { conversationId: api.conversationId, callId, memo: api.memo.bind(api) }, context, true))) {
        inputs.push({ action, ref, callId, json: JSON.stringify(args) });
      }
    }
    if (!inputs.length) return;
    await host.store.withWriteTransaction((db, { now }) => {
      host.assertTrainingWrite("agent");
      db.exec(`CREATE TABLE IF NOT EXISTS health_training_tool_inputs (
        ref TEXT PRIMARY KEY REFERENCES health_write_receipts(idempotency_key) ON DELETE CASCADE,
        conversation_id INTEGER NOT NULL, call_id TEXT NOT NULL, action TEXT NOT NULL, clear_epoch INTEGER NOT NULL, payload_json TEXT NOT NULL
      ) WITHOUT ROWID`);
      db.prepare("DELETE FROM health_write_receipts WHERE action=? AND created_at<?").run(PRIVATE_INPUT_ACTION, now - PRIVATE_INPUT_TTL);
      const parent = db.prepare("INSERT INTO health_write_receipts(idempotency_key,action,payload_hash,result_json,created_at) VALUES(?,?,?,'{}',?)");
      const save = db.prepare("INSERT INTO health_training_tool_inputs(ref,conversation_id,call_id,action,clear_epoch,payload_json) VALUES(?,?,?,?,?,?)");
      for (const { ref, action, callId, json } of inputs) {
        parent.run(ref, PRIVATE_INPUT_ACTION, createHash("sha256").update(json).digest("hex"), now);
        save.run(ref, Number(api.conversationId), callId, action, clearEpoch, json);
      }
    }, { expectedClearEpoch: clearEpoch });
  } catch (err) { if (!(err instanceof AppleHealthStoreError)) console.warn("[AppleHealth] Private training tool input could not be saved."); }
}

function resolveTrainingInput(host: HealthWritePort, args: WriteArgs, api: ToolExecutionApi, clearEpoch: number) {
  const ref = trainingRef(args);
  if (!ref) return args;
  host.assertTrainingWrite("agent");
  return host.store.withReadDb((db) => {
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='health_training_tool_inputs'").get()) return;
    const row = db.prepare(`SELECT i.payload_json FROM health_training_tool_inputs i JOIN health_write_receipts r ON r.idempotency_key=i.ref
      WHERE i.ref=? AND i.conversation_id=? AND i.call_id=? AND i.action=? AND i.clear_epoch=? AND r.created_at>=?`)
      .get(ref, Number(api.conversationId), api.callId, args.action, clearEpoch, Date.now() - PRIVATE_INPUT_TTL);
    if (!row) return;
    const orig: unknown = JSON.parse(String(row.payload_json));
    return validArguments(orig) && orig.action === args.action ? orig : undefined;
  });
}

async function discardTrainingInputs(host: HealthWritePort, refs: string[]) {
  try {
    const keys = JSON.stringify(refs);
    const hasPending = host.store.withReadDb((db, v) =>
      v >= 2 && db?.prepare(
        "SELECT 1 FROM health_write_receipts WHERE action=? AND idempotency_key IN (SELECT value FROM json_each(?)) LIMIT 1",
      ).get(PRIVATE_INPUT_ACTION, keys),
    );
    if (!hasPending) return;
    host.assertTrainingWrite();
    await host.store.withWriteTransaction((db) => {
      host.assertTrainingWrite();
      db.prepare("DELETE FROM health_write_receipts WHERE action=? AND idempotency_key IN (SELECT value FROM json_each(?))").run(PRIVATE_INPUT_ACTION, keys);
    });
  } catch (err) { if (!(err instanceof AppleHealthStoreError)) console.warn("[AppleHealth] Private training tool input cleanup deferred."); }
}

export function createHealthWriteToolsExtension(getHealth: () => HealthWritePort, redact: (text: string) => string = redactSensitiveText) {
  return defineExtension({
    name: "kulo-health-write",
    tools: [defineTool({
      name: TOOL_NAME, parameters, replay: "unsafe", deferred: true, outputLimits: HEALTH_TOOL_LIMITS,
      description: [
        "Maintain the user's private health profile and training logs in a user-initiated chat.",
        "Use expected_subjective_version from profile_get for profile updates, target_version for rollbacks.",
        "Log exercises and sets, edit a session, link or unlink a workout, or sync Xunji. 健康档案 目标 伤病 禁忌 习惯 训练记录 动作 组数 重量 训记",
      ].join(" "),
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
        if (!allowed || isSettings) return healthToolResult({ reason: "main_chat_required", message: MAIN_CHAT_REQUIRED }, true);
        if (hasEntryReader(api) && !(await isPureUserTurn(api, context))) {
          return healthToolResult({ reason: "user_turn_required", message: USER_TURN_REQUIRED }, true);
        }
        if (!validArguments(args)) return healthToolResult({ reason: "invalid_health_write", message: BAD_WRITE }, true);
        try {
          const host = getHealth(), unavailable = healthToolUnavailable(host);
          if (unavailable) return { ...unavailable, isError: true };
          const { clearEpoch } = host.getClearState();
          const original = resolveTrainingInput(host, args, api, clearEpoch);
          const input = original && (await mutationInput(original, api, context));
          if (!input) return healthToolResult({ reason: "invalid_health_write", message: BAD_WRITE }, true);
          const idempotencyKey = input.action === "sync_training" ? input.idempotencyKey : input.request.idempotencyKey;
          const writeReceipt = neutralReceipt(await executeMutation(host, input, { actor: "agent", expectedClearEpoch: clearEpoch, idempotencyKey }));
          if (!writeReceipt) throw new Error("Invalid health write receipt");
          return { ...healthToolResult(writeReceipt), details: { ...HEALTH_TOOL_PRIVACY, mode: "write", clearEpoch, writeReceipt } };
        } catch (err) { return writeError(err); }
      },
    })],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (call.name !== TOOL_NAME) return;
          const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
          if (!allowed || isSettings) return { block: MAIN_CHAT_REQUIRED };
          if (!(await isPureUserTurn(api, context))) return { block: USER_TURN_REQUIRED };
        },
        afterTool: (call, reply, api) => {
          if (call.name !== TOOL_NAME) return;
          if (reply.isError) {
            return reply.diagnostics?.length
              ? {
                isError: true, output: [],
                diagnostics: reply.diagnostics.map(({ code, severity }) => ({
                  code, severity, message: code === "blocked" ? USER_TURN_REQUIRED : BAD_WRITE,
                })),
              }
              : undefined;
          }
          const d = reply.details;
          if (!isWriteDetails(d)) return;
          const writeReceipt = neutralReceipt(d.writeReceipt);
          return {
            output: [],
            details: {
              ...HEALTH_TOOL_PRIVACY, mode: "write", conversationId: Number(api.conversationId),
              clearEpoch: d.clearEpoch, ...(writeReceipt ? { writeReceipt } : {}),
            },
          };
        },
      }),
      hook(GenerationTask, {
        afterResponse: (message, api, context) => stageTrainingInputs(message, api, context, getHealth, redact),
        afterTools: async (assistant, _results, api, context) => {
          const entry = await api.entry(assistant, context);
          const refs = entry?.model?.flatMap((m) => (m.role === "assistant" ? m.content.flatMap((b) => {
            const ref = b.type === "toolCall" && b.name === TOOL_NAME && trainingRef(b.arguments);
            return ref ? [ref] : [];
          }) : [])) ?? [];
          if (refs.length) await discardTrainingInputs(getHealth(), refs);
        },
        beforeRequest: async ({ messages }, api, context) => {
          if (getCurrentTools(messages).some((t) => t.name === TOOL_NAME)) {
            const host = getHealth();
            if (!healthToolUnavailable(host)) await api.memo(OFFERED_EPOCH_MEMO, host.getClearState().clearEpoch, context);
          }
          const start = healthToolTurnStart(messages);
          if (!messages.slice(start).some((m) => m.role === "toolResult" && m.toolName === TOOL_NAME && !m.isError)) return;
          const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
          return {
            messages: messages.map((msg, i) => {
              if (i < start || msg.role !== "toolResult" || msg.toolName !== TOOL_NAME || msg.isError) return msg;
              const r = msg.details;
              if (!isWriteDetails(r, Number(api.conversationId))) return msg;
              const saved = neutralReceipt(r.writeReceipt);
              if (!saved) return msg;
              try {
                if (!allowed || isSettings) return { ...msg, content: [] };
                const host = getHealth(), unavailable = healthToolUnavailable(host);
                if (unavailable) return { ...msg, content: unavailable.output };
                if (host.getClearState().clearEpoch !== r.clearEpoch) return { ...msg, content: healthDataCleared().output };
                return { ...msg, content: [{ type: "text" as const, text: JSON.stringify(saved) }] };
              } catch { return { ...msg, content: healthToolResult({ reason: "health_subsystem_degraded" }).output }; }
            }),
          };
        },
      }),
    ],
  });
}
