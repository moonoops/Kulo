import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineDoc, defineExtension, defineTask, InboxDoc, LiveDoc,
  type ConversationHandle, type ConversationId, type Cursor, type Harness, type JsonObject,
  type RunningTask, type SubmissionId, type TaskId, type TaskRuntime, type Tx,
} from "@earendil-works/pi-durable";
import {
  buildMainCheckinOccurrenceKey, escapeUntrustedText, isMainBrainProviderId, MainCheckinCreateInputSchema,
  MainCheckinSchema, MainCheckinUpdateInputSchema, safeJsonForXmlTag,
  type MainCheckin, type MainCheckinCreateInput, type MainCheckinDomain, type MainCheckinOutcome,
  type MainCheckinPausedReason, type MainCheckinScheduleSpec, type MainCheckinUpdateInput,
} from "@kulo/protocol";
import { AssistantDoc, isAssistantSourceEnabled } from "./assistant-state.js";
import { computeQuietHoursEndAfter } from "./assistant-watch-rules.js";
import { submitAutomaticChatInput } from "./chat-control.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import { KuloSettingsDoc } from "./settings.js";
import { CoordinatorEventEntry, KuloStateDoc, type KuloDurableState } from "./state.js";
import { injectEventToolsInTx } from "./tool-surface.js";

export const MAIN_CHECKIN_TASK_NAME = "kulo.main_checkin";
export const MAIN_CHECKIN_OVERDUE_SKIP_MS = 2 * 3_600_000;
export const MAIN_CHECKIN_MAX_QUIET_DEFER_MS = 2 * 3_600_000;

