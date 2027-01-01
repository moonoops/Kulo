import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Op } from "@earendil-works/chord/delta";
import { LiveDoc, type ConversationId, type EntryRecord, type Harness } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { assertExactWorkerAccess } from "./agent-routing.js";
import { foregroundTicket } from "./assistant-ticket-access.js";
import { BUILTIN_MEMORY_DISPLAY_REDACTED_TOOLS } from "./builtin-memory-entries.js";
import { chatWorkForTicket } from "./chat-work.js";
import { compact } from "./core/validation.js";
import { writeExecutionFile } from "./execution-files.js";
import { executionBindingValid, executionRouteCurrent, isInternalAssignment, isLegacyExecution } from "./execution-wait-guard.js";
import { projectDelivery } from "./execution-brief.js";
import { redactCredentialData } from "./credential-redaction.js";
import {
  listTaskDeliverables, readTaskDeliverable, reportFileReferences, taskDeliverableError,
  TaskDeliverableError, type TaskDeliverableOptions,
} from "./task-deliverables.js";
import { extractLiveState, summarizeEntryForInspect, type DisplayMessageOptions } from "./hub-display-projection.js";
import type { HubWatchdog } from "./restart-gate.js";
import { boundInspectResult, inferBuiltInWorkerPhaseAndFiles } from "./report-overflow.js";
import { sanitizeExternalSessionMode } from "./scheduler-external-settle.js";
import { SettingsAssistantDoc, type SettingsAssistantState } from "./settings-doc.js";
import { KuloProjectsDoc, type KuloProjectsState } from "./projects.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent, matchesWorkerRelayRun } from "./scheduler-relay.js";
import { KuloSettingsDoc, resolveEffectiveIdentityDir } from "./settings.js";
import * as S from "./state.js";
import { aggregateTicketSubagentSummaries, buildTicketSubagentViews } from "./ticket-subagent-compat.js";
import { cloneDurable, sha256Hex, stagedInfoOf } from "./ticket-card-view.js";
import * as TD from "./ticket-dispatch.js";
import { isStagedDraft, projectHandoff, ticketHandoff } from "./ticket-handoff.js";
import {
  canReadTicketFiles, pendingTicketResult, safeTicketCard, safeTicketDetail, ticketResultReview, ticketReviewScope,
  type TicketDetail,
} from "./ticket-review.js";
import { canKuloSuperviseGroupTicketInTx, formatGroupTaskStatusRow } from "./workspace-task-status.js";

export { validateReviewTargetTicket } from "./ticket-dispatch.js";

const BG = BACKGROUND_CONTEXT;
const MAX_REVIEW_FILES = 40;
const MAX_REVIEW_BYTES = 4 * 1024 * 1024;
interface ReviewAsset { name: string; mimeType: string; bytes: Buffer; }
function delivErr(status: number, code: string, msg: string): never {
  throw new TaskDeliverableError(status, code, msg);
}
const isExtBusy = (t: Readonly<P.TicketRecord>, run?: P.ExternalAgentRun) =>
  t.status === "running" && (!run || run.state === "starting" || run.state === "running" || run.state === "waiting");

export async function collectReviewPackAssets(options: {
  target: Readonly<P.TicketRecord>; inspectStagedDiff?: (ticketId: string, filePath?: string) => Promise<P.StagedWorkspaceDiffDetail>; redact: (text: string) => string;
}) {
  const { target: t, inspectStagedDiff, redact } = options;
  const { diff: staged, appliedAt } = stagedInfoOf(t);
  const changedPaths = staged ? [...new Set([...staged.added, ...staged.modified, ...staged.deleted])] : [];
  const lines = [
    `# Review Pack for Ticket ${t.id}: ${t.title}`,
    `- Role: \`${t.role}\` | Status: \`${t.status}\` | Env: \`${t.envId}\``,
    ...(t.projectId ? [`- Project: \`${t.projectId}\``] : []),
    `- Goal: ${t.goal}`, `- Scope: ${t.scope}`, ...(t.acceptance ? [`- Acceptance: ${t.acceptance}`] : []),
    "", "## Upstream Report Summary", t.latestReport?.summary ?? "(No report summary)",
    ...(t.latestReport?.deliverable ? ["", "## Upstream Deliverable Preview", t.latestReport.deliverable.slice(0, 4000)] : []),
    ...(staged ? [
      "", `## Staged Changes (${appliedAt ? "already merged into the original directory" : "unmerged isolated snapshot"})`,
      `- Added (${staged.added.length}): ${staged.added.slice(0, 40).join(", ") || "(none)"}`,
      `- Modified (${staged.modified.length}): ${staged.modified.slice(0, 40).join(", ") || "(none)"}`,
      `- Deleted (${staged.deleted.length}): ${staged.deleted.slice(0, 40).join(", ") || "(none)"}`,
      ...(staged.sensitivePaths?.length ? [`- [HIGH-SENSITIVITY PATHS]: ${staged.sensitivePaths.join(", ")}`] : []),
      ...(staged.conflictFiles.length ? [`- [CONFLICT FILES]: ${staged.conflictFiles.join(", ")}`] : []),
    ] : []),
    ...(t.latestReport?.readOnlyViolation ? [
      "", "## [READ-ONLY VIOLATION WARNING]",
      `Upstream run mutated ${t.latestReport.readOnlyViolation.totalCount} paths: ${t.latestReport.readOnlyViolation.mutatedPaths.join(", ")}`,
    ] : []),
  ];
  const clean = (s: string) => P.redactSensitiveText(redact(s));
  const assets: ReviewAsset[] = [{ name: "summary.md", mimeType: "text/markdown", bytes: Buffer.from(clean(lines.join("\n")), "utf8") }];
  let totalBytes = assets[0]!.bytes.length, hasFullPatch = false;
  let snapshotNote = appliedAt
    ? "Upstream changes are already merged into the original directory."
    : "No active unmerged staged clone available; review is based on persisted report and diff summary.";
  if (!appliedAt && S.getActiveStagedCwd(t) && inspectStagedDiff && changedPaths.length) {
    const chunks: string[] = [];
    for (const rel of changedPaths.slice(0, MAX_REVIEW_FILES)) {
      if (totalBytes >= MAX_REVIEW_BYTES) break;
      try {
        const diff = (await inspectStagedDiff(t.id, rel)).diff;
        if (!diff) continue;
        const chunk = clean(diff), len = Buffer.byteLength(chunk, "utf8");
        if (totalBytes + len <= MAX_REVIEW_BYTES) {
          chunks.push(chunk);
          totalBytes += len;
        }
      } catch { /* skip file */ }
    }
    if (chunks.length) {
      hasFullPatch = true;
      assets.push({ name: "changes.patch", mimeType: "text/x-diff", bytes: Buffer.from(chunks.join("\n\n"), "utf8") });
      snapshotNote = `Materialized full unified diff for ${chunks.length}/${changedPaths.length} changed file(s) from upstream staged snapshot (zero lock on upstream).`;
    }
  } else if (!appliedAt && staged?.unifiedPreview) {
    assets.push({ name: "changes.patch", mimeType: "text/x-diff", bytes: Buffer.from(clean(staged.unifiedPreview), "utf8") });
    snapshotNote = "Upstream device offline or clone unavailable; materialized persisted unified diff preview.";
  }
  return { assets, changedPaths, hasFullPatch, snapshotNote };
}

