import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { AssistantEntry, UserEntry, defineDoc, type ConversationId, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { PROTO_KEYS, cloneDoc as clone, kset, own, readSafeText, vals } from "./capability-helpers.js";
import { KuloStateDoc, hasPendingWorkspaceApply, isLegacyInternalUserEntry, transitionTicketStatus } from "./state.js";
import { BuiltinMemoryDoc, invalidateMovedSummary, markMemoryDeletion, markSourceRevoked } from "./summary-source-doc.js";
import { KuloUserEntry } from "./chat-submissions.js";

export function lazyProjectEnvironment(id: string, cwd: string, resolve: () => Promise<ExecutionEnv>): ExecutionEnv {
  return new Proxy({ id, cwd } as ExecutionEnv, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || prop === "then") return undefined;
      return async (...args: unknown[]) => {
        const env = await resolve();
        const fn = Reflect.get(env, prop);
        if (typeof fn !== "function") throw new Error(`Unknown project environment operation: ${prop}`);
        return Reflect.apply(fn, env, args);
      };
    },
  });
}

type ProjectErrDetails = {
  ticketIds?: string[]; activeTickets?: string[]; projectId?: string;
  guidance?: import("./env-routing-policy.js").DeviceMismatchGuidance;
};
export class ProjectError extends KuloHttpError {
  declare readonly details?: ProjectErrDetails;
  constructor(status: number, code: string, message: string, details?: ProjectErrDetails) {
    super(status, code, message, details ? { details } : undefined);
    this.name = "ProjectError";
  }
}
export interface ProjectEnvManager {
  getEnvDescriptor(id: string): { id: string; name: string; online: boolean; capabilities: string[]; executionKind?: "pi-env" | "native-device" } | undefined;
  getExecutionTrustMode?(): P.ExecutionTrustMode;
  isLocalEnv?(id: string): boolean;
  listProjectDirectories(deviceId: string, directory?: string): Promise<P.ProjectDirectoryListing>;
  authorizeProjectDirectory(deviceId: string, input: { projectId: string; path: string; create?: boolean; operationId: string; revision?: number }): Promise<P.ProjectDirectoryGrant>;
  revokeProjectDirectory(deviceId: string, projectId: string): Promise<{ cleanupPending: boolean }>;
}
interface CreateOp { projectId: string; input: P.CreateProjectInput }
interface BindOp { operationId: string; deviceId: string; workspaceDir: string; revision: number; grantRevision: number }
export interface KuloProjectsState {
  /** Durable identity of each migrated group, or null for directory-only grants. */
  projectTopics?: Record<string, { topicId: string; grantRevision: number } | null>;
  checkpointRestores?: Record<string, P.CheckpointScope & { checkpointId: string }>;
  projects: Record<string, P.ProjectRecord>; commands: Record<string, CreateOp>; bindings: Record<string, BindOp>;
  needsAuthorization: Record<string, boolean>; cleanup: Record<string, { projectId: string; deviceId: string; since: number }>;
  errors: Record<string, string>;
  cancellations: Record<string, { projectId?: string; reason: string; requestedAt: number; cancellationId?: string }>;
}
export const KuloProjectsDoc = defineDoc<KuloProjectsState & JsonObject>({
  kind: "kulo.projects", version: 1, scope: "session",
  initial: () => ({ projects: {}, commands: {}, bindings: {}, needsAuthorization: {}, cleanup: {}, errors: {}, cancellations: {} }) as KuloProjectsState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
export interface ProjectHistoryMatch { topicId: string; title: string; entryId: number; role: "user" | "assistant"; excerpt: string }
export interface RemoveProjectResult { deleted: string; projects: P.ProjectView[]; topics: P.TopicSummary[]; cleanupPending: boolean }
export interface ProjectPatch { name?: string; notes?: string; workspaceDir?: string; deviceId?: string; expectedRevision?: number; dataPolicy?: P.ProjectRecord["dataPolicy"] }
export interface KuloProjectsDependencies {
  harness: Harness; envManager: ProjectEnvManager; stopTicket: (id: string, reason: string) => Promise<unknown>;
  onChanged?: () => void | Promise<void>;
  onProjectDeleted?: (projectId: string, conversationIds: readonly number[], context: Context) => Promise<void>;
  onTopicMoved?: (topicId: string, projectId: string | null, context: Context) => Promise<void>;
  searchAuthorizedHistory?: (topicId: string, projectId: string, query: string, context: Context) => Promise<ProjectHistoryMatch[]>;
}

const UNFINISHED = kset("queued running pausing waiting blocked");
const UNAVAIL = kset("project_directory_unavailable ENOENT ENOTDIR EACCES EPERM ELOOP ESTALE");
function err(status: number, code: string, msg: string, details?: ProjectErrDetails): never {
  throw new ProjectError(status, code, msg, details);
}
function revErr(): never {
  err(409, "project_revision_conflict", "目录授权已更新，请刷新后重试。");
}
function notFound(msg = "目录授权不存在。"): never {
  err(404, "project_not_found", msg);
}
// A local Env cannot certify Hub storage, inference, replicas, indexing, logs and notifications.
// Refuse the policy before saving even an idempotency record or requesting directory access.
export function assertProjectDataPolicy(policy: unknown): void {
  if (policy !== undefined) {
    err(409, "project_data_policy_unsupported", "当前无法保证资料只留在这台设备，已暂停。");
  }
}
const clean = (v: string, name: string, max: number) => readSafeText(v, max, () => err(400, "invalid_project", `${name}无效。`));
const isActiveTicket = (t: P.TicketRecord) => UNFINISHED.has(t.status) || hasPendingWorkspaceApply(t);
const ckey = (deviceId: string, projectId: string) => `${deviceId}:${projectId}`;
const addCleanup = (s: KuloProjectsState, deviceId: string, projectId: string, since = Date.now()) => {
  s.cleanup[ckey(deviceId, projectId)] = { projectId, deviceId, since };
};
const sortDesc = <T extends { id: string; updatedAt: number }>(list: T[]) => list.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
function applyGrantEnv(cur: P.ProjectRecord, grant: P.ProjectDirectoryGrant) {
  if (grant.scratchRoot) cur.scratchRoot = grant.scratchRoot;
  if (grant.platform) cur.platform = grant.platform;
}
function reqPatchable(s: KuloProjectsState, id: string, expected: number): P.ProjectRecord {
  const cur = own(s.projects, id);
  if (!cur || cur.deletedAt !== undefined || cur.revision !== expected) revErr();
  return cur;
}

export function assertProjectBinding(state: Readonly<KuloProjectsState> | undefined, id: string, expectedRevision?: number): P.ProjectRecord {
  const project = own(state?.projects, id);
  if (!project || project.deletedAt !== undefined) notFound("目录授权不存在或已移除。");
  assertProjectDataPolicy(project.dataPolicy);
  if (state?.bindings[id]) err(409, "project_binding_pending", "目录正在重新关联，请稍后重试。");
  if (expectedRevision !== undefined && project.revision !== expectedRevision) revErr();
  return clone(project);
}

type TxArg = Parameters<Parameters<Harness["commit"]>[0]>[0];

export class KuloProjects {
  readonly #d: KuloProjectsDependencies;
  readonly #q = new SerialQueue();
  constructor(deps: KuloProjectsDependencies) {
    this.#d = deps;
  }
  #changed = () => this.#d.onChanged?.();
  #online = (deviceId: string) => Boolean(this.#d.envManager.getEnvDescriptor(deviceId)?.online);
  #snap = (ctx: Context) => this.#d.harness.snapshot(KuloProjectsDoc, ctx);
  #commit = <T>(ctx: Context, fn: (state: KuloProjectsState, tx: TxArg) => T | Promise<T>) =>
    this.#d.harness.commit(async (tx) => fn(await tx.doc(KuloProjectsDoc), tx), ctx);
  #mutate = <T>(ctx: Context, fn: (state: KuloProjectsState, tx: TxArg) => T | Promise<T>) =>
    this.#q.run(async () => {
      const r = await this.#commit(ctx, fn);
      await this.#changed();
      return r;
    });

  #view(project: P.ProjectRecord, state?: Readonly<KuloProjectsState>): P.ProjectView {
    if (project.dataPolicy !== undefined) {
      return {
        id: project.id, dataPolicy: "device_only", availability: "unavailable", error: "当前无法保证资料只留在这台设备，已暂停。",
        name: "已暂停的目录", deviceId: "", deviceName: "", workspaceDir: "", directoryId: "", notes: "",
        grantRevision: 0, revision: 0, createdAt: 0, updatedAt: 0,
      };
    }
    const trust = this.#d.envManager.getExecutionTrustMode?.() ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
    const dev = this.#d.envManager.getEnvDescriptor(project.deviceId);
    const devReady = !dev || P.isWorkerEnvReady(dev, trust, { isLocal: Boolean(this.#d.envManager.isLocalEnv?.(dev.id)) });
    const error = project.deletedAt !== undefined ? "目录授权已移除。"
      : state?.bindings[project.id] ? "目录正在重新关联。"
      : state?.errors[project.id] ?? (project.requiresAuthorization || state?.needsAuthorization[project.id] ? "目录需要重新授权。" : undefined)
        ?? (!devReady ? "设备执行隔离尚未就绪。" : undefined)
        ?? (trust === "sandboxed" && dev?.capabilities.includes("worker-network-unavailable") ? "设备执行网络尚未就绪。" : undefined);
    return compact({
      ...clone(project), deviceName: dev?.name ?? project.deviceId,
      availability: (!dev?.online ? "offline" : error ? "unavailable" : "ready") as P.ProjectView["availability"], error,
    });
  }
  #assertUnique(state: Readonly<KuloProjectsState>, id: string, deviceId: string, directoryId: string) {
    const dup = vals(state.projects).find((p) => p.id !== id && p.deletedAt === undefined && p.deviceId === deviceId && p.directoryId === directoryId);
    if (dup) err(409, "project_directory_duplicate", "该目录已授权。", { projectId: dup.id });
  }
  #assertNoTickets(tickets: readonly P.TicketRecord[], match: (t: P.TicketRecord) => boolean) {
    const active = tickets.filter((t) => match(t) && isActiveTicket(t));
    if (active.length) err(409, "project_tasks_running", "请先完成、合并或关闭相关任务。", { ticketIds: active.map((t) => t.id) });
  }

  async list(ctx: Context = BG, includeDeleted = false): Promise<P.ProjectView[]> {
    const s = await this.#snap(ctx);
    return sortDesc(vals(s?.projects).filter((p) => includeDeleted || p.deletedAt === undefined)).map((p) => this.#view(p, s));
  }
  async listTopics(projectId: string | null | undefined, ctx: Context = BG, includeDeleted = false): Promise<P.TopicSummary[]> {
    if (projectId) await this.get(projectId, ctx, includeDeleted);
    const [state, projects] = await Promise.all([this.#d.harness.snapshot(KuloStateDoc, ctx), this.#snap(ctx)]);
    return sortDesc(vals(state?.topics).filter((t) =>
      (projectId === undefined || (t.projectId ?? null) === projectId)
      && (!t.projectId || own(projects?.projects, t.projectId)?.dataPolicy === undefined)
      && (includeDeleted || (t.deletedAt === undefined && (!t.projectId || own(projects?.projects, t.projectId)?.deletedAt === undefined))),
    )).map(clone);
  }
  async get(id: string, ctx: Context = BG, includeDeleted = false): Promise<P.ProjectRecord> {
    const s = await this.#snap(ctx);
    if (includeDeleted) assertProjectDataPolicy(own(s?.projects, id)?.dataPolicy);
    return includeDeleted ? clone(own(s?.projects, id) ?? notFound()) : assertProjectBinding(s, id);
  }

  create(input: P.CreateProjectInput, ctx: Context = BG): Promise<P.ProjectView> {
    return this.#q.run(async () => {
      assertProjectDataPolicy(input.dataPolicy);
      const req: P.CreateProjectInput = compact({
        commandId: clean(input.commandId, "操作编号", 256), name: clean(input.name, "目录名称", 120),
        deviceId: clean(input.deviceId, "设备", 100), workspaceDir: clean(input.workspaceDir, "目录", 4096),
        createDirectory: input.createDirectory ? true : undefined,
      });
      const op = await this.#commit(ctx, (s) => {
        const prev = own(s.commands, req.commandId);
        if (prev) {
          if (JSON.stringify(prev.input) !== JSON.stringify(req)) err(409, "project_command_conflict", "同一操作编号不能用于不同的目录授权请求。");
          return clone(prev);
        }
        if (PROTO_KEYS.has(req.commandId)) err(400, "invalid_project", "操作编号无效。");
        const next = { projectId: `project-${randomUUID()}`, input: req };
        s.commands[req.commandId] = next;
        return clone(next);
      });
      const state = await this.#snap(ctx);
      const existing = state?.projects[op.projectId];
      if (existing) {
        if (existing.deletedAt !== undefined) err(409, "project_deleted", "原目录授权已移除，请通过 Kulo 恢复。");
        return this.#view(existing, state);
      }
      const grant = await this.#d.envManager.authorizeProjectDirectory(req.deviceId, {
        projectId: op.projectId, path: req.workspaceDir, create: req.createDirectory, operationId: req.commandId, revision: 1,
      });
      try {
        const project = await this.#commit(ctx, (s) => {
          this.#assertUnique(s, op.projectId, req.deviceId, grant.directoryId);
          const now = Date.now();
          const rec: P.ProjectRecord = compact({
            id: op.projectId, name: req.name, deviceId: req.deviceId, workspaceDir: grant.workspaceDir,
            directoryId: grant.directoryId, revision: 1, grantRevision: grant.revision, notes: "",
            createdAt: now, updatedAt: now, scratchRoot: grant.scratchRoot, platform: grant.platform,
          });
          s.projects[rec.id] = rec;
          (s.projectTopics ??= {})[rec.id] = null;
          return clone(rec);
        });
        await this.#changed();
        return this.#view(project);
      } catch (e) {
        if (e instanceof ProjectError && e.code === "project_directory_duplicate") await this.#revoke(req.deviceId, op.projectId, ctx);
        throw e;
      }
    });
  }

  patch(id: string, patch: ProjectPatch, ctx: Context = BG): Promise<P.ProjectView> {
    return this.#q.run(async () => {
      assertProjectDataPolicy(patch.dataPolicy);
      const project = await this.get(id, ctx, true);
      if (project.deletedAt !== undefined) notFound("目录授权不存在或已移除。");
      const prevBind = (await this.#snap(ctx))?.bindings[id];
      const name = patch.name === undefined ? project.name : clean(patch.name, "目录名称", 120);
      if (patch.notes !== undefined && (typeof patch.notes !== "string" || patch.notes.length > 32_000 || patch.notes.includes("\0"))) {
        err(400, "invalid_project_notes", "目录说明过长或包含无效字符。");
      }
      const deviceId = patch.deviceId === undefined ? project.deviceId : clean(patch.deviceId, "设备", 100);
      const workspaceDir = patch.workspaceDir === undefined ? project.workspaceDir : clean(patch.workspaceDir, "目录", 4096);
      const rebind = deviceId !== project.deviceId || patch.workspaceDir !== undefined || prevBind !== undefined;
      const expected = patch.expectedRevision ?? project.revision;
      if (expected !== project.revision) revErr();
      const grantRev = prevBind?.deviceId === deviceId && prevBind.workspaceDir === workspaceDir
        ? prevBind.grantRevision : Math.max(project.grantRevision, prevBind?.grantRevision ?? 0) + 1;
      const opId = `project:bind:${id}:${expected + 1}:${grantRev}`;
      let grant: P.ProjectDirectoryGrant | undefined;
      const checkTickets = async (tx: TxArg) => this.#assertNoTickets(vals((await tx.doc(KuloStateDoc)).tickets), (t) => t.projectId === id);
      if (rebind) {
        await this.#commit(ctx, async (s, tx) => {
          reqPatchable(s, id, expected);
          if (s.checkpointRestores?.[id]) err(409, "checkpoint_busy", "请等待目录恢复完成。");
          await checkTickets(tx);
          // Unbound chats can quote the old directory without a project scope.
          // Retire their handover history as soon as the old grant is suspended.
          markSourceRevoked(await tx.doc(BuiltinMemoryDoc));
          s.bindings[id] = { operationId: opId, deviceId, workspaceDir, revision: expected + 1, grantRevision: grantRev };
        });
        await this.#changed();
        try {
          grant = await this.#d.envManager.authorizeProjectDirectory(deviceId, { projectId: id, path: workspaceDir, operationId: opId, revision: grantRev });
        } catch (e) {
          await this.#abortBinding(id, deviceId, grantRev, ctx);
          throw e;
        }
      }
      let next: P.ProjectRecord;
      try {
        next = await this.#commit(ctx, async (s, tx) => {
          const cur = reqPatchable(s, id, expected);
          if (grant) {
            await checkTickets(tx);
            this.#assertUnique(s, id, deviceId, grant.directoryId);
            if (cur.deviceId !== deviceId) addCleanup(s, cur.deviceId, id);
            if (cur.deviceId !== deviceId || cur.directoryId !== grant.directoryId) delete cur.workspaceRestored;
            Object.assign(cur, { deviceId, workspaceDir: grant.workspaceDir, directoryId: grant.directoryId, grantRevision: grant.revision });
            applyGrantEnv(cur, grant);
            delete s.bindings[id];
            delete cur.requiresAuthorization;
            delete s.needsAuthorization[id];
            delete s.errors[id];
          }
          cur.name = name;
          if (patch.notes !== undefined) cur.notes = patch.notes;
          cur.revision++;
          cur.updatedAt = Date.now();
          return clone(cur);
        });
      } catch (e) {
        if (rebind && e instanceof ProjectError) await this.#abortBinding(id, deviceId, grantRev, ctx);
        throw e;
      }
      if (rebind && project.deviceId !== deviceId) await this.#revoke(project.deviceId, id, ctx);
      await this.#changed();
      return this.#view(next, await this.#snap(ctx));
    });
  }

  async #abortBinding(id: string, deviceId: string, grantRev: number, ctx: Context) {
    try {
      await this.#revoke(deviceId, id, ctx);
    } finally {
      await this.#commit(ctx, (s) => {
        const p = own(s.projects, id);
        if (p && p.deletedAt === undefined) {
          p.grantRevision = Math.max(p.grantRevision, grantRev) + 1;
          p.revision++;
          p.updatedAt = Date.now();
          s.needsAuthorization[id] = true;
        }
        delete s.bindings[id];
      });
      await this.#changed();
    }
  }

  async #revoke(deviceId: string, projectId: string, ctx: Context): Promise<boolean> {
    await this.#commit(ctx, (s) => addCleanup(s, deviceId, projectId));
    if (!this.#online(deviceId)) return true;
    let res: { cleanupPending: boolean };
    try {
      res = await this.#d.envManager.revokeProjectDirectory(deviceId, projectId);
    } catch (e) {
      if (!this.#online(deviceId)) return true;
      throw e;
    }
    if (!res.cleanupPending) {
      await this.#commit(ctx, async (s, tx) => {
        delete s.cleanup[ckey(deviceId, projectId)];
        for (const t of vals((await tx.doc(KuloStateDoc)).tickets)) {
          if (t.projectId === projectId && t.envId === deviceId && !UNFINISHED.has(t.status) && !s.cancellations?.[t.id]) t.cleanupPending = false;
        }
      });
    }
    return res.cleanupPending;
  }

  async remove(id: string, opts: { stopTasks?: boolean } = {}, ctx: Context = BG): Promise<RemoveProjectResult> {
    const transition = await this.#mutate(ctx, async (s, tx) => {
      const project = own(s.projects, id) ?? notFound();
      const rt = await tx.doc(KuloStateDoc);
      const topics = vals(rt.topics).filter((t) => t.projectId === id);
      const topicIds = new Set(topics.map((t) => t.id)), convIds = new Set(topics.map((t) => t.conversationId));
      const tickets = vals(rt.tickets).filter((t) =>
        (t.projectId === id || topicIds.has(t.originTopicId ?? "") || convIds.has(t.originConversationId ?? -1)) && isActiveTicket(t));
      if (tickets.length && !opts.stopTasks) {
        err(409, "project_tasks_running", "目录仍有进行中或待合入的任务，是否停止任务并移除授权及相关会话？", { ticketIds: tickets.map((t) => t.id) });
      }
      const now = Date.now();
      if (project.deletedAt === undefined) {
        Object.assign(project, { deletedAt: now, deletionId: `project-delete-${randomUUID()}`, revision: project.revision + 1, updatedAt: now });
        await markMemoryDeletion(tx, { id: project.deletionId!, kind: "project", targetId: id, conversationIds: [...convIds], createdAt: now });
      }
      const bind = own(s.bindings, id);
      if (bind && bind.deviceId !== project.deviceId) addCleanup(s, bind.deviceId, id, now);
      delete s.bindings[id];
      for (const t of vals(rt.topics)) {
        if (t.projectId !== id || t.deletedAt !== undefined) continue;
        Object.assign(t, { deletedAt: now, deletionId: project.deletionId, updatedAt: now });
        const job = rt.topicTitles?.[t.id];
        if (job?.status === "pending") job.status = "cancelled";
      }
      addCleanup(s, project.deviceId, id, now);
      for (const t of tickets) {
        transitionTicketStatus(t, "stopped", now);
        Object.assign(t, { stoppedReason: "目录授权已移除", updatedAt: now, cleanupPending: true });
        if (!s.cancellations) s.cancellations = {};
        s.cancellations[t.id] = { projectId: id, reason: "目录授权已移除", requestedAt: now, cancellationId: randomUUID() };
      }
      return {
        cleanupDevices: [...new Set(vals(s.cleanup).filter((x) => x.projectId === id).map((x) => x.deviceId))],
        conversationIds: [...convIds],
      };
    });
    await this.#cancelPending(ctx, id);
    const cleanupPending = await this.#q.run(async () => {
      let pending = false;
      const cur = await this.#snap(ctx);
      for (const devId of transition.cleanupDevices) {
        if (cur?.cleanup[ckey(devId, id)] || cur?.projects[id]?.deletedAt !== undefined) {
          pending = (await this.#revoke(devId, id, ctx)) || pending;
        }
      }
      return pending;
    });
    const rt = await this.#d.harness.snapshot(KuloStateDoc, ctx);
    await this.#d.onProjectDeleted?.(id, transition.conversationIds, ctx).catch(() => {});
    await this.#changed();
    return { deleted: id, projects: await this.list(ctx), topics: vals(rt?.topics).filter((t) => t.deletedAt === undefined).map(clone), cleanupPending };
  }

  async restore(id: string, ctx: Context = BG): Promise<P.ProjectView> {
    const project = await this.#mutate(ctx, async (s, tx) => {
      const cur = own(s.projects, id) ?? notFound();
      assertProjectDataPolicy(cur.dataPolicy);
      this.#assertUnique(s, id, cur.deviceId, cur.directoryId);
      if (cur.deletedAt === undefined) return clone(cur);
      const delId = cur.deletionId, now = Date.now();
      for (const t of vals((await tx.doc(KuloStateDoc)).topics)) {
        if (t.projectId !== id || t.deletedAt === undefined || t.deletionId !== delId) continue;
        delete t.deletedAt;
        delete t.deletionId;
        t.updatedAt = now;
      }
      delete cur.deletedAt;
      delete cur.deletionId;
      cur.revision++;
      cur.grantRevision++;
      cur.updatedAt = now;
      s.needsAuthorization[id] = true;
      return clone(cur);
    });
    return this.#view(project, await this.#snap(ctx));
  }

  ensureAuthorized(id: string, ctx: Context = BG, approval?: Pick<P.ProjectRecord, "revision" | "deviceId" | "workspaceDir">): Promise<P.ProjectRecord> {
    return this.#q.run(async () => {
      const project = await this.get(id, ctx);
      if (approval && (!project.requiresAuthorization || project.revision !== approval.revision ||
        project.deviceId !== approval.deviceId || project.workspaceDir !== approval.workspaceDir)) revErr();
      if (project.requiresAuthorization && !approval) {
        err(409, "project_restore_approval_required", "请在话题设置中重新授权目录。");
      }
      if (!this.#online(project.deviceId)) err(409, "project_device_offline", "目录所在设备离线。");
      if ((await this.#snap(ctx))?.cleanup[ckey(project.deviceId, id)]) err(409, "project_cleanup_pending", "目录中上次执行的内容仍待清理，请等待设备确认后重试。");
      const markError = (msg: string, lostAccess: boolean) => this.#commit(ctx, async (s, tx) => {
        if (lostAccess) markSourceRevoked(await tx.doc(BuiltinMemoryDoc));
        s.needsAuthorization[id] = true;
        s.errors[id] = msg;
      });
      let grant: P.ProjectDirectoryGrant;
      try {
        grant = await this.#d.envManager.authorizeProjectDirectory(project.deviceId, {
          projectId: id, path: project.workspaceDir, operationId: `project:authorize:${id}:${project.grantRevision}`, revision: project.grantRevision,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const code = isRecord(e) && typeof e.code === "string" ? e.code : undefined;
        await markError(`目录不可用，请检查路径、权限或重新关联。${msg}`, !!code && UNAVAIL.has(code));
        await this.#changed();
        if (code && UNAVAIL.has(code)) {
          const w = new ProjectError(409, "project_directory_unavailable", `目录不可用，请检查路径、权限或通过 Kulo 重新关联。${msg}`);
          w.cause = e;
          throw w;
        }
        throw e;
      }
      if (grant.directoryId !== project.directoryId) {
        await markError("目录身份已变化，请通过 Kulo 重新关联。", true);
        await this.#revoke(project.deviceId, id, ctx);
        err(409, "project_directory_changed", "目录身份已变化，请通过 Kulo 重新关联。");
      }
      await this.#commit(ctx, (s) => {
        assertProjectBinding(s, id, project.revision);
        applyGrantEnv(s.projects[id]!, grant);
        delete s.projects[id]!.requiresAuthorization;
        delete s.needsAuthorization[id];
        delete s.errors[id];
      });
      return this.get(id, ctx);
    });
  }

  async reconcileDevice(deviceId: string, ctx: Context = BG): Promise<void> {
    await this.#cancelPending(ctx);
    await this.#q.run(async () => {
      if (!this.#online(deviceId)) return;
      for (const c of vals((await this.#snap(ctx))?.cleanup).filter((x) => x.deviceId === deviceId)) {
        await this.#revoke(deviceId, c.projectId, ctx);
      }
    });
  }
  reconcileCancellations(ctx: Context = BG, ticketId?: string) {
    return this.#cancelPending(ctx, undefined, ticketId);
  }
  async #cancelPending(ctx: Context, projectId?: string, onlyTicketId?: string) {
    for (const [ticketId, cancel] of Object.entries((await this.#snap(ctx))?.cancellations ?? {})) {
      if (onlyTicketId !== undefined && ticketId !== onlyTicketId) continue;
      if (projectId && cancel.projectId !== projectId) continue;
      await this.#d.stopTicket(ticketId, cancel.reason);
      await this.#commit(ctx, (s) => {
        const cur = own(s.cancellations, ticketId);
        if (cur && cur.projectId === cancel.projectId && cur.requestedAt === cancel.requestedAt && cur.cancellationId === cancel.cancellationId) {
          delete s.cancellations[ticketId];
        }
      });
    }
  }

  moveTopic(topicId: string, projectId: string | null, ctx: Context = BG): Promise<P.TopicSummary> {
    return this.#q.run(async () => {
      const moved = await this.#commit(ctx, async (projects, tx) => {
        if (projectId !== null) assertProjectBinding(projects, projectId);
        const st = await tx.doc(KuloStateDoc);
        const cur = own(st.topics, topicId);
        if (!cur || cur.deletedAt !== undefined) err(404, "topic_not_found", "会话不存在或已删除。");
        if (cur.projectId) assertProjectDataPolicy(own(projects.projects, cur.projectId)?.dataPolicy);
        if (cur.master) err(409, "master_topic_immutable", "主会话不能绑定固定目录。");
        if ((cur.projectId ?? null) === projectId) return clone(cur);
        if (cur.collaboration || vals(st.topics).some(t => !t.deletedAt && t.collaboration?.parentId === topicId)) {
          err(409, "workspace_topic_managed", "请在话题设置中管理关联目录。");
        }
        this.#assertNoTickets(vals(st.tickets), (t) => t.originTopicId === topicId || t.originConversationId === cur.conversationId);
        await invalidateMovedSummary(tx, cur.conversationId);
        cur.projectId = projectId;
        cur.updatedAt = Date.now();
        return clone(cur);
      });
      await this.#d.onTopicMoved?.(topicId, projectId, ctx).catch(() => {});
      await this.#changed();
      return moved;
    });
  }

  restoreTopic(topicId: string, ctx: Context = BG): Promise<P.TopicSummary> {
    return this.#mutate(ctx, async (projects, tx) => {
      const st = await tx.doc(KuloStateDoc);
      const cur = own(st.topics, topicId) ?? err(404, "topic_not_found", "会话不存在。");
      if (cur.projectId) assertProjectBinding(projects, cur.projectId);
      if (cur.deletedAt != null && cur.collaboration) {
        const parentId = cur.collaboration.parentId;
        const parent = parentId ? own(st.topics, parentId) : undefined;
        const mapping = cur.projectId && projects.projectTopics?.[cur.projectId];
        const original = mapping && mapping.topicId === parentId && mapping.grantRevision === cur.collaboration.legacyGrantRevision
          && projects.projects[cur.projectId!]!.grantRevision === mapping.grantRevision
          && parent?.collaboration?.directories?.some(d => d.projectId === cur.projectId && d.grantRevision === mapping.grantRevision);
        if (parentId && (!parent || parent.archived || parent.deletedAt != null || (parent.projectId !== cur.projectId && !original))) {
          err(409, "parent_unavailable", "请先还原所属话题。");
        }
        if (cur.collaboration.members.some(id => (id !== "kulo" && !own(st.workspaceAgents, id))
          || (parent && !(parent.collaboration?.members ?? ["kulo"]).includes(id)))) {
          err(409, "workspace_members_changed", "话题成员已变更，无法还原此会话。");
        }
      }
      delete cur.deletedAt;
      delete cur.deletionId;
      cur.updatedAt = Date.now();
      return clone(cur);
    });
  }

  async searchHistory(projectId: string, query: string, ctx: Context = BG, topicId = "root"): Promise<ProjectHistoryMatch[]> {
    await this.get(projectId, ctx);
    const q = clean(query, "检索内容", 256).toLocaleLowerCase();
    if (this.#d.searchAuthorizedHistory) return this.#d.searchAuthorizedHistory(topicId, projectId, q, ctx);
    const st = await this.#d.harness.snapshot(KuloStateDoc, ctx);
    const matches: ProjectHistoryMatch[] = [];
    for (const topic of vals(st?.topics).filter((t) => t.projectId === projectId && !t.collaboration && t.deletedAt === undefined).sort((a, b) => b.updatedAt - a.updatedAt)) {
      const conv = await this.#d.harness.conversation(topic.conversationId as ConversationId, ctx);
      if (!conv) continue;
      for (let cursor: Parameters<typeof conv.entries>[2]; ;) {
        ctx.abortSignal?.throwIfAborted();
        const page = await conv.entries({ order: "descending" }, 100, cursor, ctx);
        for (const entry of page.items) {
          if (isLegacyInternalUserEntry(entry)) continue;
          const isUser = UserEntry.is(entry) || KuloUserEntry.is(entry);
          if (!isUser && !AssistantEntry.is(entry)) continue;
          const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
          const stored = KuloUserEntry.is(entry) ? entry.data.text : undefined;
          const text = typeof stored === "string" ? stored : typeof content === "string" ? content
            : Array.isArray(content) ? content.flatMap((b) => isRecord(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : []).join("\n") : "";
          if (!isUser && P.isSilentCoordinatorReplyText(text)) continue;
          const at = text.toLocaleLowerCase().indexOf(q);
          if (at >= 0) {
            matches.push({ topicId: topic.id, title: topic.title, entryId: Number(entry.id), role: isUser ? "user" : "assistant", excerpt: text.slice(Math.max(0, at - 120), at + 480) });
            if (matches.length === 20) return matches;
          }
        }
        if (!(cursor = page.next)) break;
      }
    }
    return matches;
  }
}