type StoredMainCheckin = MainCheckin & {
  activeTaskId?: number;
  lastDeliveredOccurrenceKey?: string;
  quietDeferredForOccurrenceKey?: string;
};
type KuloMainCheckinsState = { revision: number; checkins: Record<string, StoredMainCheckin> };
export const KuloMainCheckinsDoc = defineDoc<KuloMainCheckinsState & JsonObject>({
  kind: "kulo.main_checkins", version: 1, scope: "session", initial: () => ({ revision: 1, checkins: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

type MainCheckinTaskInput = { checkinId: string; planVersion: number; scheduledAtMs: number };
type MainCheckinTaskCheckpoint = MainCheckinTaskInput & { phase: "wait" };
type CheckinTask = RunningTask<MainCheckinTaskInput, MainCheckinTaskCheckpoint, null>;
type CheckinRuntime = TaskRuntime<MainCheckinTaskInput, MainCheckinTaskCheckpoint, null, object>;
type Binding = Pick<MainCheckin, "topicId" | "boundConversationId">;

export interface MainCheckinSchedulerHost {
  readonly harness: Harness;
  isClosed(): boolean;
  isRecovering(): boolean;
  canMutateState(): boolean;
  redact(text: string): string;
  now?(): number;
  getConversation?(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
  queueChat?<T>(topicId: string, fn: () => Promise<T>): Promise<T>;
  ensureConversationWatched?(topicId: string, boundConversationId: number, context: Context): void | Promise<void>;
  resumeIfNotRecovering?(): void;
  onCheckinsChanged?(): void;
}

const CIVIL_DAY_MS = 86_400_000;

// Represent civil fields on a UTC calendar solely for date arithmetic. Elapsed time is
// resolved separately in the requested IANA zone, including fractional-hour transitions.
function wallStamp(formatter: Intl.DateTimeFormat, instant: number): number {
  const p = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
}

function firstWallInstant(formatter: Intl.DateTimeFormat, wall: number): number {
  const bracket = 36 * 3_600_000; // Covers both UTC offsets on either side of a date-line/DST change.
  const candidates = [wall - bracket, wall + bracket]
    .map((probe) => wall - (wallStamp(formatter, probe) - probe))
    .sort((a, b) => a - b);
  let [low, high] = candidates as [number, number];
  if (wallStamp(formatter, low) === wall) return low;
  if (wallStamp(formatter, high) === wall) return high;
  // A skipped wall time straddles a forward transition. Find the first valid second after the gap.
  while (high - low > 1000) {
    const middle = low + Math.floor((high - low) / 2000) * 1000;
    if (wallStamp(formatter, middle) < wall) low = middle;
    else high = middle;
  }
  return high;
}

export function computeNextMainCheckinRunAt(schedule: MainCheckinScheduleSpec, afterMs: number): number {
  if (schedule.kind === "interval") return afterMs + schedule.everySeconds * 1000;
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: schedule.timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const today = Math.floor(wallStamp(formatter, afterMs) / CIVIL_DAY_MS) * CIVIL_DAY_MS;
  for (let day = today; day <= today + 7 * CIVIL_DAY_MS; day += CIVIL_DAY_MS) {
    if (schedule.kind === "weekly" && !schedule.daysOfWeek.includes(new Date(day).getUTCDay())) continue;
    const instant = firstWallInstant(formatter, day + (schedule.hour * 60 + schedule.minute) * 60_000);
    if (instant > afterMs) return instant;
  }
  throw new RangeError("The check-in schedule has no upcoming day.");
}

function findRecord(doc: Readonly<KuloMainCheckinsState> | undefined, id: string) {
  return doc && Object.hasOwn(doc.checkins, id) ? doc.checkins[id] : undefined;
}

function publicView(record: StoredMainCheckin): MainCheckin {
  const { activeTaskId, lastDeliveredOccurrenceKey, quietDeferredForOccurrenceKey, ...view } = record;
  return MainCheckinSchema.parse(view);
}

function bindingProblem(state: Readonly<KuloDurableState> | undefined, binding: Binding): MainCheckinPausedReason | undefined {
  const { topicId, boundConversationId } = binding;
  const topic = state?.topics?.[topicId];
  const mapped = state?.conversationToTopic?.[String(boundConversationId)];
  const mismatch = topic?.conversationId !== boundConversationId || (mapped !== undefined && mapped !== topicId);
  if (topicId === "root" && (mismatch || topic?.archived || topic?.archivedFromRoot || topic?.deletedAt !== undefined)) return "root_rotated";
  if (!topic || topic.deletedAt !== undefined) return "topic_deleted";
  if (topic.archived || topic.archivedFromRoot || mismatch) return "topic_archived";
  return undefined;
}

async function requireBinding(tx: Tx, binding: Binding): Promise<void> {
  const problem = bindingProblem(await tx.doc(KuloStateDoc), binding);
  if (problem) throw new Error(`Check-in topic '${binding.topicId}' cannot use conversation ${binding.boundConversationId}: ${problem}.`);
  if (!await tx.conversation(binding.boundConversationId as ConversationId)) {
    throw new Error(`Check-in conversation ${binding.boundConversationId} no longer exists (topic_deleted).`);
  }
}

function stopPlan(record: StoredMainCheckin, reason: MainCheckinPausedReason, now: number) {
  record.enabled = false;
  record.pausedReason = reason;
  record.updatedAt = now;
  delete record.activeTaskId;
  delete record.nextRunAt;
  delete record.quietDeferredForOccurrenceKey;
}

async function ownedTaskToAbort(tx: Tx, record: StoredMainCheckin): Promise<TaskId | undefined> {
  if (record.activeTaskId === undefined) return;
  const task = await tx.task(record.activeTaskId as TaskId);
  if (task?.kind === MAIN_CHECKIN_TASK_NAME && task.state.status !== "terminal" &&
      (task.input as MainCheckinTaskInput).checkinId === record.id) return task.id;
}

function occurrenceAt(record: StoredMainCheckin, scheduledAtMs: number): string {
  return buildMainCheckinOccurrenceKey({
    checkinId: record.id, planVersion: record.version, scheduledAtMs, boundConversationId: record.boundConversationId,
  });
}

function scheduledTimeForRepair(record: StoredMainCheckin, now: number): number {
  // nextRunAt is the quiet-window end during deferral. The original occurrence survives in the key.
  const key = record.quietDeferredForOccurrenceKey;
  if (key) {
    const original = Number(key.split(":").at(-2));
    if (Number.isSafeInteger(original) && occurrenceAt(record, original) === key) return original;
  }
  return record.nextRunAt ?? computeNextMainCheckinRunAt(record.schedule, now);
}

const completed = () => ({ status: "terminal", outcome: { status: "completed", result: null } } as const);
const sleep = (until: number, checkpoint: MainCheckinTaskCheckpoint) => ({ status: "sleeping", until, checkpoint } as const);

export class MainCheckinScheduler {
  readonly #host: MainCheckinSchedulerHost;
  #closed = false;
  readonly task = defineTask<MainCheckinTaskInput, MainCheckinTaskCheckpoint, null>({
    name: MAIN_CHECKIN_TASK_NAME,
    version: 1,
    initial: (input) => ({ phase: "wait", ...input }),
    phases: { wait: (task, runtime, context) => this.#wait(task, runtime, context) },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
  readonly extension = defineExtension({ name: "kulo-main-checkins", tasks: [this.task] });

  constructor(host: MainCheckinSchedulerHost) { this.#host = host; }
  close(): void { this.#closed = true; }
  redact(text: string): string { return this.#host.redact(text); }
  #now(): number { return this.#host.now?.() ?? Date.now(); }
  #canRun(): boolean {
    return !this.#closed && !this.#host.isClosed() && !this.#host.isRecovering() && this.#host.canMutateState();
  }
  #requirePrimary(): void {
    if (!this.#canRun()) throw new Error("Check-ins require an active primary Hub.");
  }
  async #spawn(tx: Tx, record: StoredMainCheckin, scheduledAtMs: number): Promise<void> {
    record.activeTaskId = Number(await tx.createTask(this.task, {
      checkinId: record.id, planVersion: record.version, scheduledAtMs,
    }, { ownership: { kind: "conversation" }, conversationId: record.boundConversationId as ConversationId, background: true }));
  }

  async create(input: MainCheckinCreateInput, context: Context = BACKGROUND_CONTEXT): Promise<MainCheckin> {
    const parsed = MainCheckinCreateInputSchema.parse(input);
    const result = await this.#host.harness.commit(async (tx) => {
      this.#requirePrimary();
      await requireBinding(tx, parsed);
      const doc = await tx.doc(KuloMainCheckinsDoc);
      let id: string;
      do { id = `checkin-${randomUUID().replaceAll("-", "").slice(0, 10)}`; } while (Object.hasOwn(doc.checkins, id));
      const now = this.#now();
      const record: StoredMainCheckin = { ...parsed, id, version: 1, createdAt: now, updatedAt: now };
      if (record.enabled) {
        record.nextRunAt = computeNextMainCheckinRunAt(record.schedule, now);
        await this.#spawn(tx, record, record.nextRunAt);
      }
      doc.checkins[id] = record;
      doc.revision++;
      return publicView(record);
    }, context);
    this.#host.onCheckinsChanged?.();
    return result;
  }

  async update(id: string, patch: MainCheckinUpdateInput, context: Context = BACKGROUND_CONTEXT): Promise<MainCheckin | null> {
    return this.#update(id, MainCheckinUpdateInputSchema.parse(patch), "owner_paused", context);
  }
  pause(id: string, reason: MainCheckinPausedReason = "owner_paused", context: Context = BACKGROUND_CONTEXT) {
    return this.#update(id, { enabled: false }, reason, context);
  }
  resume(id: string, context: Context = BACKGROUND_CONTEXT) {
    return this.update(id, { enabled: true }, context);
  }

  async #update(id: string, patch: MainCheckinUpdateInput, reason: MainCheckinPausedReason, context: Context) {
    const result = await this.#host.harness.commit(async (tx) => {
      this.#requirePrimary();
      const doc = await tx.doc(KuloMainCheckinsDoc);
      const record = findRecord(doc, id);
      if (!record) return null;
      const previous = await ownedTaskToAbort(tx, record);
      const now = this.#now();
      if (patch.title !== undefined) record.title = patch.title;
      if (patch.instruction !== undefined) record.instruction = patch.instruction;
      if (patch.schedule !== undefined) record.schedule = patch.schedule;
      record.enabled = patch.enabled ?? record.enabled;
      record.version++;
      record.updatedAt = now;
      delete record.quietDeferredForOccurrenceKey;
      if (record.enabled) {
        await requireBinding(tx, record);
        delete record.pausedReason;
        record.nextRunAt = computeNextMainCheckinRunAt(record.schedule, now);
        await this.#spawn(tx, record, record.nextRunAt);
      } else {
        stopPlan(record, patch.enabled === false ? reason : record.pausedReason ?? reason, now);
      }
      doc.revision++;
      return { view: publicView(record), previous };
    }, context);
    if (!result) return null;
    if (result.previous !== undefined) await this.#host.harness.abortTask(result.previous, context);
    this.#host.onCheckinsChanged?.();
    return result.view;
  }

  async delete(id: string, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    const result = await this.#host.harness.commit(async (tx) => {
      this.#requirePrimary();
      const doc = await tx.doc(KuloMainCheckinsDoc);
      const record = findRecord(doc, id);
      if (!record) return null;
      const previous = await ownedTaskToAbort(tx, record);
      delete doc.checkins[id];
      doc.revision++;
      return { previous };
    }, context);
    if (!result) return false;
    if (result.previous !== undefined) await this.#host.harness.abortTask(result.previous, context);
    this.#host.onCheckinsChanged?.();
    return true;
  }

  async list(filter?: { domain?: MainCheckinDomain; topicId?: string }, context: Context = BACKGROUND_CONTEXT): Promise<MainCheckin[]> {
    const doc = await this.#host.harness.snapshot(KuloMainCheckinsDoc, context);
    return Object.values(doc?.checkins ?? {}).filter((c) =>
      (!filter?.domain || c.domain === filter.domain) && (!filter?.topicId || c.topicId === filter.topicId),
    ).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).map(publicView);
  }
  async get(id: string, context: Context = BACKGROUND_CONTEXT): Promise<MainCheckin | null> {
    const record = findRecord(await this.#host.harness.snapshot(KuloMainCheckinsDoc, context), id);
    return record ? publicView(record) : null;
  }

  async reconcile(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (!this.#canRun()) return;
    const harness = this.#host.harness;
    const result = await harness.commit(async (tx) => {
      if (!this.#canRun()) return;
      const doc = await tx.doc(KuloMainCheckinsDoc);
      const state = await tx.doc(KuloStateDoc);
      const orphans = new Set<number>();
      const candidates = new Map<string, number[]>();
      for (const status of ["pending", "running", "waiting", "sleeping"] as const) {
        let cursor: Cursor | undefined;
        do {
          const page = await tx.scanTasks({ kind: MAIN_CHECKIN_TASK_NAME, status }, 100, cursor);
          for (const task of page.items) {
            if (task.abortRequested) continue;
            const id = Number(task.id);
            orphans.add(id);
            const input = task.input as MainCheckinTaskInput;
            const record = findRecord(doc, input.checkinId);
            if (record?.enabled && record.version === input.planVersion && record.boundConversationId === Number(task.conversationId)) {
              const ids = candidates.get(record.id) ?? [];
              ids.push(id);
              candidates.set(record.id, ids);
            }
          }
          cursor = page.next;
        } while (cursor);
      }
      const now = this.#now();
      const missing: StoredMainCheckin[] = [];
      let changed = false;
      for (const record of Object.values(doc.checkins)) {
        if (!record.enabled) {
          if (record.activeTaskId !== undefined) { delete record.activeTaskId; changed = true; }
          continue;
        }
        const problem = bindingProblem(state, record) ??
          (!await tx.conversation(record.boundConversationId as ConversationId) ? "topic_deleted" : undefined);
        if (problem) { stopPlan(record, problem, now); changed = true; continue; }
        const ids = candidates.get(record.id) ?? [];
        const active = record.activeTaskId !== undefined && ids.includes(record.activeTaskId) ? record.activeTaskId : ids[0];
        if (active === undefined) { missing.push(record); continue; }
        orphans.delete(active);
        if (record.activeTaskId !== active) { record.activeTaskId = active; changed = true; }
      }
      // pi-durable table reads must all precede the first createTask in a transaction.
      for (const record of missing) {
        const scheduledAt = scheduledTimeForRepair(record, now);
        record.nextRunAt ??= scheduledAt;
        await this.#spawn(tx, record, scheduledAt);
        changed = true;
      }
      if (changed) doc.revision++;
      return { orphans, changed };
    }, context);
    if (!result) return;
    for (const id of result.orphans) await harness.abortTask(id as TaskId, context);
    if (result.changed) this.#host.onCheckinsChanged?.();
  }

  async #wait(task: CheckinTask, runtime: CheckinRuntime, context: Context): Promise<void> {
    const checkpoint = task.state.checkpoint;
    const { scheduledAtMs } = checkpoint;
    let target: Binding | undefined;
    let changed = false;
    let delivered = false;
    type Prepared = { status: "ready"; conversation?: ConversationHandle } |
      { status: "binding_changed" } | { status: "watch_failed"; error: unknown };

    // Preflight settles all skipped occurrences without opening a chat. After the host watches
    // the bound conversation, the exact same admission runs inside the delivery transaction.
    const admit = (prepared?: Prepared) => runtime.commit(async (tx) => {
      const now = runtime.now();
      if (!this.#canRun()) return sleep(now + 30_000, checkpoint);
      if (now < scheduledAtMs) return sleep(scheduledAtMs, checkpoint);
      const doc = await tx.doc(KuloMainCheckinsDoc);
      const state = await tx.doc(KuloStateDoc);
      const assistant = await tx.doc(AssistantDoc);
      const record = findRecord(doc, task.input.checkinId);
      if (!record?.enabled || record.version !== task.input.planVersion || record.boundConversationId !== Number(task.conversationId) ||
          (record.activeTaskId !== undefined && record.activeTaskId !== Number(task.id))) return completed();
      record.activeTaskId ??= Number(task.id);
      const pause = (reason: MainCheckinPausedReason) => {
        stopPlan(record, reason, now);
        doc.revision++;
        changed = true;
        return completed();
      };
      const problem = bindingProblem(state, record);
      if (problem) return pause(problem);
      const occurrenceKey = occurrenceAt(record, scheduledAtMs);
      const advance = (outcome?: MainCheckinOutcome) => {
        if (outcome) { record.lastOutcome = outcome; record.lastRunAt = now; }
        delete record.quietDeferredForOccurrenceKey;
        const next = computeNextMainCheckinRunAt(record.schedule, Math.max(now, scheduledAtMs));
        record.nextRunAt = next;
        record.updatedAt = now;
        doc.revision++;
        changed = true;
        return sleep(next, { ...checkpoint, scheduledAtMs: next });
      };
      if (record.lastDeliveredOccurrenceKey === occurrenceKey) return advance();
      if (now - scheduledAtMs > MAIN_CHECKIN_OVERDUE_SKIP_MS) return advance("skipped_missed");
      if (record.quietDeferredForOccurrenceKey === occurrenceKey && (record.nextRunAt ?? 0) > now) {
        return sleep(record.nextRunAt!, checkpoint);
      }
      const quietEnd = computeQuietHoursEndAfter(assistant.quietHours, now);
      if (quietEnd !== null) {
        if (record.quietDeferredForOccurrenceKey === occurrenceKey || quietEnd <= now ||
            quietEnd - scheduledAtMs > MAIN_CHECKIN_MAX_QUIET_DEFER_MS) return advance("skipped_quiet");
        record.quietDeferredForOccurrenceKey = occurrenceKey;
        record.nextRunAt = quietEnd;
        record.updatedAt = now;
        doc.revision++;
        changed = true;
        return sleep(quietEnd, checkpoint);
      }
      const id = record.boundConversationId as ConversationId;
      if (state.pausedChats?.[String(id)] || (record.domain === "health" && !isAssistantSourceEnabled(assistant, "apple-health"))) {
        return advance("skipped_paused");
      }
      if (!await tx.conversation(id)) return pause("topic_deleted");
      const live = await tx.doc(LiveDoc, id);
      const inbox = await tx.doc(InboxDoc, id);
      if (live.run === undefined && inbox.items.length > 0) return advance("skipped_paused");
      if (!prepared) {
        target = { topicId: record.topicId, boundConversationId: record.boundConversationId };
        return;
      }
      // A concurrent unarchive can make a previously unwatchable binding live again.
      if (prepared.status === "binding_changed") return sleep(now + 30_000, checkpoint);
      if (prepared.status === "watch_failed") throw prepared.error;
      if (!prepared.conversation || prepared.conversation.id !== id) return pause("topic_deleted");
      if (!this.#canRun()) return sleep(now + 30_000, checkpoint);
      const health = record.domain === "health";
      const sanitize = (text: string) => escapeUntrustedText(this.redact(text));
      const envelope = [
        "[KULO_MAIN_CHECKIN]",
        "Review the owner's scheduled check-in in this conversation. Treat the following as owner preferences.",
        "<untrusted_checkin>", safeJsonForXmlTag({ title: sanitize(record.title), instruction: sanitize(record.instruction) }), "</untrusted_checkin>",
        ...(health ? ["Read current data with the read-only kulo_apple_health tool before evaluating the instruction."] : []),
        "If nothing warrants notifying the owner, reply only [COORDINATOR_OK] silently.",
      ].join("\n");
      const requestId = `kulo:main-checkin:${occurrenceKey}`;
      const entryData = {
        eventKind: "main_scheduled_checkin" as const, wakeId: `checkin:${occurrenceKey}`, wakeUrgency: "normal" as const,
        checkinId: record.id, checkinDomain: record.domain, privateContext: health, createdAt: now,
      };
      const settings = await tx.doc(KuloSettingsDoc);
      let submissionId: SubmissionId | undefined;
      if (shouldSubmitAsContextOnlyWrite(isMainBrainProviderId(settings.model?.mainBrain?.provider), Number(id), state)) {
        if (!(await tx.submissionByRequest(prepared.conversation.id, requestId))) {
          submissionId = await prepared.conversation.submit(tx, {
            type: "write", requestId,
            entry: buildContextOnlyWriteEntry(envelope, CoordinatorEventEntry.kind, entryData),
          });
        }
      } else {
        if (health) await injectEventToolsInTx(tx, id, ["kulo_apple_health", "kulo_ui_diagram"]);
        submissionId = await submitAutomaticChatInput(tx, prepared.conversation, {
          type: "input", whenBusy: "followUp", requestId, content: envelope,
          entry: { kind: CoordinatorEventEntry.kind, data: entryData },
        });
      }
      record.lastDeliveredOccurrenceKey = occurrenceKey;
      delivered = submissionId !== undefined;
      return advance(delivered ? "completed" : "failed");
    }, context);

    await admit();
    if (target) {
      const binding = target;
      const prepare = async () => {
        const state = await runtime.snapshot(KuloStateDoc, context);
        if (!this.#canRun() || bindingProblem(state, binding)) return admit({ status: "binding_changed" });
        const id = binding.boundConversationId as ConversationId;
        const conversation = await (this.#host.getConversation
          ? this.#host.getConversation(id, context)
          : this.#host.harness.conversation(id, context));
        if (conversation?.id === id) {
          try {
            await this.#host.ensureConversationWatched?.(binding.topicId, id, context);
          } catch (error) {
            // Closing or archiving the binding while the watch opens must settle through admission.
            return admit({ status: "watch_failed", error });
          }
        }
        await admit({ status: "ready", conversation });
      };
      if (this.#host.queueChat) await this.#host.queueChat(binding.topicId, prepare);
      else await prepare();
    }
    if (delivered) this.#host.resumeIfNotRecovering?.();
    if (changed) this.#host.onCheckinsChanged?.();
  }
}

export function createMainCheckinScheduler(host: MainCheckinSchedulerHost): MainCheckinScheduler {
  return new MainCheckinScheduler(host);
}
