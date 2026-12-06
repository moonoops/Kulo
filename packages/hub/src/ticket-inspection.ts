import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Op } from "@earendil-works/chord/delta";
import { LiveDoc, type ConversationId, type EntryRecord, type Harness } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { BUILTIN_MEMORY_DISPLAY_REDACTED_TOOLS } from "./builtin-memory-entries.js";
import type { KuloConnections } from "./connections.js";
import type { HubServices } from "./core/hub-kernel.js";
import { compact } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import { extractLiveState, summarizeEntryForInspect, type DisplayMessageOptions } from "./hub-display-projection.js";
import type { LiveSettingsStore } from "./hub-kernel-ports.js";
import type { HubWatchdog } from "./hub-watchdog.js";
import type { KuloProjects } from "./projects.js";
import { boundInspectResult, inferBuiltInWorkerPhaseAndFiles } from "./report-overflow.js";
import { sanitizeExternalSessionMode } from "./scheduler-external-settle.js";
import { SettingsAssistantDoc } from "./settings-assistant.js";
import { resolveEffectiveIdentityDir } from "./settings.js";
import * as S from "./state.js";
import { aggregateTicketSubagentSummaries, buildTicketSubagentViews } from "./subagent-runner.js";
import {
  listTaskDeliverables, readTaskDeliverable, reportFileReferences, taskDeliverableError,
  TaskDeliverableError, type TaskDeliverableOptions,
} from "./task-deliverables.js";
import { cloneDurable } from "./ticket-card-view.js";
import * as TD from "./ticket-dispatch.js";
import type { KuloUploadStore } from "./uploads.js";

export { validateReviewTargetTicket } from "./ticket-dispatch.js";

const BG = BACKGROUND_CONTEXT;
const MAX_REVIEW_FILES = 40;
const MAX_REVIEW_BYTES = 4 * 1024 * 1024;
interface ReviewAsset { name: string; mimeType: string; bytes: Buffer; }
function delivErr(status: number, code: string, msg: string): never { throw new TaskDeliverableError(status, code, msg); }
const isExtBusy = (t: Readonly<P.TicketRecord>, run?: P.ExternalAgentRun) =>
  t.status === "running" && (!run || run.state === "starting" || run.state === "running" || run.state === "waiting");