export const formatReviewPromptSection = (opts: { target: Readonly<P.TicketRecord>; locationHint: string; snapshotNote: string }) => [
  `## Independent Read-Only Review Target (Ticket ${opts.target.id}: ${opts.target.title})`,
  "- Your workspace directory is the READ-ONLY baseline project (verify live files and available tooling in cwd).",
  `- Materialized review pack for \`${opts.target.id}\` is located at \`${opts.locationHint}\` (\`summary.md\` and \`changes.patch\` when available).`,
  `- Snapshot completeness: ${opts.snapshotNote}`,
  "- Focus on correctness, edge cases, concurrency/security invariants, regressions, and untested branches. Never modify live project files.",
].join("\n");

export async function writeReviewPackToScratchEnv(options: {
  reviewTicket: Readonly<P.TicketRecord>; target: Readonly<P.TicketRecord>; assets: readonly ReviewAsset[];
  snapshotNote: string; envManager: EnvManager; context: Context; assertActive: () => Promise<void>;
}) {
  const { reviewTicket: rt, target, assets, snapshotNote, envManager, context, assertActive } = options;
  if (!rt.scratchDir || rt.executionDomain === "android") throw new Error("评审任务缺少独立工作目录。");
  const reviewDirRelative = `review-${target.id.replace(/[^A-Za-z0-9._-]/g, "_")}`;
  const env = rt.externalExecution ? envManager.createExecutionEnv(rt.envId, rt.scratchDir) : TD.createTicketWorkerEnv(envManager, rt, { readOnly: true });
  const api = TD.pathApiForPlatform(envManager.getEnvDescriptor(rt.envId)?.platform);
  const dir = api.join(rt.scratchDir, ...(rt.externalExecution ? ["inputs"] : []), reviewDirRelative);
  const materialized: Array<{ name: string; mimeType: string; path: string }> = [];
  await assertActive();
  getOrThrow(await env.createDir(rt.scratchDir, { recursive: true }, context));
  for (const [index, asset] of assets.entries()) {
    const filename = rt.externalExecution ? `${String(index + 1).padStart(2, "0")}-${asset.name}` : asset.name;
    // Private review material never enters the general upload store. Each transfer
    // rechecks the current reviewer and upstream report, including between chunks.
    const written = await writeExecutionFile({
      env, root: rt.scratchDir, target: api.join(dir, filename), size: asset.bytes.length, hash: sha256Hex(asset.bytes),
      chunks: (async function* () { yield asset.bytes; })(), overwrite: true, assertActive, context,
    });
    materialized.push({ name: asset.name, mimeType: asset.mimeType, path: written.path });
  }
  await assertActive();
  return { promptSection: formatReviewPromptSection({ target, locationHint: dir, snapshotNote }), materialized };
}

const sameVoiceFields = (a: P.TicketCardView, b: P.TicketCardView) =>
  a.status === b.status && a.resultDelivery === b.resultDelivery
  && a.stoppedReason === b.stoppedReason && a.pendingWorkspaceApply === b.pendingWorkspaceApply && a.stagedDraft === b.stagedDraft
  && isDeepStrictEqual(a.latestReport, b.latestReport) && isDeepStrictEqual(a.waiting, b.waiting)
  && isDeepStrictEqual(a.closure, b.closure) && isDeepStrictEqual(a.recovery, b.recovery);

// Device handover and stop guards need the active task and its device. Keep
// child drafts, raw permission titles and private wait payloads off the board.
function assignmentCard(t: Readonly<P.TicketRecord>, actionable: boolean): P.TicketCardView | undefined {
  if (!actionable && TERMINAL_TICKET_STATUSES.has(t.status) && !t.cleanupPending) return;
  const card: P.TicketCardView = {
    id: t.id, title: actionable ? "成员任务待处理" : "成员任务", status: t.status,
    envId: t.envId, role: "", roleLabel: "", workspaceDir: "", createdAt: t.createdAt, updatedAt: t.updatedAt,
  };
  if (t.cleanupPending) card.cleanupPending = true;
  if (!actionable) return card;
  const ext = t.externalExecution;
  if (t.status === "running" && ext?.pendingPermissions?.length) {
    card.pendingExternalPermission = { count: ext.pendingPermissions.length };
    if (ext.pendingPermissions.some(p => ext.userPromptedPermissions?.includes(p.id))) card.pendingExternalPermission.awaitingUser = true;
  }
  if (S.hasPendingWorkspaceApply(t) && !isStagedDraft(t)) card.pendingWorkspaceApply = true;
  if (t.waiting) card.waiting = { reason: t.waiting.reason, since: t.waiting.since };
  if (t.quotaPause) {
    card.quotaPause = { ...t.quotaPause, errorMessage: "额度已暂停" };
    card.externalAgentKind = ext?.binding.kind;
    card.externalClientId = ext?.clientId;
    card.requestedModelId = ext?.modelRequirement?.modelId;
  }
  return card;
}

export class TicketBoardProjection {
  #state?: Readonly<S.KuloDurableState>;
  #lastProjected?: Readonly<S.KuloDurableState>;
  #observations: { detach(): void }[] = [];
  #projects?: Readonly<KuloProjectsState>;
  #settings?: Readonly<SettingsAssistantState>;
  #failure?: Error;
  #dirty?: Set<string>;
  #roles?: Record<string, P.RolePreset>;
  #externalClients?: Record<string, P.ExternalClientConnection>;
  #redactionRev = -1;
  #revision = 0;
  #slots: P.SlotSummary = { used: 0, max: 0, queuedCount: 0 };
  readonly #queued = new Set<string>();
  readonly cleanupCandidates = new Set<string>();
  readonly #replacements = new Map<string, Set<string>>();
  readonly #cards = new Map<string, P.TicketCardView>();
  #ordered?: P.TicketCardView[];
  #wake?: NodeJS.Immediate;