export async function collectReviewPackAssets(options: {
  target: Readonly<P.TicketRecord>;
  inspectStagedDiff?: (ticketId: string, filePath?: string) => Promise<P.StagedWorkspaceDiffDetail>;
  redact: (text: string) => string;
}) {
  const { target: t, inspectStagedDiff, redact } = options;
  const { diff: staged, appliedAt } = TD.stagedInfoOf(t);
  const changedPaths = staged ? [...new Set([...staged.added, ...staged.modified, ...staged.deleted])] : [];
  const lines = [
    `# Review Pack for Ticket ${t.id}: ${t.title}`,
    `- Role: \`${t.role}\` | Status: \`${t.status}\` | Env: \`${t.envId}\``,
    ...(t.projectId ? [`- Project: \`${t.projectId}\``] : []),
    `- Goal: ${t.goal}`, `- Scope: ${t.scope}`,
    ...(t.acceptance ? [`- Acceptance: ${t.acceptance}`] : []),
    "", "## Upstream Report Summary", t.latestReport?.summary ?? "(No report summary)",
    ...(t.latestReport?.deliverable ? ["", "## Upstream Deliverable Preview", t.latestReport.deliverable.slice(0, 4000)] : []),
    ...(staged ? [
      "", `## Staged Changes (${appliedAt ? "already merged into project" : "unmerged isolated snapshot"})`,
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
  let totalBytes = assets[0]!.bytes.length;
  let hasFullPatch = false;
  let snapshotNote = appliedAt
    ? "Upstream changes are already merged into the live project directory."
    : "No active unmerged staged clone available; review is based on persisted report and diff summary.";
  if (!appliedAt && S.getActiveStagedCwd(t) && inspectStagedDiff && changedPaths.length) {
    const chunks: string[] = [];
    for (const rel of changedPaths.slice(0, MAX_REVIEW_FILES)) {
      if (totalBytes >= MAX_REVIEW_BYTES) break;
      try {
        const diff = (await inspectStagedDiff(t.id, rel)).diff;
        if (!diff) continue;
        const chunk = clean(diff);
        const len = Buffer.byteLength(chunk, "utf8");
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
  snapshotNote: string; envManager: EnvManager; context: Context;
}) {
  const { reviewTicket: rt, target, assets, snapshotNote, envManager, context } = options;
  const reviewDirRelative = `review-${target.id.replace(/[^A-Za-z0-9._-]/g, "_")}`;
  let filesWritten = 0;
  if (rt.scratchDir && rt.executionDomain !== "android") {
    const execEnv = envManager.createWorkerExecutionEnv(rt.envId, rt.workspaceDir, {
      scratchDir: rt.scratchDir, projectId: rt.projectId, grantRevision: rt.grantRevision, readOnly: true,
    });
    for (const asset of assets) {
      const segs = [rt.scratchDir, reviewDirRelative, ...asset.name.split("/").filter(Boolean)];
      const joined = await execEnv.joinPath(segs, context);
      if (!joined.ok) continue;
      const parent = await execEnv.joinPath(segs.slice(0, -1), context);
      if (parent.ok) await execEnv.createDir(parent.value, { recursive: true }, context);
      if ((await execEnv.writeFile(joined.value, asset.bytes.toString("utf8"), context)).ok) filesWritten += 1;
    }
  }
  const locationHint = rt.scratchDir ? `${rt.scratchDir}/${reviewDirRelative}` : reviewDirRelative;
  return {
    promptSection: formatReviewPromptSection({ target, locationHint, snapshotNote }),
    reviewDirRelative, filesWritten, hasFullPatch: assets.some((a) => a.name === "changes.patch"),
  };
}

const sameVoiceFields = (a: P.TicketCardView, b: P.TicketCardView) =>
  a.status === b.status && a.stoppedReason === b.stoppedReason && a.pendingWorkspaceApply === b.pendingWorkspaceApply
  && isDeepStrictEqual(a.latestReport, b.latestReport) && isDeepStrictEqual(a.waiting, b.waiting)
  && isDeepStrictEqual(a.closure, b.closure) && isDeepStrictEqual(a.recovery, b.recovery);

export class TicketBoardProjection {
  #state?: Readonly<S.KuloDurableState>;
  #lastProjected?: Readonly<S.KuloDurableState>;
  #observation?: { detach(): void };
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
    const obs = await harness.observeDoc(S.KuloStateDoc, {
      advance: (call) => {
        if (call.kind !== "value") return;
        this.#state = call.value;
        if (this.#recordChanges(call.ops) && !this.#wake) {
          this.#wake = setImmediate(() => {
            this.#wake = undefined;
            changed();
          });
        }
      },
      end: (end) => {
        this.#failure = end.kind === "failed" && end.error instanceof Error ? end.error : new Error("Ticket board observation ended");
      },
    }, ctx);
    if (!obs) throw new Error("Ticket board state is missing");
    this.#observation = obs;
    this.#state ??= obs.value;
  }

  #recordChanges(ops: readonly Op[]): boolean {
    let changed = false;
    for (const op of ops) {
      if (op[0] === "r" || !op[1].length || (op[1][0] === "tickets" && op[1].length === 1)) {
        this.#dirty = undefined;
        return true;
      }
      const [field, id] = op[1];
      if (field === "tickets" && typeof id === "string") {
        this.#dirty?.add(id);
        changed = true;
      } else if (field === "subagents") {
        const pid = typeof id === "string" ? (this.#state?.subagents?.[id]?.ticketId ?? this.#lastProjected?.subagents?.[id]?.ticketId) : undefined;
        if (!pid) {
          this.#dirty = undefined;
          return true;
        }
        this.#dirty?.add(pid);
        changed = true;
      } else if (field === "slots") changed = true;
    }
    return changed;
  }

  replacementsOf(id: string) { return Array.from(this.#replacements.get(id) ?? [], (c) => this.#lastProjected!.tickets[c]!); }

  refresh(
    roles: Record<string, P.RolePreset>, maxWorkers: number,
    currentRedactionRev: () => number, redact: (text: string) => string,
    clients?: Record<string, P.ExternalClientConnection>,
  ) {
    if (this.#failure) throw this.#failure;
    const st = this.#state;
    if (!st) throw new Error("Ticket board is not ready");
    const allIds = () => new Set([...this.#cards.keys(), ...Object.keys(st.tickets)]);
    let rev = currentRedactionRev();
    let ids = this.#dirty && roles === this.#roles && clients === this.#externalClients && this.#redactionRev === rev ? this.#dirty : allIds();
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
        const card = redactCredentialData(S.toTicketCardView(t, roles, clients, subSums.get(id)), redact);
        if (!isDeepStrictEqual(this.#cards.get(id), card)) upsert.push(card);
      }
      const now = currentRedactionRev();
      if (now === rev) break;
      rev = now;
      ids = allIds();
      upsert.length = 0;
      removed.length = 0;
    }
    for (const id of ids) {
      const t = Object.hasOwn(st.tickets, id) ? st.tickets[id] : undefined;
      if (t?.status === "queued") this.#queued.add(id); else this.#queued.delete(id);
      if (t?.cleanupPending) this.cleanupCandidates.add(id); else this.cleanupCandidates.delete(id);
      const parents = t?.supersedes ?? [];
      for (const p of this.#lastProjected?.tickets[id]?.supersedes ?? []) {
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
    for (const id of voiceChanges) for (const p of st.tickets[id]?.supersedes ?? []) voiceChanges.add(p);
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

  snapshot() {
    this.#ordered ??= [...this.#cards.values()].sort(P.compareTicketCards);
    return structuredClone({ tickets: this.#ordered, slots: this.#slots, ticketRevision: this.#revision });
  }

  close(): void {
    this.#observation?.detach();
    if (this.#wake) clearImmediate(this.#wake);
  }
}

interface TicketInspectionServiceDeps {
  harness: Harness; envManager: EnvManager; projects: KuloProjects; uploads: KuloUploadStore;
  connectionManager: KuloConnections; liveSettings: LiveSettingsStore; watchdog: Pick<HubWatchdog, "getLastActivityAt">;
  stateDir: string; defaultIdentityDir: string;
  hydrateMessages: (entries: readonly EntryRecord[], conversationId: number, options?: DisplayMessageOptions) => Promise<P.ChatDisplayItem[]>;
  getExternalTelemetry?: (ticket: Readonly<P.TicketRecord>) => { contextUsage?: P.ExternalAgentContextUsage; activeSessionMode?: string } | undefined;
}

export class TicketInspectionService {
  readonly #d: TicketInspectionServiceDeps;

  constructor(
    init: TicketInspectionServiceDeps | {
      services: Pick<HubServices, "harness" | "envManager" | "projects" | "uploads" | "connectionManager" | "settings">;
      watchdog: Pick<HubWatchdog, "getLastActivityAt">; stateDir: string; defaultIdentityDir: string;
      hydrateMessages: TicketInspectionServiceDeps["hydrateMessages"];
      getExternalTelemetry?: TicketInspectionServiceDeps["getExternalTelemetry"];
    },
  ) {
    this.#d = TD.unpackServices<TicketInspectionServiceDeps>(init);
  }

  #redact = (v: string) => this.#d.connectionManager.redact(v);

  #extTelemetry(t: Readonly<P.TicketRecord>, run?: P.ExternalAgentRun) {
    const cached = this.#d.getExternalTelemetry?.(t);
    const ext = t.externalExecution!;
    return {
      liveUsage: P.normalizeExternalContextUsage(run?.contextUsage ?? cached?.contextUsage ?? ext.contextUsage ?? {}),
      liveMode: sanitizeExternalSessionMode(run?.activeSessionMode ?? cached?.activeSessionMode ?? ext.activeSessionMode, this.#redact),
    };
  }

  async #deliverableOptions(ticketId: string, ctx: Context): Promise<TaskDeliverableOptions> {
    const { harness, envManager, projects, liveSettings, stateDir, defaultIdentityDir } = this.#d;
    const t = (await harness.snapshot(S.KuloStateDoc, ctx))?.tickets[ticketId];
    if (!t) delivErr(404, "ticket_not_found", "任务不存在。");
    if (t.executionDomain === "android") delivErr(409, "task_deliverable_unavailable", "手机任务没有可读取的工作区文件。");
    if (!envManager.getEnvDescriptor(t.envId)?.online) delivErr(503, "task_deliverable_device_offline", "任务设备离线，连接后可查看交付文件。");
    const assertAuthorized = async () => {
      if (ctx.abortSignal?.aborted) delivErr(499, "task_deliverable_aborted", "文件读取已取消。");
      const st = await harness.snapshot(S.KuloStateDoc, ctx);
      const cur = st?.tickets[ticketId];
      if (!cur || cur.workspaceDir !== t.workspaceDir || cur.scratchDir !== t.scratchDir || cur.envId !== t.envId || cur.projectId !== t.projectId || cur.grantRevision !== t.grantRevision) {
        delivErr(403, "task_deliverable_scope_changed", "任务文件授权已变化。");
      }
      if (!TD.isTicketOriginTopicAlive(st!, await harness.snapshot(SettingsAssistantDoc, ctx), cur.originTopicId)) {
        delivErr(403, "task_deliverable_scope_changed", "任务所属会话已删除。");
      }
      if (cur.projectId && !TD.matchesTicketProjectBinding(await projects.get(cur.projectId, ctx), cur)) {
        delivErr(403, "task_deliverable_scope_changed", "项目目录授权已变化，请重新关联。");
      }
    };
    await assertAuthorized();
    if (t.projectId) await projects.ensureAuthorized(t.projectId, ctx);
    await assertAuthorized();
    const activeStaged = S.getActiveStagedCwd(t);
    const effDir = activeStaged ?? t.workspaceDir;
    const env = envManager.createWorkerExecutionEnv(t.envId, effDir, compact({
      scratchDir: t.scratchDir, projectId: t.projectId, grantRevision: t.grantRevision, readOnly: true,
      stagedTaskId: activeStaged && !t.externalExecution ? t.id : undefined,
    }));
    const norm = (v: string) => v.replace(/\\/g, "/").replace(/\/+$/, "");
    const roots = [effDir, t.workspaceDir, t.scratchDir].filter((v): v is string => Boolean(v));
    const protectedPaths = [
      ...(!roots.some((r) => norm(r).startsWith(`${norm(stateDir)}/`)) ? [stateDir] : []),
      resolveEffectiveIdentityDir(liveSettings.get(), defaultIdentityDir),
    ];
    return { env, ticket: { ...t, workspaceDir: effDir }, protectedPaths, assertAuthorized, context: ctx };
  }

  async listTicketDeliverables(ticketId: string, ctx: Context = BG) {
    const t = (await this.#d.harness.snapshot(S.KuloStateDoc, ctx))?.tickets[ticketId];
    if (!t) delivErr(404, "ticket_not_found", "任务不存在。");
    if (t.latestReport?.attachments?.length) {
      const files = [];
      const missing = [];
      const overflowId = t.latestReport.overflowAsset?.id;
      for (const att of t.latestReport.attachments) {
        if (overflowId && att.id === overflowId) continue;
        const loaded = this.#d.uploads.getUpload(att.id);
        if (!loaded) { missing.push(att.name); continue; }
        if (loaded.record.internalOnly) continue;
        const pub = this.#d.uploads.toChatAttachment(loaded.record);
        files.push({
          id: pub.id, name: pub.name, size: pub.size, mimeType: pub.mimeType, url: pub.url,
          previewable: pub.mimeType === "text/html" && /\.html?$/i.test(pub.name),
        });
      }
      return compact({ files, missing: missing.length ? missing : undefined });
    }
    if (!reportFileReferences(t.latestReport).length) return { files: [] };
    try { return await listTaskDeliverables(await this.#deliverableOptions(ticketId, ctx)); } catch (e) { return taskDeliverableError(e); }
  }

  async readTicketDeliverable(ticketId: string, fileId: string, ctx: Context = BG) {
    try { return await readTaskDeliverable(await this.#deliverableOptions(ticketId, ctx), fileId); } catch (e) { return taskDeliverableError(e); }
  }

  async inspectTicketDetail(
    ticketId: string, ctx: Context = BG,
  ): Promise<{ ticket: P.TicketRecord; transcript: P.ChatDisplayItem[]; live: P.LiveStreamState; subagents?: P.SubagentCardView[] }> {
    const { harness, hydrateMessages } = this.#d;
    const redact = this.#redact;
    const state = await harness.snapshot(S.KuloStateDoc, ctx);
    const t = state?.tickets[ticketId];
    if (!t) throw new Error(`Ticket '${ticketId}' not found`);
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
      if (text) transcript.push({ id: -2, role: "assistant", text, createdAt: t.latestReport?.at ?? t.updatedAt });
      const perms = run?.permissions ?? ext.pendingPermissions ?? [];
      for (const p of perms) transcript.push({ id: nextId--, role: "system_note", text: `[待授权] ${redact(p.title)}` });
      const busy = isExtBusy(t, run);
      const latestTool = busy ? [...timeline].reverse().find((ev) => ev.type === "tool") : undefined;
      const activeTools: P.LiveStreamState["activeTools"] = [
        ...perms.map((p) => ({ callId: p.id, name: redact(p.title).slice(0, 120), outputTail: "等待授权" })),
        ...(latestTool && !perms.length ? [{ callId: `ext-tool-${latestTool.sequence}`, name: redact(latestTool.text).slice(0, 120) }] : []),
      ];
      const projected = cloneDurable(t);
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
    if (!conv) return { ticket: { ...t }, transcript: [], ...subField, live: { busy: false, activeTools: [], queuedCount: 0 } };
    const watch = await conv.watch(ctx, { min: 80, max: 160 });
    const view = watch.value;
    await watch.stop();
    return {
      ticket: { ...t },
      transcript: await hydrateMessages(view.entries, Number(conv.id), { includeToolResults: true, redactToolText: redact }),
      ...subField, live: extractLiveState(view),
    };
  }

  async #externalRunView(t: Readonly<P.TicketRecord>, opts?: { compact?: boolean }): Promise<{ run?: P.ExternalAgentRun; error?: string }> {
    const ext = t.externalExecution;
    if (!ext?.runId) return {};
    if (!this.#d.envManager.getEnvDescriptor(t.envId)?.online) return { error: "等待执行设备上线后核对原会话。" };
    try {
      const res = await this.#d.envManager.requestExternalAgent(t.envId, compact({ operation: "inspect" as const, runId: ext.runId, compact: opts?.compact || undefined }));
      if (res.type !== "run" || res.run.taskId !== t.id || res.run.id !== ext.runId || res.run.kind !== ext.binding.kind) throw new Error("客户端返回了不匹配的执行回执。");
      return { run: redactCredentialData(res.run, this.#redact) };
    } catch (e) {
      return { error: this.#redact(e instanceof Error ? e.message : "客户端状态暂时无法读取。") };
    }
  }

  async inspectWorker(ticketId: string, ctx: Context = BG): Promise<P.WorkerInspectResult> {
    const t = (await this.#d.harness.snapshot(S.KuloStateDoc, ctx))?.tickets[ticketId];
    if (!t) throw new Error(`Ticket '${ticketId}' not found`);
    const secSince = (ts: number) => Math.max(0, Math.round((Date.now() - ts) / 1000));
    const base = { ticketId: t.id, title: t.title, role: t.role, status: t.status, runEpoch: t.runEpoch, startedRunningAt: t.startedRunningAt };
    if (t.externalExecution) {
      const ext = t.externalExecution;
      const { run, error } = await this.#externalRunView(t, { compact: true });
      const lastAct = Math.max(run?.events.at(-1)?.at ?? 0, ext.lastActivityAt ?? 0, t.latestReport?.at ?? 0, t.startedRunningAt ?? 0, t.updatedAt);
      const { liveUsage, liveMode } = this.#extTelemetry(t, run);
      const touched = run?.touchedFiles ?? ext.touchedFiles;
      const perms = run?.permissions ?? ext.pendingPermissions ?? [];
      return boundInspectResult(compact({
        ...base, phase: run?.phase ?? ext.phase, touchedFiles: touched?.length ? [...touched] : undefined,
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
    const [live, conv] = await Promise.all([this.#d.harness.snapshot(LiveDoc, convId, ctx), this.#d.harness.conversation(convId, ctx)]);
    const recentEntries = conv ? [...(await conv.entries({}, 10, undefined, ctx)).items].reverse().map(summarizeEntryForInspect) : [];
    const partial = Array.isArray(live?.generation?.message?.content) ? live.generation.message.content : [];
    const joinKind = (k: "text" | "thinking", max: number) => {
      const s = partial.map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === k && typeof (b as Record<string, unknown>)[k] === "string" ? String((b as Record<string, unknown>)[k]) : "")).join("").trim();
      return !s ? undefined : s.length > max ? `...${s.slice(-max)}` : s;
    };
    const streamingPreview = joinKind("text", 300), thinkingPreview = joinKind("thinking", 200);
    const lastAct = Math.max(this.#d.watchdog.getLastActivityAt(ticketId) ?? 0, t.startedRunningAt ?? 0, t.latestReport?.at ?? 0);
    const activeTools = (live?.tools ?? []).filter((tool) => tool.status !== "done").map((tool) => compact({
      callId: tool.callId, name: tool.name, status: tool.status,
      outputTail: tool.output && !BUILTIN_MEMORY_DISPLAY_REDACTED_TOOLS.has(tool.name) ? tool.output.slice(-300) : undefined,
    }));
    const proj = inferBuiltInWorkerPhaseAndFiles({ activeTools, recentEntries, streamingPreview, workspaceDir: S.getEffectiveWorkspaceDir(t) });
    return boundInspectResult(compact({
      ...base, phase: proj.phase, touchedFiles: proj.touchedFiles?.length ? proj.touchedFiles : undefined,
      runningDurationSec: t.status === "running" && t.startedRunningAt ? secSince(t.startedRunningAt) : undefined,
      idleSec: t.status === "running" && lastAct > 0 ? secSince(lastAct) : undefined,
      busy: Boolean(live?.run), turns: live?.run?.turns, streamingPreview, thinkingPreview, activeTools,
      runFailure: live?.runFailure ? compact({ reason: live.runFailure.reason, detail: live.runFailure.detail !== undefined ? String(live.runFailure.detail) : undefined }) : undefined,
      latestReport: t.latestReport ? { ...t.latestReport } : undefined, recentEntries,
    }) as P.WorkerInspectResult);
  }
}