  async open(harness: Harness, changed: () => void, ctx: Context): Promise<void> {
    const wake = () => {
      if (this.#wake) return;
      this.#wake = setImmediate(() => { this.#wake = undefined; changed(); });
    };
    const invalidate = () => { this.#dirty = undefined; wake(); };
    const fail = () => { this.#failure = new Error("Ticket access observation ended"); };
    await harness.commit(ticketReviewScope, ctx);
    const projects = await harness.observeDoc(KuloProjectsDoc, {
      advance: (c) => { if (c.kind === "value") { this.#projects = c.value; invalidate(); } }, end: fail,
    }, ctx);
    if (!projects) throw new Error("The task's directory binding is missing");
    this.#observations.push(projects);
    this.#projects ??= projects.value;
    const settings = await harness.observeDoc(SettingsAssistantDoc, {
      advance: (c) => { if (c.kind === "value") { this.#settings = c.value; invalidate(); } }, end: fail,
    }, ctx);
    if (!settings) throw new Error("Ticket settings state is missing");
    this.#observations.push(settings);
    this.#settings ??= settings.value;
    const obs = await harness.observeDoc(S.KuloStateDoc, {
      advance: (call) => {
        if (call.kind !== "value") return;
        this.#state = call.value;
        if (this.#recordChanges(call.ops)) wake();
      },
      end: (end) => { this.#failure = end.kind === "failed" && end.error instanceof Error ? end.error : new Error("Ticket board observation ended"); },
    }, ctx);
    if (!obs) throw new Error("Ticket board state is missing");
    this.#observations.push(obs);
    this.#state ??= obs.value;
  }

  #recordChanges(ops: readonly Op[]): boolean {
    let changed = false;
    for (const op of ops) {
      if (op[0] === "r" || !op[1].length || (op[1][0] === "tickets" && op[1].length === 1)) {
        this.#dirty = undefined;
        return true;
      }
      const [field, id, key] = op[1];
      if (field === "conversationToTopic" || field === "conversationToTicket" || field === "conversationToSubagent" ||
          field === "workspaceLanes" || (field === "workspaceReplies" && (!key || key === "author")) ||
          (field === "workspaceAgents" && (!key || ["id", "topicId", "enabled"].includes(String(key)))) ||
          (field === "topics" && (!key || ["id", "projectId", "conversationId", "deletedAt", "archived", "archivedFromRoot",
            "collaboration", "assistantRevision", "draft"].includes(String(key))))) {
        this.#dirty = undefined;
        return true;
      }
      if (field === "tickets" && typeof id === "string") {
        this.#dirty?.add(id);
        // A delegated run can change its owner's stop action without updating
        // the owner. Recheck both sides if the child moved or was removed.
        if (!key || ["id", "status", "cleanupPending", "parentTicketId", "executionRoute", "originConversationId", "originTopicId"].includes(String(key))) {
          for (const state of [this.#lastProjected, this.#state]) {
            const child = S.ownRecordValue(state?.tickets, id);
            if (child?.parentTicketId) this.#dirty?.add(child.parentTicketId);
            if (child?.executionRoute?.kind === "assignment") this.#dirty?.add(child.executionRoute.parentId);
          }
        }
        changed = true;
      } else if (field === "subagents") {
        const pid = typeof id === "string" ? (this.#state?.subagents?.[id]?.ticketId ?? this.#lastProjected?.subagents?.[id]?.ticketId) : undefined;
        if (!pid) {
          this.#dirty = undefined;
          return true;
        }
        this.#dirty?.add(pid);
        changed = true;
      } else if (field === "slots") {
        // A slot can be reclaimed independently of the worker record.
        for (const state of [this.#lastProjected, this.#state]) {
          for (const holder of state?.slots.holders ?? []) this.#dirty?.add(holder);
        }
        changed = true;
      }
    }
    return changed;
  }

  replacementsOf(id: string) { return Array.from(this.#replacements.get(id) ?? [], (c) => S.ownRecordValue(this.#lastProjected?.tickets, c)!); }

  refresh(
    roles: Record<string, P.RolePreset>, maxWorkers: number, currentRedactionRev: () => number,
    redact: (text: string) => string, clients?: Record<string, P.ExternalClientConnection>,
  ) {
    if (this.#failure) throw this.#failure;
    const st = this.#state;
    if (!st) throw new Error("Ticket board is not ready");
    const allIds = () => new Set([...this.#cards.keys(), ...Object.keys(st.tickets)]);
    let rev = currentRedactionRev();
    let ids = this.#dirty && roles === this.#roles && clients === this.#externalClients && this.#redactionRev === rev ? this.#dirty : allIds();
    // A parent-only change can revoke an outstanding child interaction.
    if (ids === this.#dirty && [...ids].some(id => S.ownRecordValue(st.tickets, id)?.executionRoute?.kind === "own"
        || S.ownRecordValue(this.#lastProjected?.tickets, id)?.executionRoute?.kind === "own")) {
      for (const t of Object.values(st.tickets)) {
        const r = t.executionRoute;
        if (r?.kind === "assignment" && ids.has(r.parentId)) ids.add(t.id);
      }
    }
    const upsert: P.TicketCardView[] = [];
    const removed: string[] = [];
    const voiceChanges = new Set<string>();
    const subSums = ids.size ? aggregateTicketSubagentSummaries(st) : new Map();
    for (;;) {
      for (const id of ids) {
        const t = Object.hasOwn(st.tickets, id) ? st.tickets[id] : undefined;
        if (!t || t.deliveryClaim === "inline_waiting" || (t.deliveryClaim === "claimed_inline" && !S.hasPendingWorkspaceApply(t))) {
          if (this.#cards.has(id)) removed.push(id);
          continue;
        }
        const review = ticketResultReview({ state: st, projects: this.#projects, settings: this.#settings }, t);
        const accessible = !review && !pendingTicketResult(t);
        const card = isInternalAssignment(t)
          ? assignmentCard(t, accessible && foregroundTicket(st, t))
          : !accessible ? safeTicketCard(t, review)
          : redactCredentialData(S.toTicketCardView(t, roles, clients, subSums.get(id)), redact);
        if (!card) {
          if (this.#cards.has(id)) removed.push(id);
          continue;
        }
        const work = accessible && chatWorkForTicket(st, t);
        if (work) card.chatWork = work;
        if (!isDeepStrictEqual(this.#cards.get(id), card)) upsert.push(card);
      }
      const now = currentRedactionRev();
      if (now === rev) break;
      rev = now;
      ids = allIds();
      upsert.length = removed.length = 0;
    }
    const toggle = (set: Set<string>, id: string, on: boolean) => (on ? set.add(id) : set.delete(id));
    for (const id of ids) {
      const t = Object.hasOwn(st.tickets, id) ? st.tickets[id] : undefined;
      const parents = t?.supersedes ?? [];
      toggle(this.#queued, id, t?.status === "queued");
      toggle(this.cleanupCandidates, id, Boolean(t?.cleanupPending));
      for (const p of S.ownRecordValue(this.#lastProjected?.tickets, id)?.supersedes ?? []) {
        voiceChanges.add(p);
        if (parents.includes(p)) continue;
        const c = this.#replacements.get(p);
        c?.delete(id);
        if (!c?.size) this.#replacements.delete(p);
      }
      for (const p of parents) {
        voiceChanges.add(p);
        let c = this.#replacements.get(p);
        if (!c) {
          c = new Set();
          this.#replacements.set(p, c);
        }
        c.add(id);
      }
    }
    for (const id of removed) this.#cards.delete(id);
    for (const card of upsert) {
      const prev = this.#cards.get(card.id);
      this.#cards.set(card.id, card);
      if (!prev || !sameVoiceFields(prev, card)) voiceChanges.add(card.id);
    }
    for (const id of voiceChanges) for (const p of S.ownRecordValue(st.tickets, id)?.supersedes ?? []) voiceChanges.add(p);
    for (const id of voiceChanges) {
      const t = S.ownRecordValue(st.tickets, id);
      if (t && isInternalAssignment(t)) voiceChanges.delete(id);
    }
    this.#lastProjected = st;
    this.#dirty = new Set();
    this.#roles = roles;
    this.#externalClients = clients;
    this.#redactionRev = rev;
    const slots = S.computeSlotSummary(st, maxWorkers, this.#queued.size);
    let delta: P.TicketBoardDelta | undefined;
    if (upsert.length || removed.length || !isDeepStrictEqual(this.#slots, slots)) {
      if (upsert.length || removed.length) this.#ordered = undefined;
      const previousRevision = this.#revision++;
      this.#slots = slots;
      delta = { previousRevision, ticketRevision: this.#revision, upsert, removed, slots };
    }
    return { state: st, delta, voiceChanges };
  }

  snapshot(originConversationId?: number) {
    if (this.#failure) throw this.#failure;
    this.#ordered ??= [...this.#cards.values()].sort(P.compareTicketCards);
    const tickets = originConversationId === undefined ? this.#ordered : this.#ordered.flatMap(card => {
      const state = this.#state, t = S.ownRecordValue(state?.tickets, card.id);
      if (!state || !t || t.originConversationId !== originConversationId || card.resultReview || card.resultDelivery === "pending") return [];
      if (!isInternalAssignment(t)) return [card];
      // Operational placeholders omit review keys and delivery state. A
      // scoped view must still honor a revoked origin or deferred delivery.
      if (!foregroundTicket(state, t) || pendingTicketResult(t) ||
          ticketResultReview({ state, projects: this.#projects, settings: this.#settings }, t)) return [];
      return [{ ...safeTicketCard(t), title: "成员任务待处理", pendingExternalPermission: card.pendingExternalPermission,
        pendingWorkspaceApply: card.pendingWorkspaceApply, waiting: card.waiting && { reason: card.waiting.reason, since: card.waiting.since } }];
    });
    return structuredClone({ tickets, slots: this.#slots, ticketRevision: this.#revision });
  }
  close(): void {
    for (const obs of this.#observations) obs.detach();
    if (this.#wake) clearImmediate(this.#wake);
  }
}

const TERMINAL_TICKET_STATUSES = new Set(["ready", "closed", "failed", "stopped"]);
export const BACKGROUND_TASK_HINT = "Task accepted. Do NOT poll kulo_tasks in a loop. Briefly acknowledge it and end your turn. Await [KULO_WORKER_RELAY].";

function buildTicketLifecycleHints(status: string, hasPendingStagedDiff: boolean, id: string, execution = false): {
  completed?: true; state_label?: string; has_pending_staged_diff?: boolean; next_action: string;
} {
  if (!TERMINAL_TICKET_STATUSES.has(status)) {
    return {
      next_action: status === "waiting" || status === "blocked"
        ? "Explain the blocker and any decision needed. Continue the same task_id only when authorized." : BACKGROUND_TASK_HINT,
    };
  }
  const state_label = status === "ready"
    ? execution ? "execution finished" : "completed (ready for delivery)"
    : status === "closed" ? "completed (closed)" : status === "failed" ? "failed (terminal)" : "stopped (terminal)";
  const next_action = status === "ready"
    ? (hasPendingStagedDiff
      ? `Changes are staged. Review via kulo_tasks(action='diff', task_id=${JSON.stringify(id)}). Only after authorization use kulo_tasks(action='apply', task_id=${JSON.stringify(id)}). A failed lookup is no reason to repeat a write.`
      : execution ? "Use the current execution checks. Report supported facts and gaps. Ready alone cannot confirm approval or delivery."
      : "Execution completed. Check the result against the request. Report supported facts and gaps. Do NOT wait or poll further.")
    : status === "closed"
      ? "Task closed. Report only verified outcomes when asked."
      : "Task ended in a terminal non-success state. Report the error or blocker plainly to the user.";
  return compact({
    completed: true as const,
    state_label,
    ...(status === "ready" ? { has_pending_staged_diff: hasPendingStagedDiff } : {}),
    next_action,
  }) as { completed?: true; state_label?: string; has_pending_staged_diff?: boolean; next_action: string };
}

function hasPendingStagedDiffRecord(t: P.TicketRecord): boolean {
  if (t.status !== "ready" || isStagedDraft(t)) return false;
  if (!isLegacyExecution(t)) return projectDelivery(t) === "staged";
  if (t.workspaceStaging?.mode === "staged" && !t.workspaceStaging.appliedAt && !t.workspaceStaging.discardedAt && Boolean(t.workspaceStaging.stagedCwd)) return true;
  return Boolean(t.externalExecution?.workspaceMode === "staged" && !t.externalExecution.stagedAppliedAt && t.externalExecution.stagedCwd);
}

export function enrichInspectResult(inspected: unknown, taskId: string): unknown {
  if (!inspected || typeof inspected !== "object" || Array.isArray(inspected)) return inspected;
  const rec = inspected as Record<string, unknown>;
  const status = typeof rec.status === "string" ? rec.status : undefined;
  if (!status) return inspected;
  const ext = rec.external && typeof rec.external === "object" ? rec.external as Record<string, unknown> : undefined;
  const hasPendingStagedDiff = status === "ready" && !rec.stagedDraft && (rec.pendingWorkspaceApply === true
    || (ext?.workspaceMode === "staged" && Boolean(ext?.stagedCwd) && !ext?.stagedAppliedAt));
  const hints = buildTicketLifecycleHints(status, hasPendingStagedDiff, taskId, typeof rec.pendingWorkspaceApply === "boolean");
  const terminalPhase = TERMINAL_TICKET_STATUSES.has(status)
    ? (status === "ready" || status === "closed" ? "completed" : status)
    : rec.phase;
  return compact({ ...rec, task_id: taskId, phase: terminalPhase, ...hints });
}

export const sumTicket = (t: P.TicketRecord, redact: (s: string) => string) => compact({
  id: t.id, task_id: t.id, title: isInternalAssignment(t) ? "成员任务待处理" : redact(t.title), status: t.status, executor: t.memberExecution?.name, envId: t.envId, projectId: t.projectId,
  runEpoch: t.runEpoch, waiting: Boolean(t.waiting), updatedAt: t.updatedAt, schedule: t.schedule,
  stagedDraft: isStagedDraft(t) || undefined,
  ...buildTicketLifecycleHints(t.status, hasPendingStagedDiffRecord(t), t.id, !isLegacyExecution(t)),
  pendingPermissions: t.status === "running" && t.externalExecution?.pendingPermissions?.length
    ? t.externalExecution.pendingPermissions.map((p) => ({
        id: p.id, title: redact(p.title).slice(0, 200),
        choices: p.choices.map((c) => ({ id: c.id, label: redact(c.label) })),
      }))
    : undefined,
  summary: !isInternalAssignment(t) && t.latestReport?.summary ? redact(t.latestReport.summary).slice(0, 2000) : undefined,
});

// Even the owner's transcript contains child tool results. Build a user-facing
// detail from the public outcome and controls without opening live sessions.
function executionDetail(t: Readonly<P.TicketRecord>, internal: boolean): TicketDetail {
  const detail = safeTicketDetail(t, undefined, !internal);
  const out = detail.ticket, ext = t.externalExecution;
  out.title = internal ? "成员任务待处理" : t.title;
  out.envId = t.envId;
  out.originTopicId = t.originTopicId;
  out.startedRunningAt = t.startedRunningAt;
  out.accumulatedRunningMs = t.accumulatedRunningMs;
  detail.live.busy = t.status === "running";
  if (!internal) {
    out.role = t.role;
    out.goal = t.goal;
    out.scope = t.scope;
    out.userSummary = t.userSummary;
    out.projectId = t.projectId;
    out.handoff = ticketHandoff(t);
    out.providerOverride = t.providerOverride;
    out.modelOverride = t.modelOverride;
    out.schedule = t.schedule;
    out.stoppedReason = t.stoppedReason;
    out.recovery = t.recovery;
    out.runHealthStuck = t.runHealthStuck;
  }
  if (t.waiting) {
    const w = t.waiting;
    out.waiting = { reason: w.reason, since: w.since, until: w.until };
    if (!internal || (w.reason === "user" && (w.cardId || w.requestId || w.waitToken))) {
      out.waiting.detail = w.detail;
      out.waiting.options = w.options;
    }
  }
  if (t.quotaPause) out.quotaPause = internal ? { ...t.quotaPause, errorMessage: "额度已暂停" } : t.quotaPause;
  if (ext && (!internal || t.quotaPause)) {
    out.externalExecution = {
      binding: { kind: ext.binding.kind, envId: ext.binding.envId }, clientId: ext.clientId,
      requestedModelId: ext.modelRequirement?.modelId, confirmedModelId: ext.confirmedModelId,
    };
  }
  if (S.hasPendingWorkspaceApply(t) && !isStagedDraft(t)) {
    // The authorized review action retrieves the actual diff separately.
    out.workspaceStaging = { mode: "staged", stagedDiff: {
      hasChanges: true, added: [], modified: [], deleted: [], conflictFiles: [], unifiedPreview: "", truncated: true,
    } };
  }
  return cloneDurable(detail);
}

type InspectionDeps = Pick<TD.TicketCoreDeps, "harness" | "envManager" | "projects" | "uploads" | "connectionManager" | "liveSettings"> & {
  watchdog: Pick<HubWatchdog, "getLastActivityAt">; stateDir: string; defaultIdentityDir: string;
  hydrateMessages: (entries: readonly EntryRecord[], conversationId: number, options?: DisplayMessageOptions) => Promise<P.ChatDisplayItem[]>;
  getExternalTelemetry?: (ticket: Readonly<P.TicketRecord>) => { contextUsage?: P.ExternalAgentContextUsage; activeSessionMode?: string } | undefined;
};

export class TicketInspectionService {
  constructor(private readonly d: InspectionDeps) {}

  #redact = (v: string) => this.d.connectionManager.redact(v);

  #extTelemetry(t: Readonly<P.TicketRecord>, run?: P.ExternalAgentRun) {
    const cached = this.d.getExternalTelemetry?.(t), ext = t.externalExecution!;
    return {
      liveUsage: P.normalizeExternalContextUsage(run?.contextUsage ?? cached?.contextUsage ?? ext.contextUsage ?? {}),
      liveMode: sanitizeExternalSessionMode(run?.activeSessionMode ?? cached?.activeSessionMode ?? ext.activeSessionMode, this.#redact),
    };
  }

  async #assertReadableFiles(t: Readonly<P.TicketRecord>, ctx: Context, personal: boolean) {
    await this.d.harness.commit(async (tx) => {
      const scope = await ticketReviewScope(tx);
      const live = S.ownRecordValue(scope.state.tickets, t.id);
      if (!live || live.scratchDir !== t.scratchDir || !matchesWorkerRelayRun(live, t)
        || t.finalRelay?.key !== live.finalRelay?.key || !canReadTicketFiles(scope, live, personal)) {
        delivErr(403, "task_deliverable_scope_changed", "任务文件授权已变化。");
      }
    }, ctx);
  }

  async #deliverableOptions(ticketId: string, ctx: Context, personal: boolean): Promise<TaskDeliverableOptions> {
    const { harness, envManager, projects, liveSettings, stateDir, defaultIdentityDir } = this.d;
    const t = S.ownRecordValue((await harness.snapshot(S.KuloStateDoc, ctx))?.tickets, ticketId);
    if (!t) delivErr(404, "ticket_not_found", "任务不存在。");
    await this.#assertReadableFiles(t, ctx, personal);
    if (t.executionDomain === "android") delivErr(409, "task_deliverable_unavailable", "手机任务没有可读取的工作区文件。");
    if (!envManager.getEnvDescriptor(t.envId)?.online) {
      delivErr(503, "task_deliverable_device_offline", "任务设备离线，连接后可查看交付文件。");
    }
    const assertAuthorized = async () => {
      if (ctx.abortSignal?.aborted) delivErr(499, "task_deliverable_aborted", "文件读取已取消。");
      await this.#assertReadableFiles(t, ctx, personal);
    };
    if (t.projectId) await projects.ensureAuthorized(t.projectId, ctx);
    await assertAuthorized();
    const activeStaged = S.getActiveStagedCwd(t);
    const effDir = activeStaged ?? t.workspaceDir;
    const env = TD.createTicketWorkerEnv(envManager, t, { dir: effDir, readOnly: true, stagedTaskId: activeStaged && !t.externalExecution ? t.id : undefined });
    const norm = (v: string) => v.replace(/\\/g, "/").replace(/\/+$/, "");
    const roots = [effDir, t.workspaceDir, t.scratchDir].filter((v): v is string => Boolean(v));
    const protectedPaths = [
      ...(!roots.some((r) => norm(r).startsWith(`${norm(stateDir)}/`)) ? [stateDir] : []),
      resolveEffectiveIdentityDir(liveSettings.get(), defaultIdentityDir),
    ];
    return { env, ticket: { ...t, workspaceDir: effDir }, protectedPaths, assertAuthorized, context: ctx };
  }

  async #runDeliverables<T>(ticketId: string, ctx: Context, personal: boolean, fn: (opts: TaskDeliverableOptions) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.#deliverableOptions(ticketId, ctx, personal));
    } catch (e) {
      return taskDeliverableError(e);
    }
  }

  async listTicketDeliverables(ticketId: string, ctx: Context = BG, personal = true) {
    const t = S.ownRecordValue((await this.d.harness.snapshot(S.KuloStateDoc, ctx))?.tickets, ticketId);
    if (!t) delivErr(404, "ticket_not_found", "任务不存在。");
    await this.#assertReadableFiles(t, ctx, personal);
    if (t.latestReport?.attachments?.length) {
      const files = [], missing = [], overflowId = t.latestReport.overflowAsset?.id;
      for (const att of t.latestReport.attachments) {
        if (overflowId && att.id === overflowId) continue;
        const loaded = this.d.uploads.getUpload(att.id);
        if (!loaded) {
          missing.push(att.name);
          continue;
        }
        if (loaded.record.internalOnly) continue;
        const pub = this.d.uploads.toChatAttachment(loaded.record);
        files.push({
          id: pub.id, name: pub.name, size: pub.size, mimeType: pub.mimeType, url: pub.url,
          previewable: pub.mimeType === "text/html" && /\.html?$/i.test(pub.name),
        });
      }
      return compact({ files, missing: missing.length ? missing : undefined });
    }
    return reportFileReferences(t.latestReport).length ? this.#runDeliverables(ticketId, ctx, personal, listTaskDeliverables) : { files: [] };
  }

  readTicketDeliverable(ticketId: string, fileId: string, ctx: Context = BG, personal = true) {
    return this.#runDeliverables(ticketId, ctx, personal, (o) => readTaskDeliverable(o, fileId));
  }

  #review(expected: Readonly<P.TicketRecord>, ctx: Context, key?: string) {
    return this.d.harness.commit(async (tx) => {
      const scope = await ticketReviewScope(tx), t = S.ownRecordValue(scope.state.tickets, expected.id);
      if (!t || !matchesWorkerRelayRun(t, expected) || expected.finalRelay?.key !== t.finalRelay?.key) {
        return safeTicketDetail(expected, { state: "unavailable" });
      }
      const review = ticketResultReview(scope, t);
      if (isInternalAssignment(t) || isInternalAssignment(expected)) {
        if (review || pendingTicketResult(t) || !isInternalAssignment(t) || !foregroundTicket(scope.state, t)) {
          return safeTicketDetail(t, { state: "unavailable" });
        }
        return redactCredentialData(executionDetail(t, true), this.#redact);
      }
      if (review?.state === "unavailable" || review?.state === "stopped") return safeTicketDetail(t, review);
      if (key !== undefined) {
        if (!review || !("key" in review) || review.key !== key || !t.finalRelay) return safeTicketDetail(t, { state: "unavailable" });
        if (review.state === "unread") t.finalRelay.readKey = key;
        return redactCredentialData(safeTicketDetail(t, { state: "read", key }, true), this.#redact);
      }
      if (review || pendingTicketResult(t)) return safeTicketDetail(t, review);
      if (!isLegacyExecution(t)) return redactCredentialData(executionDetail(t, false), this.#redact);
    }, ctx);
  }

  async inspectTicketDetail(ticketId: string, ctx: Context = BG, reviewKey?: string): Promise<TicketDetail> {
    const state = await this.d.harness.snapshot(S.KuloStateDoc, ctx);
    const t = S.ownRecordValue(state?.tickets, ticketId);
    if (!state || !t) throw new Error(`Ticket '${ticketId}' not found`);
    const restricted = await this.#review(t, ctx, reviewKey);
    if (restricted) return restricted;
    const detail = await this.#loadDetail(state, t, ctx);
    // Native inspections and transcript hydration may span a deletion or revocation.
    return await this.#review(t, ctx) ?? detail;
  }

  async #loadDetail(state: Readonly<S.KuloDurableState>, t: Readonly<P.TicketRecord>, ctx: Context): Promise<TicketDetail> {
    const { harness, hydrateMessages } = this.d, redact = this.#redact;
    const ticketId = t.id;
    const subagents = buildTicketSubagentViews(state, ticketId, redact);
    const subField = subagents.length ? { subagents } : {};
    if (t.externalExecution) {
      const ext = t.externalExecution;
      const { run, error } = await this.#externalRunView(t);
      const text = redact(run?.text || t.latestReport?.deliverable || t.latestReport?.summary || "");
      const transcript: P.ChatDisplayItem[] = [{ id: -1, role: "user", text: [t.goal, t.scope, t.acceptance].filter(Boolean).join("\n\n"), createdAt: t.createdAt }];
      const evMap = new Map<number, P.ExternalAgentRuntimeEvent>();
      for (const ev of ext.recentEvents ?? []) evMap.set(ev.sequence, ev);
      for (const ev of run?.events ?? []) if (ev.type !== "message") evMap.set(ev.sequence, ev);
      const timeline = [...evMap.values()].sort((a, b) => a.sequence - b.sequence).slice(-30);
      let nextId = -10;
      for (const ev of timeline) {
        const pfx = ev.type === "tool" ? "[工具] " : ev.type === "error" ? "[错误] " : ev.type === "permission" ? "[授权] " : "";
        transcript.push({ id: nextId--, role: "system_note", text: `${pfx}${redact(ev.text).slice(0, 500)}`, createdAt: ev.at });
      }
      if (text) {
        transcript.push({ id: -2, role: "assistant", text, createdAt: t.latestReport?.at ?? t.updatedAt });
      }
      const perms = run?.permissions ?? ext.pendingPermissions ?? [];
      for (const p of perms) transcript.push({ id: nextId--, role: "system_note", text: `[待授权] ${redact(p.title)}` });
      const busy = isExtBusy(t, run);
      const latestTool = busy ? [...timeline].reverse().find((ev) => ev.type === "tool") : undefined;
      const activeTools: P.LiveStreamState["activeTools"] = [
        ...perms.map((p) => ({ callId: p.id, name: redact(p.title).slice(0, 120), outputTail: "等待授权" })),
        ...(latestTool && !perms.length ? [{ callId: `ext-tool-${latestTool.sequence}`, name: redact(latestTool.text).slice(0, 120) }] : []),
      ];
      const projected = projectHandoff(cloneDurable(t));
      const { liveUsage, liveMode } = this.#extTelemetry(t, run);
      if (liveUsage) projected.externalExecution!.contextUsage = liveUsage;
      if (liveMode) projected.externalExecution!.activeSessionMode = liveMode;
      return {
        ticket: projected, transcript, ...subField,
        live: compact({
          busy, streamingText: busy && text ? text : undefined, activeTools,
          queuedCount: t.resumePrompt ? 1 : 0, runFailure: error ? { reason: "external_status_unavailable", detail: error } : undefined,
        }),
      };
    }
    const conv = await harness.conversation(t.workerConversationId as ConversationId, ctx);
    if (!conv) {
      return { ticket: projectHandoff(cloneDurable(t)), transcript: [], ...subField, live: { busy: false, activeTools: [], queuedCount: 0 } };
    }
    const watch = await conv.watch(ctx, { min: 80, max: 160 }), view = watch.value;
    await watch.stop();
    return {
      ticket: projectHandoff(cloneDurable(t)), transcript: await hydrateMessages(view.entries, Number(conv.id), { includeToolResults: true, redactToolText: redact }),
      ...subField, live: extractLiveState(view),
    };
  }

  async #externalRunView(t: Readonly<P.TicketRecord>, opts?: { compact?: boolean }): Promise<{ run?: P.ExternalAgentRun; error?: string }> {
    const ext = t.externalExecution;
    if (!ext?.runId) return {};
    if (ext.modelRequirement && !ext.confirmedModelId && (t.status !== "running" || t.waiting)) return {};
    if (!this.d.envManager.getEnvDescriptor(t.envId)?.online) return { error: "等待执行设备上线后核对原会话。" };
    try {
      const check = async () => {
        if (ext.modelRequirement || t.delegation) assertExactWorkerAccess(t, await this.d.harness.snapshot(KuloSettingsDoc, BG), this.d.envManager.getEnvDescriptor(t.envId));
      };
      await check();
      const res = await this.d.envManager.requestExternalAgent(t.envId, compact({ operation: "inspect" as const, runId: ext.runId, compact: opts?.compact || undefined }));
      await check();
      const run = TD.assertExternalRunMatch(res, ext.runId, t, undefined, undefined, true);
      if (ext.modelRequirement && !run.confirmedModelId) return {};
      return { run: redactCredentialData(run, this.#redact) };
    } catch (e) {
      return { error: this.#redact(e instanceof Error ? e.message : "客户端状态暂时无法读取。") };
    }
  }

  async inspectWorker(ticketId: string, ctx: Context = BG, originConversationId?: number): Promise<P.WorkerInspectResult> {
    const t = S.ownRecordValue((await this.d.harness.snapshot(S.KuloStateDoc, ctx))?.tickets, ticketId);
    if (!t) throw new Error(`Ticket '${ticketId}' not found`);
    const check = () => this.d.harness.commit(async (tx) => {
      const scope = await ticketReviewScope(tx), live = S.ownRecordValue(scope.state.tickets, ticketId);
      if (!live || !matchesWorkerRelayRun(live, t) || !executionBindingValid(t) || !executionBindingValid(live)
        || (isInternalAssignment(live) && !executionRouteCurrent(scope.state, live))
        || (originConversationId !== undefined && live.originConversationId !== originConversationId)
        || (originConversationId !== undefined && live.executionRoute !== undefined &&
          (!foregroundTicket(scope.state, live) || !await isWorkerRelayOriginCurrent(tx, live)))
        || t.finalRelay?.key !== live.finalRelay?.key || ticketResultReview(scope, live) || pendingTicketResult(live)
        || (live.finalRelay?.runEpoch === live.runEpoch && !await isWorkerRelayCommitted(tx, ticketId, live.finalRelay.key))) {
        TD.failProject(403, "ticket_scope_denied", "当前会话无法读取本次任务结果。");
      }
    }, ctx);
    await check();
    // Main models may inspect status, never execution drafts, raw tool results
    // or private rework. Approval calls also return this safe status view.
    if (!isLegacyExecution(t)) {
      const ext = t.externalExecution;
      return compact({
        ticketId: t.id, title: isInternalAssignment(t) ? "成员任务待处理" : this.#redact(t.title),
        pendingWorkspaceApply: t.status === "ready" ? projectDelivery(t) === "staged" : undefined,
        role: t.role, status: t.status, runEpoch: t.runEpoch, startedRunningAt: t.firstStartedAt ?? t.startedRunningAt,
        runningDurationSec: t.status === "running" ? Math.max(0, Math.floor((Date.now() - t.createdAt) / 1000)) : undefined,
        busy: t.status === "running", activeTools: [], recentEntries: [],
        external: ext?.pendingPermissions?.length && (!isInternalAssignment(t) || originConversationId !== undefined) ? {
          kind: ext.binding.kind, permissions: redactCredentialData(ext.pendingPermissions, this.#redact),
        } : undefined,
      });
    }
    const result = await this.#inspectWorker(t, ctx);
    await check();
    return result;
  }

  async inspectGroupTask(ticketId: string, cid: number, ctx: Context = BG, assistant?: P.TopicAssistant) {
    const check = () => this.d.harness.commit(async tx => {
      const match = await canKuloSuperviseGroupTicketInTx(tx, cid, ticketId, assistant);
      if (!match) return undefined;
      return {
        ticket: cloneDurable(match.ticket),
        stopped: match.stopped,
        base: { ...formatGroupTaskStatusRow(match), ticketId: match.ticket.id, runEpoch: match.ticket.runEpoch },
      };
    }, ctx);
    const snap = await check();
    if (!snap) return undefined;
    const { ticket: t, stopped, base } = snap;
    if (stopped || t.status === "closed") return base;
    const secSince = (ts: number) => Math.max(0, Math.round((Date.now() - ts) / 1000));
    let extra: Record<string, unknown> = {};
    if (t.externalExecution) {
      const ext = t.externalExecution;
      const { run, error } = t.status === "running" || t.status === "waiting" ? await this.#externalRunView(t, { compact: true }) : {};
      const lastAct = Math.max(run?.events.at(-1)?.at ?? 0, ext.lastActivityAt ?? 0, t.latestReport?.at ?? 0, t.startedRunningAt ?? 0, t.updatedAt);
      const { liveMode } = this.#extTelemetry(t, run);
      const perms = run?.permissions ?? ext.pendingPermissions ?? [];
      const terminal = t.status === "ready" ? "completed" : t.status === "failed" ? "failed" : undefined;
      extra = compact({
        busy: isExtBusy(t, run), phase: terminal ?? run?.phase ?? ext.phase ?? t.status,
        idleSec: t.status === "running" && lastAct > 0 ? secSince(lastAct) : undefined,
        runFailure: error ? { reason: "external_agent", detail: error } : undefined,
        external: compact({
          kind: ext.binding.kind, workspaceMode: ext.workspaceMode, uncertainReason: run?.uncertainReason ?? ext.uncertainReason,
          pendingPermissionCount: perms.length || undefined, activeSessionMode: liveMode,
          eventCount: (run?.events ?? ext.recentEvents)?.length || undefined,
        }),
      });
    } else {
      const live = await this.d.harness.snapshot(LiveDoc, t.workerConversationId as ConversationId, ctx);
      const activeTools = (live?.tools ?? []).filter((tool) => tool.status !== "done")
        .map((tool) => compact({ callId: tool.callId, name: tool.name, status: tool.status }));
      const lastAct = Math.max(this.d.watchdog.getLastActivityAt(t.id) ?? 0, t.startedRunningAt ?? 0, t.latestReport?.at ?? 0);
      const phase = t.status === "ready" ? "completed" : t.status === "failed" ? "failed"
        : activeTools.length ? "tool" : live?.run ? "running" : t.status;
      extra = compact({
        busy: Boolean(live?.run), turns: live?.run?.turns, phase,
        idleSec: t.status === "running" && lastAct > 0 ? secSince(lastAct) : undefined,
        activeTools: activeTools.length ? activeTools : undefined,
        runFailure: live?.runFailure ? { reason: live.runFailure.reason } : undefined,
      });
    }
    const after = await check();
    if (!after || after.ticket.runEpoch !== t.runEpoch) TD.failProject(403, "ticket_scope_denied", "访问权限已变更，请重新查看任务。");
    return compact({ ...base, ...extra });
  }

  async #inspectWorker(t: Readonly<P.TicketRecord>, ctx: Context): Promise<P.WorkerInspectResult> {
    const ticketId = t.id;
    const secSince = (ts: number) => Math.max(0, Math.round((Date.now() - ts) / 1000));
    const base = { ticketId: t.id, title: t.title, role: t.role, status: t.status, runEpoch: t.runEpoch, startedRunningAt: t.startedRunningAt,
      stagedDraft: isStagedDraft(t) || undefined };
    if (t.externalExecution) {
      const ext = t.externalExecution;
      const { run, error } = await this.#externalRunView(t, { compact: true });
      const lastAct = Math.max(run?.events.at(-1)?.at ?? 0, ext.lastActivityAt ?? 0, t.latestReport?.at ?? 0, t.startedRunningAt ?? 0, t.updatedAt);
      const { liveUsage, liveMode } = this.#extTelemetry(t, run);
      const touched = run?.touchedFiles ?? ext.touchedFiles;
      const perms = run?.permissions ?? ext.pendingPermissions ?? [];
      const terminalPhase = t.status === "ready" || t.status === "closed"
        ? "completed"
        : (t.status === "failed" || t.status === "stopped" ? t.status : undefined);
      return boundInspectResult(compact({
        ...base, phase: terminalPhase ?? run?.phase ?? ext.phase, touchedFiles: touched?.length ? [...touched] : undefined,
        runningDurationSec: t.startedRunningAt !== undefined ? secSince(t.startedRunningAt) : undefined,
        idleSec: secSince(lastAct), busy: isExtBusy(t, run), streamingPreview: run?.text ? run.text.slice(-1200) : undefined,
        activeTools: perms.map((p) => ({ callId: p.id, name: p.title, status: "waiting" })),
        runFailure: error || run?.error ? { reason: "external_agent", detail: error ?? run!.error } : undefined,
        latestReport: t.latestReport ? cloneDurable(t.latestReport) : undefined,
        external: compact({
          kind: ext.binding.kind, runId: ext.runId, sessionId: run?.sessionId ?? ext.sessionId,
          workspaceMode: ext.workspaceMode, stagedCwd: run?.stagedCwd ?? ext.stagedCwd,
          uncertainReason: run?.uncertainReason ?? ext.uncertainReason, permissions: perms,
          contextUsage: liveUsage, activeSessionMode: liveMode,
        }),
        recentEntries: (run?.events ?? []).slice(-15).map((ev) => ({
          id: ev.sequence, kind: ev.type === "message" ? "assistant" : ev.type === "tool" ? "tool_result" : "other",
          summary: (ev.type === "message" ? ev.text : `[${ev.type}] ${ev.text}`).slice(-1200), createdAt: ev.at,
        })),
      }) as P.WorkerInspectResult);
    }

    const convId = t.workerConversationId as ConversationId;
    const [live, conv] = await Promise.all([this.d.harness.snapshot(LiveDoc, convId, ctx), this.d.harness.conversation(convId, ctx)]);
    const recentEntries = conv ? [...(await conv.entries({}, 10, undefined, ctx)).items].reverse().map(summarizeEntryForInspect) : [];
    const partial = Array.isArray(live?.generation?.message?.content) ? live.generation.message.content : [];
    const joinKind = (k: "text" | "thinking", max: number) => {
      const s = partial.map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === k && typeof (b as Record<string, unknown>)[k] === "string" ? String((b as Record<string, unknown>)[k]) : "")).join("").trim();
      return !s ? undefined : s.length > max ? `...${s.slice(-max)}` : s;
    };
    const streamingPreview = joinKind("text", 300);
    const thinkingPreview = joinKind("thinking", 200);
    const lastAct = Math.max(this.d.watchdog.getLastActivityAt(ticketId) ?? 0, t.startedRunningAt ?? 0, t.latestReport?.at ?? 0);
    const activeTools = (live?.tools ?? []).filter((tool) => tool.status !== "done").map((tool) => compact({
      callId: tool.callId, name: tool.name, status: tool.status,
      outputTail: tool.output && !BUILTIN_MEMORY_DISPLAY_REDACTED_TOOLS.has(tool.name) ? tool.output.slice(-300) : undefined,
    }));
    const proj = inferBuiltInWorkerPhaseAndFiles({ activeTools, recentEntries, streamingPreview, workspaceDir: S.getEffectiveWorkspaceDir(t) });
    const terminalPhase = t.status === "ready" || t.status === "closed"
      ? "completed"
      : (t.status === "failed" || t.status === "stopped" ? t.status : undefined);
    return boundInspectResult(compact({
      ...base, phase: terminalPhase ?? proj.phase, touchedFiles: proj.touchedFiles?.length ? proj.touchedFiles : undefined,
      runningDurationSec: t.status === "running" && t.startedRunningAt ? secSince(t.startedRunningAt) : undefined,
      idleSec: t.status === "running" && lastAct > 0 ? secSince(lastAct) : undefined,
      busy: Boolean(live?.run), turns: live?.run?.turns, streamingPreview, thinkingPreview, activeTools,
      runFailure: live?.runFailure ? compact({ reason: live.runFailure.reason, detail: live.runFailure.detail !== undefined ? String(live.runFailure.detail) : undefined }) : undefined,
      latestReport: t.latestReport ? { ...t.latestReport } : undefined, recentEntries,
    }) as P.WorkerInspectResult);
  }
}
