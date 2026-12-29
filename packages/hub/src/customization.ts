import syncFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createPublicKey } from "node:crypto";
import {
  RecoveryManager, acquireCustomizationOperationLock, createReleaseManifest, readReleaseManifest, releaseIdentity, validateReleaseManifest, verifyRelease,
  type RecoveryReleaseManifest, type RecoveryReleaseRecord,
} from "@kulo/recovery";
import { redactSecrets, type SourceProposal } from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import { pruneDirectoryEntries } from "./archive-source-installer.js";
import {
  ignoreEnoent, isAbsNonRoot, isCommitHex, isErrCode, kset, mkdirPrivate, parseUrlNoAuth,
  readCheckedJson, readNoFollowFileSync, rmSafe, safeInt, sha256, writePrivateAtomic,
  writePrivateFile, writePrivateJsonAtomic,
} from "./capability-helpers.js";
import type { KuloHubConfig } from "./config.js";
import {
  CustomizationError, assertCustomizationDataCompatibility, cleanupLocalCustomizationExecutions, createLocalCustomizationRunner,
  customizationChanges, customizationEditablePath, customizationIdentifier, customizationPrivateDirectory, customizationSourceFile,
  collectSource, customizationSourceIdentity, customizationTreeHash, prepareCustomizationSource, validateSourceArchiveMeta, type CustomizationFileChange,
  type CustomizationRunner, type CustomizationSource, type CustomizationSourceSnapshot,
} from "./customization-source.js";
import {
  cleanupManagedCustomizationUpdates, customizationSignatureData, fetchSignedCustomizationUpdate, mergeCustomizationChanges,
  readSignedCustomizationUpdate, type SignedCustomizationUpdate,
} from "./customization-updates.js";
import { proxyFetch } from "./http-transport.js";
import { customizationDiff, customizationStep, type CustomizationScope } from "./customization-review.js";
import { proposalSource } from "./customization-proposal.js";
import { inspectCustomizationTarget } from "./customization-status.js";
import { desktopReviewOwner, type AuthorizeReview } from "./customization-owner.js";

export {
  cleanupManagedCustomizationUpdates, customizationSignatureData, fetchSignedCustomizationUpdate, mergeCustomizationChanges,
  readSignedCustomizationUpdate, type SignedCustomizationUpdate,
};

export interface CustomizationCaller {
  id: string; canModify: boolean; evolverBinding?: string;
  resolveTrial?: (trialId: string) => Promise<{ proposal: SourceProposal; digest: string; summary: string }>;
}
export interface KuloCustomizationOptions {
  authorizeReview: AuthorizeReview;
  dataDir: string; stateDir?: string; source?: CustomizationSource; recovery: Pick<RecoveryManager, "inspect" | "stageRelease" | "withdrawCustomization">;
  runner?: CustomizationRunner; trustedUpdateKeys?: Readonly<Record<string, string>>; updateInboxRoot?: string;
  updateFeedUrl?: string; fetch?: typeof fetch; allowLocalFeed?: boolean; shellVersion?: string;
  redact?: (text: string) => string; onChanged?: () => void | Promise<void>; now?: () => number;
}
interface SourceSession {
  formatVersion: 1; id: string; ownerId: string; summary: string; status: "prepared" | "validating" | "validated" | "submitted" | "pending" | "failed" | "cancelled" | "conflict";
  validated?: { sourceDigest: string; manifestDigest: string; baseHash: string };
  inventoryHash?: string;
  trial?: { id: string; digest: string; changesHash?: string };
  revision: number; baseReleaseId: string; officialVersion: string; source: CustomizationSourceSnapshot;
  changedFiles?: string[]; createdAt: number; updatedAt: number; releaseId?: string; error?: string;
}
interface SourceRevision { formatVersion: 1; id: string; sourceCommit?: string; sourceTreeHash: string; changes: CustomizationFileChange[]; createdAt: number }
export interface CustomizationSessionView {
  id: string; summary: string; trialId?: string; status: SourceSession["status"]; revision: number; changedFiles: string[]; releaseId?: string; error?: string;
}

const REQUIRED_CHECKS = ["typecheck", "build", "build:web", "runtime:base-reused", "test", "candidate-test-plan:web-v1", "frontend-regression", "host-native:not-rerun"] as const;
const EDITABLE = kset("prepared failed conflict validated"), ACTIVE_STATUS = kset("prepared validating validated failed conflict");
const CACHE_DIRS = kset("node_modules dist coverage .cache");

function err(code: string, msg: string, status = 409): never {
  throw new CustomizationError(code, msg, status);
}
const isCleanupPending = (e: unknown) => e instanceof CustomizationError && e.code === "customization_cleanup_pending";
async function withCleanup<T>(work: () => Promise<T>, clean: () => Promise<unknown>): Promise<T> {
  let keep = false;
  try {
    return await work();
  } catch (e) {
    keep = isCleanupPending(e);
    throw e;
  } finally {
    if (!keep) await clean();
  }
}
const readJson = (file: string, maxBytes = 8 * 1024 * 1024) =>
  readCheckedJson(file, maxBytes, () => err("customization_record_invalid", "定制记录无效。"), true);
const atomicJson = (file: string, val: unknown) =>
  writePrivateJsonAtomic(file, val, () => err("customization_directory_invalid", "定制目录不可用。"));
const verifyFull = (root: string, manifest: RecoveryReleaseManifest) => verifyRelease(root, manifest, { full: true });
async function verifyBaseline(release: RecoveryReleaseRecord) {
  const manifest = await readReleaseManifest(release.root);
  if (manifest.id !== release.id || manifest.artifactHash !== release.manifest.artifactHash)
    err("customization_base_changed", "基线运行制品身份发生变化，已保留当前版本。");
  await verifyFull(release.root, manifest);
}
const archiveMatches = (src: CustomizationSource, bm: Pick<RecoveryReleaseManifest, "sourceTreeHash" | "sourceCommit">) =>
  !src.archivePath || (Boolean(bm.sourceTreeHash) && src.treeHash === bm.sourceTreeHash && (!bm.sourceCommit || src.commit === bm.sourceCommit));
function clearSource(s: SourceSession) {
  s.source.files = {};
  s.source.scripts = {};
}

export class KuloCustomizationService {
  readonly #o: KuloCustomizationOptions; readonly #root: string; readonly #staging: string; readonly #now: () => number;
  #running?: { id: string; controller: AbortController; promise: Promise<unknown> }; #closed = false;

  constructor(options: KuloCustomizationOptions) {
    if (!isAbsNonRoot(options.dataDir)) err("customization_directory_invalid", "定制数据目录无效。");
    this.#o = options;
    this.#root = path.join(options.dataDir, "customizations");
    this.#staging = path.join(options.dataDir, "staging", "customization");
    this.#now = options.now ?? Date.now;
  }

  #authorize(caller: CustomizationCaller, modify = false): string {
    customizationIdentifier(caller.id);
    if (this.#closed) err("customization_closed", "定制服务已关闭。");
    if (modify && !caller.canModify) err("customization_forbidden", "当前会话没有修改 Kulo 的授权。", 403);
    return caller.id;
  }
  #work = (id: string) => path.join(this.#staging, customizationIdentifier(id));
  #sessionPath = (id: string) => path.join(this.#root, "sessions", `${customizationIdentifier(id)}.json`);
  #redact = (v: string) => (this.#o.redact ?? redactSecrets)(v);
  #downloadOwner = () => sha256(path.resolve(this.#o.dataDir));
  #makeSession(
    id: string, ownerId: string, summary: string, baseReleaseId: string,
    officialVersion: string, source: CustomizationSourceSnapshot,
  ): SourceSession {
    const now = this.#now();
    return {
      formatVersion: 1, id, ownerId, summary, status: "prepared", revision: 1,
      baseReleaseId, officialVersion, source, createdAt: now, updatedAt: now,
    };
  }
  async #activeId() {
    const ptr = await readJson(path.join(this.#root, "active-session.json"), 1000);
    return isRecord(ptr) && typeof ptr.id === "string" ? ptr.id : undefined;
  }
  async #abortRunning(id?: string) {
    if (!this.#running || (id && this.#running.id !== id)) return;
    const op = this.#running;
    op.controller.abort();
    await op.promise.catch(() => {});
  }
  async #save(session: SourceSession) {
    session.updatedAt = this.#now();
    await atomicJson(this.#sessionPath(session.id), session);
    await this.#o.onChanged?.();
  }
  async #session(id: string, caller: CustomizationCaller): Promise<SourceSession> {
    const owner = this.#authorize(caller), raw = await readJson(this.#sessionPath(id));
    if (!isRecord(raw) || raw.formatVersion !== 1 || raw.id !== id || raw.ownerId !== owner || !isRecord(raw.source) || !safeInt(raw.revision))
      err("customization_session_missing", "此定制不属于当前会话或已不可用。", 404);
    return raw as unknown as SourceSession;
  }
  #view = (s: SourceSession): CustomizationSessionView => compact({
    id: s.id, summary: this.#redact(s.summary), status: s.status, revision: s.revision,
    trialId: s.trial?.changesHash ? s.trial.id : undefined, changedFiles: s.changedFiles ?? [], releaseId: s.releaseId, error: s.error ? this.#redact(s.error) : undefined,
  });
  async #effective(): Promise<RecoveryReleaseRecord> {
    const st = await this.#o.recovery.inspect();
    return st.pending ?? st.current ?? err("customization_baseline_missing", "当前安装尚未登记可恢复的运行版本。");
  }
  #officialSource = async (root: string, manifest: Pick<RecoveryReleaseManifest, "version" | "sourceTreeHash" | "sourceCommit">) =>
    validateSourceArchiveMeta(await readJson(path.join(root, "kulo-source.json"), 32 * 1024), root, manifest);

  async #stageSource(
    id: string, srcDef: CustomizationSource, workRoot: string, signal: AbortSignal,
    expectedTreeHash: string | undefined, commitOverride: string | undefined, applied?: RecoveryReleaseRecord["manifest"],
  ) {
    const sourceRoot = path.join(workRoot, "source");
    const snapshot = await prepareCustomizationSource(srcDef, sourceRoot, workRoot, signal, commitOverride);
    if (expectedTreeHash && snapshot.sourceTreeHash !== expectedTreeHash) return { treeMismatch: true as const };
    // New edits start from the chosen version. Official upgrades capture the
    // upstream baseline separately before replaying local changes.
    if (applied?.customizationRevision) {
      const { changes } = await this.#sourceRevision(applied.customizationRevision);
      const { conflicts } = await mergeCustomizationChanges({ sourceRoot, workRoot, changes, signal });
      if (conflicts.length) err("customization_source_conflict", "本机源码与已有定制存在冲突，已保留当前环境。");
      snapshot.files = await collectSource(sourceRoot);
      snapshot.sourceTreeHash = customizationTreeHash(snapshot.files);
      if (snapshot.sourceTreeHash !== applied.sourceTreeHash) return { treeMismatch: true as const };
    }
    const baseRoot = await customizationPrivateDirectory(path.join(this.#root, "bases", id));
    for (const rel of Object.keys(snapshot.files)) {
      try {
        customizationEditablePath(rel);
      } catch (e) {
        if (e instanceof CustomizationError) continue;
        throw e;
      }
      const content = await fs.readFile(path.join(sourceRoot, rel));
      if (content.length > 2 * 1024 * 1024 || content.includes(0)) continue;
      const dest = path.join(baseRoot, rel);
      await mkdirPrivate(path.dirname(dest));
      await writePrivateFile(dest, content);
    }
    return { treeMismatch: false as const, snapshot };
  }

  async #sourceRevision(id: string): Promise<SourceRevision> {
    const raw = await readJson(path.join(this.#root, "revisions", `${customizationIdentifier(id)}.json`), 32 * 1024 * 1024);
    if (!isRecord(raw) || raw.formatVersion !== 1 || raw.id !== id || !Array.isArray(raw.changes))
      err("customization_revision_missing", "定制修订缺失，已保留当前环境。");
    for (const ch of raw.changes) {
      if (!isRecord(ch) || typeof ch.path !== "string" || (ch.before !== null && typeof ch.before !== "string") || (ch.after !== null && typeof ch.after !== "string"))
        err("customization_revision_invalid", "定制修订格式无效。");
      customizationEditablePath(ch.path);
    }
    if (sha256(JSON.stringify([raw.sourceCommit, raw.sourceTreeHash, raw.changes])) !== id)
      err("customization_revision_invalid", "已有定制与记录的修改不符，请重新核对。");
    return raw as unknown as SourceRevision;
  }

  async #exclusive<T>(id: string, op: (signal: AbortSignal) => Promise<T>): Promise<T> {
    customizationIdentifier(id);
    if (this.#running) err("customization_busy", "已有一项定制正在准备，当前版本可继续使用。");
    await customizationPrivateDirectory(this.#root);
    const releaseLock = acquireCustomizationOperationLock(this.#o.dataDir), controller = new AbortController();
    if (this.#closed) {
      releaseLock();
      err("customization_closed", "定制服务已关闭。");
    }
    const promise = Promise.resolve().then(async () => {
      if ((await cleanupLocalCustomizationExecutions(this.#o.dataDir, true)).pending.length)
        err("customization_cleanup_pending", "先前定制进程尚未确认清理，已保留现场并暂停新定制，可通过独立救援修复。");
      if (this.#o.updateInboxRoot) await cleanupManagedCustomizationUpdates({ inboxRoot: this.#o.updateInboxRoot, ownerId: this.#downloadOwner() });
      return op(controller.signal);
    }).finally(() => {
      try {
        releaseLock();
      } finally {
        this.#running = undefined;
      }
    });
    this.#running = { id, controller, promise };
    return promise;
  }

  async status(caller: CustomizationCaller, sessionId?: string) {
    this.#authorize(caller);
    const st = await this.#o.recovery.inspect();
    const id = sessionId ?? await this.#activeId();
    let session: (CustomizationSessionView & Awaited<ReturnType<typeof inspectCustomizationTarget>>) | undefined;
    if (id) {
      // An explicit lookup is scoped to its original conversation and never changes the active draft.
      const raw = sessionId ? await this.#session(sessionId, caller) : await readJson(this.#sessionPath(id));
      if (isRecord(raw) && raw.ownerId === caller.id) {
        const saved = raw as unknown as SourceSession;
        const observed = await inspectCustomizationTarget(this.#o.dataDir, this.#o.recovery, st, saved);
        session = { ...this.#view(saved), ...observed };
      }
    }
    return compact({
      currentVersion: st.current?.manifest.version ?? null, currentReleaseId: st.current?.id ?? null,
      pendingReleaseId: st.pending?.id ?? null, hasPendingUpdate: Boolean(st.pending),
      sourceCustomizationAvailable: Boolean(this.#o.source && this.#o.runner),
      officialUpdatesAvailable: Boolean(this.#o.updateFeedUrl && this.#o.fetch && Object.keys(this.#o.trustedUpdateKeys ?? {}).length && this.#o.runner),
      session,
    });
  }

  async #completedTrial(caller: CustomizationCaller, id: string) {
    if (!caller.evolverBinding || !caller.resolveTrial) err("customization_forbidden", "请在原 Evolver 私聊里核对源码试验。", 403);
    return caller.resolveTrial(id);
  }

  async #draft(id: string, caller: CustomizationCaller) {
    const session = await this.#session(id, caller);
    if (!session.trial) return { session };
    const { digest, summary } = await this.#completedTrial(caller, session.trial.id);
    if (digest !== session.trial.digest) err("customization_review_changed", "原试验附件已变化，请重新核对。");
    return { session, summary };
  }

  async prepare(input: { summary: string; commandId: string; trialId?: string }, caller: CustomizationCaller): Promise<CustomizationSessionView> {
    this.#authorize(caller, true);
    if (!this.#o.source || !this.#o.runner) err("customization_source_unavailable", "当前安装尚未准备匹配的源码定制环境，原版本可继续使用。");
    customizationIdentifier(input.commandId);
    if (typeof input.summary !== "string" || !input.summary.trim() || input.summary.length > 1000)
      err("invalid_customization_summary", "请提供简短的功能修改目标。", 400);
    const id = `custom-${sha256(`${caller.id}\0${input.commandId}`).slice(0, 24)}`;
    if (await readJson(this.#sessionPath(id))) {
      const session = await this.#session(id, caller);
      if (session.summary !== input.summary.trim() || session.trial?.id !== input.trialId) err("customization_command_conflict", "此操作标识已用于另一项定制。");
      return this.#view(session);
    }
    return this.#exclusive(id, async (signal) => {
      let ownsWork = false;
      let unused: SourceSession | undefined;
      try {
        const activeId = await this.#activeId(), active = activeId ? await readJson(this.#sessionPath(activeId)) : undefined;
        if (isRecord(active) && ACTIVE_STATUS.has(String(active.status))) {
          if (active.ownerId !== caller.id) err("customization_busy", "另一会话已有待完成的定制，当前版本可继续使用。");
          const open = active as unknown as SourceSession;
          if (!input.trialId || open.trial?.id === input.trialId) return this.#view((await this.#draft(open.id, caller)).session);
          if (open.status !== "prepared" || open.revision !== 1 || open.changedFiles?.length)
            err("customization_busy", "已有未完成的修改。请先核对原副本，再准备其他方案。");
          unused = open;
        }
        const trial = input.trialId ? await this.#completedTrial(caller, input.trialId) : undefined;
        if (trial) for (const edit of trial.proposal.edits) customizationEditablePath(edit.path);
        const release = await this.#effective(), workRoot = await customizationPrivateDirectory(this.#work(id));
        ownsWork = true;
        const base = (await this.#o.recovery.inspect()).releases.find((r) => r.id === (release.manifest.baseReleaseId ?? release.id));
        const packaged = base ? await this.#officialSource(base.root, base.manifest) : undefined;
        const source = packaged ?? this.#o.source!, bm = base?.manifest ?? release.manifest;
        if (!packaged && !archiveMatches(source, bm)) err("customization_source_unavailable", "当前尚未准备与运行版本匹配的源码归档。");
        const targetCommit = !source.archivePath && bm.sourceCommit && (bm.sourceCommit !== source.commit || (bm.sourceTreeHash && source.treeHash && bm.sourceTreeHash !== source.treeHash))
          ? bm.sourceCommit : undefined;
        const prep = await this.#stageSource(id, source, workRoot, signal, bm.sourceTreeHash, targetCommit, release.manifest);
        if (prep.treeMismatch) err("source_version_changed", "候选源码与运行基线的实际源树不一致。");
        const session = this.#makeSession(id, caller.id, input.summary.trim(), release.id, release.manifest.version, prep.snapshot);
        if (trial && input.trialId) {
          // Assemble the entire proposal on an unpublished copy. Never merge it
          // into a work in progress or treat the comparison as approval.
          const root = path.join(workRoot, "source");
          const edits = await proposalSource(root, session.source, this.#redact).materialize(trial.proposal);
          for (const edit of edits) await writePrivateAtomic(await customizationSourceFile(root, edit.path), edit.text);
          const changes = await customizationChanges(root, path.join(this.#root, "bases", id), session.source);
          session.changedFiles = changes.map(c => c.path);
          session.trial = { id: input.trialId, digest: trial.digest, changesHash: sha256(JSON.stringify(changes)) };
        }
        await this.#save(session);
        await atomicJson(path.join(this.#root, "active-session.json"), { id });
        if (unused) await this.#discard(unused);
        return this.#view(session);
      } catch (e) {
        if (ownsWork && !isCleanupPending(e) && !await readJson(this.#sessionPath(id))) await this.#releaseWorkspace(id);
        throw e;
      }
    });
  }

  async proposalSource(sessionId: string, caller: CustomizationCaller) {
    this.#authorize(caller, true);
    if (!caller.evolverBinding) err("customization_forbidden", "请在 Evolver 私聊中核对工程方案。", 403);
    const { session } = await this.#draft(sessionId, caller);
    if (!EDITABLE.has(session.status)) err("customization_not_ready", "当前草稿不能用于查看源码。");
    return { baseReleaseId: session.baseReleaseId,
      ...proposalSource(path.join(this.#work(session.id), "source"), session.source, this.#redact) };
  }

  async read(sessionId: string, relative: string, caller: CustomizationCaller) {
    const { session } = await this.#draft(sessionId, caller);
    customizationEditablePath(relative);
    const file = await customizationSourceFile(path.join(this.#work(session.id), "source"), relative);
    if ((await fs.stat(file)).size > 2 * 1024 * 1024) err("customization_file_limit", "候选文本文件过大。");
    const content = await fs.readFile(file, "utf8");
    if (content.includes("\0")) err("customization_binary_change", "此入口只读取文本源码。");
    return { sessionId, path: relative, revision: session.revision, content: this.#redact(content) };
  }

  async write(sessionId: string, relative: string, content: string | null, expectedRevision: number, caller: CustomizationCaller) {
    this.#authorize(caller, true);
    return this.#exclusive(sessionId, async () => {
      const { session } = await this.#draft(sessionId, caller);
      customizationEditablePath(relative);
      if (!EDITABLE.has(session.status) || session.revision !== expectedRevision) err("customization_revision_conflict", "候选已变化或正在验证，请重新读取。");
      if (content !== null && (typeof content !== "string" || Buffer.byteLength(content) > 2 * 1024 * 1024 || content.includes("\0")))
        err("customization_file_limit", "候选源码内容无效或过大。", 400);
      const file = await customizationSourceFile(path.join(this.#work(session.id), "source"), relative, content !== null);
      assertCustomizationDataCompatibility(relative, await ignoreEnoent(fs.readFile(file, "utf8")) ?? null, content);
      if (content === null) await fs.rm(file);
      else await writePrivateAtomic(file, content);
      const changed = new Set(session.changedFiles ?? []);
      if ((content === null ? undefined : sha256(content)) === session.source.files[relative]) changed.delete(relative);
      else changed.add(relative);
      Object.assign(session, { changedFiles: [...changed].sort(), revision: session.revision + 1, status: "prepared" as const });
      delete session.validated;
      // Manual edits invalidate the comparison, not the original attachment's access rules.
      if (session.trial) delete session.trial.changesHash;
      delete session.error;
      await this.#save(session);
      return this.#view(session);
    });
  }

  async #revision(session: SourceSession, changes: CustomizationFileChange[], parentRevision?: string) {
    const { sourceCommit } = session.source;
    let { sourceTreeHash } = session.source;
    // Reviews describe one step. Recovery and future upgrades replay one
    // cumulative edit per file against the official release.
    if (parentRevision) {
      const parent = await this.#sourceRevision(parentRevision);
      sourceTreeHash = parent.sourceTreeHash;
      const files = new Map(parent.changes.map(c => [c.path, c]));
      for (const change of changes) {
        const prior = files.get(change.path);
        const before = prior ? prior.before : change.before;
        if (before === change.after) files.delete(change.path);
        else files.set(change.path, { path: change.path, before, after: change.after });
      }
      if (!files.size) return undefined;
      changes = [...files.keys()].sort().map(path => files.get(path)!);
    }
    const id = sha256(JSON.stringify([sourceCommit, sourceTreeHash, changes]));
    const rev: SourceRevision = { formatVersion: 1, id, sourceCommit, sourceTreeHash, changes, createdAt: this.#now() };
    if (Buffer.byteLength(JSON.stringify(rev)) > 16 * 1024 * 1024) err("customization_revision_limit", "本次源码修订超过本地历史大小限制。");
    const file = path.join(this.#root, "revisions", `${id}.json`);
    if (!await readJson(file, 32 * 1024 * 1024)) await atomicJson(file, rev);
    return id;
  }

  #sourceDigest(session: SourceSession, changes: CustomizationFileChange[]) {
    return sha256(JSON.stringify([session.id, session.ownerId, session.summary, session.revision,
      session.baseReleaseId, session.source.sourceCommit, session.source.sourceTreeHash, changes, ...(session.trial ? [session.trial] : [])]));
  }

  async #withdrawal(session: SourceSession) {
    const state = await this.#o.recovery.inspect();
    const selected = state.pending ?? state.current, previous = state.releases.find(r => r.id === session.baseReleaseId);
    const approved = session.validated;
    if (!approved || !state.current || !selected?.managed || selected.id !== session.releaseId ||
        selected.manifest.inventoryHash !== session.inventoryHash || selected.withdrawnAt !== undefined ||
        !previous || previous.withdrawnAt !== undefined || previous.status === "failed" ||
        previous.manifest.artifactHash !== approved.baseHash) {
      err("customization_review_changed", "这份界面已不再是下次启动的选择，或原版不可用。请先核对运行状态。");
    }
    const files = async (rev?: string) => rev ? (await this.#sourceRevision(rev)).changes : [];
    const changes = customizationStep(await files(previous.manifest.customizationRevision), await files(selected.manifest.customizationRevision));
    if (!changes.length || this.#sourceDigest(session, changes) !== approved.sourceDigest)
      err("customization_review_changed", "无法还原这次确认的差异，请用独立救援工具核对。");
    const scope: CustomizationScope = {
      operation: "withdraw", baseReleaseId: selected.id, baseHash: selected.manifest.artifactHash,
      sourceDigest: approved.sourceDigest,
      withdrawal: { currentId: state.current.id, releaseId: selected.id, inventoryHash: selected.manifest.inventoryHash,
        previousId: previous.id, previousInventoryHash: previous.manifest.inventoryHash },
      artifact: { releaseId: previous.id, hash: previous.manifest.artifactHash, manifestDigest: previous.manifest.inventoryHash, checks: [] },
    };
    const context = `撤回 ${scope.baseHash.slice(0, 12)} → ${previous.manifest.artifactHash.slice(0, 12)}\n`;
    const diff = customizationDiff(changes.map(({ path, before, after }) => ({ path, before: after, after: before })), this.#redact, context);
    return { session, scope, changes, release: previous, manifest: undefined, diff };
  }

  async #review(id: string, caller: CustomizationCaller, intent?: "withdraw") {
    const { session, summary } = await this.#draft(id, caller);
    if (intent === "withdraw") return this.#withdrawal(session);
    if (!this.#o.runner || !EDITABLE.has(session.status) || await this.#activeId() !== session.id)
      err("customization_not_ready", "此定制已失效或尚不能验证。");
    const release = await this.#effective();
    if (session.baseReleaseId !== release.id || (release.manifest.sourceTreeHash && session.source.sourceTreeHash !== release.manifest.sourceTreeHash))
      err("customization_base_changed", "运行版本已变化，请重新准备。");
    const root = this.#work(session.id);
    const changes = await customizationChanges(path.join(root, "source"), path.join(this.#root, "bases", session.id), session.source);
    if (!changes.length) err("customization_unchanged", "候选没有实际源码修改。");
    let context = "";
    if (session.trial?.changesHash) {
      if (session.trial.changesHash !== sha256(JSON.stringify(changes)))
        err("customization_review_changed", "副本与原试验方案不再一致，请重新核对。");
      context = `原试验方案 ${session.trial.digest.slice(0, 12)} · 仅供对照\n${summary}\n\n本机实际差异\n`;
    }
    const sourceDigest = this.#sourceDigest(session, changes);
    const scope: CustomizationScope = {
      operation: "validate", sourceDigest, baseReleaseId: release.id, baseHash: release.manifest.artifactHash,
    };
    let manifest: RecoveryReleaseManifest | undefined;
    if (session.status === "validated") {
      manifest = validateReleaseManifest(await readJson(path.join(root, "candidate.json"), 32 * 1024 * 1024));
      const manifestDigest = sha256(JSON.stringify(manifest));
      if (!session.validated || sourceDigest !== session.validated.sourceDigest || manifestDigest !== session.validated.manifestDigest
          || scope.baseHash !== session.validated.baseHash)
        err("customization_review_changed", "已验证的候选已变化，请重新准备。");
      scope.operation = "apply";
      scope.artifact = { releaseId: manifest.id, hash: manifest.artifactHash, checks: manifest.checks, manifestDigest };
    }
    return { session, scope, manifest, changes, release, diff: customizationDiff(changes, this.#redact, context) };
  }

  async review(sessionId: string, caller: CustomizationCaller, intent?: "withdraw") {
    this.#authorize(caller, true);
    const { session, scope, changes, diff } = await this.#review(sessionId, caller, intent);
    return { ...this.#view(session), changedFiles: changes.map(c => c.path), scope, diff };
  }

  async executeReview(sessionId: string, caller: CustomizationCaller, expected: CustomizationScope, beforeExecute?: () => Promise<void>) {
    this.#authorize(caller, true);
    return this.#exclusive(sessionId, async signal => {
      const pin = JSON.stringify(expected);
      const current = async () => {
        const review = await this.#review(sessionId, caller, expected.operation === "withdraw" ? "withdraw" : undefined);
        if (JSON.stringify(review.scope) !== pin) err("customization_review_changed", "本次确认与候选不匹配，请重新核对。");
        return review;
      };
      const review = await current();
      const approved = await this.#o.authorizeReview({ scope: review.scope, diff: review.diff }, signal);
      signal.throwIfAborted();
      if (approved !== true) err("customization_owner_cancelled", "已取消本机确认。本次未执行，已保留副本。", 403);
      // A human decision can outlive the card, the agent binding, or the source it described.
      const { session, scope, manifest, release } = await current();
      const payload = path.join(this.#work(sessionId), "payload");
      if (manifest || scope.withdrawal) await verifyBaseline(release);
      if (manifest) await verifyFull(payload, manifest);
      signal.throwIfAborted();
      await beforeExecute?.();
      signal.throwIfAborted();
      if (scope.withdrawal) {
        await this.#o.recovery.withdrawCustomization(scope.withdrawal);
        return { ...this.#view(session), result: scope.withdrawal.currentId === scope.withdrawal.previousId
          ? "已撤回，保留当前界面。" : "已安排下次启动切回修改前的界面。" };
      }
      return manifest ? this.#stage(session, payload, manifest, signal) : this.#validate(session, signal, scope);
    });
  }

  async #buildAndStage(session: SourceSession, signal: AbortSignal, baseReleaseId?: string, review?: CustomizationScope) {
    const runner = this.#o.runner!, workRoot = this.#work(session.id);
    const sourceRoot = path.join(workRoot, "source"), outputRoot = path.join(workRoot, "payload"), baseDir = path.join(this.#root, "bases", session.id);
    const changes = await customizationChanges(sourceRoot, baseDir, session.source);
    if (!changes.length) err("customization_unchanged", "候选没有实际源码修改。");
    if (review && this.#sourceDigest(session, changes) !== review.sourceDigest)
      err("customization_review_changed", "源码已变化，请重新核对。");
    session.status = "validating";
    session.changedFiles = changes.map((c) => c.path);
    delete session.error;
    await this.#save(session);
    await rmSafe(outputRoot);
    const assertBase = (rel: RecoveryReleaseRecord | null | undefined) => rel && rel.id === session.baseReleaseId
      && (!review || review.baseHash === rel.manifest.artifactHash)
      ? rel : err("customization_base_changed", "运行版本在验证期间已更新，请重新准备。");
    const st = await this.#o.recovery.inspect(), prepBase = assertBase(st.pending ?? st.current);
    const foundationId = baseReleaseId ?? prepBase.manifest.baseReleaseId ?? prepBase.id;
    const foundation = st.releases.find((r) => r.id === foundationId) ?? err("customization_base_missing", "定制基线制品已不可用，已保留当前运行版本。");
    await verifyBaseline(foundation);
    const build = await runner.build({ workRoot, sourceRoot, outputRoot, basePayloadRoot: foundation.root, baseReleaseId: foundationId, signal });
    if (!REQUIRED_CHECKS.every((c) => build.checks.includes(c))) err("customization_validation_missing", "源码定制缺少本阶段必要验证结果。");
    if (JSON.stringify(await customizationChanges(sourceRoot, baseDir, session.source)) !== JSON.stringify(changes))
      err("customization_source_changed", "验证期间源码发生变化，请重新验证。");
    const customizationRevision = await this.#revision(session, changes, review ? prepBase.manifest.customizationRevision : undefined);
    const eff = assertBase(await this.#effective());
    const { protocolVersion, dataVersion, minDataVersion, maxDataVersion } = eff.manifest;
    const { storageFormat } = foundation.manifest;
    let manifest = await createReleaseManifest(outputRoot, {
      version: session.officialVersion, kind: "custom", sourceCommit: session.source.sourceCommit,
      sourceTreeHash: (await customizationSourceIdentity(sourceRoot)).treeHash,
      baseReleaseId: foundationId, customizationRevision, shellVersion: this.#o.shellVersion ?? eff.manifest.shellVersion,
      protocolVersion, dataVersion, minDataVersion, maxDataVersion,
      ...(storageFormat ? { storageFormat } : {}),
      checks: [...build.checks, `validation-base:${foundationId}`],
    });
    await verifyFull(outputRoot, manifest);
    const probe = await runner.probe({ workRoot, payloadRoot: outputRoot, runtimeEntry: manifest.runtimeEntry, webDir: manifest.webDir, signal });
    await verifyFull(outputRoot, manifest);
    const validatedHash = manifest.artifactHash;
    manifest = await createReleaseManifest(outputRoot, { ...manifest, checks: [...manifest.checks, ...probe.checks] });
    if (manifest.artifactHash !== validatedHash) err("customization_artifact_changed", "验证后的运行制品发生变化，请重新验证。");
    await verifyFull(outputRoot, manifest);
    if (review) {
      signal.throwIfAborted();
      await atomicJson(path.join(workRoot, "candidate.json"), manifest);
      session.validated = { sourceDigest: review.sourceDigest, manifestDigest: sha256(JSON.stringify(manifest)), baseHash: review.baseHash };
      session.status = "validated";
      await this.#save(session);
      return { ...this.#view(session), result: "验证已通过，尚未安排生效。" };
    }
    return this.#stage(session, outputRoot, manifest, signal);
  }

  async #stage(session: SourceSession, outputRoot: string, manifest: RecoveryReleaseManifest, signal: AbortSignal) {
    if (signal.aborted) throw new DOMException("定制操作已取消。", "AbortError");
    const approved = releaseIdentity(manifest);
    // Persist the approved target before crossing the recovery boundary.
    // A missing receipt permits inspection, never a second dispatch.
    session.status = "submitted";
    session.releaseId = approved.id;
    session.inventoryHash = approved.inventoryHash;
    await this.#save(session);
    signal.throwIfAborted();
    await this.#o.recovery.stageRelease(outputRoot, manifest, { schedule: true, expectedBaseId: session.baseReleaseId });
    session.status = "pending";
    clearSource(session);
    await this.#save(session);
    await this.#releaseWorkspace(session.id);
    await this.#prune();
    return { ...this.#view(session), result: "准备完成，下次打开时生效。" };
  }

  async #validate(session: SourceSession, signal: AbortSignal, review: CustomizationScope) {
    try {
      return await this.#buildAndStage(session, signal, undefined, review);
    } catch (e) {
      session.status = signal.aborted ? "cancelled" : "failed";
      session.error = this.#redact(e instanceof Error ? e.message : "定制未完成。");
      await this.#save(session);
      if (!isCleanupPending(e)) await this.#releaseBuildCache(session.id);
      throw e;
    }
  }

  async installOfficial(packageName: string | undefined, caller: CustomizationCaller): Promise<unknown> {
    this.#authorize(caller, true);
    const dl = !packageName;
    if (!dl) customizationIdentifier(packageName);
    if (!this.#o.updateInboxRoot || !this.#o.runner || (dl && (!this.#o.updateFeedUrl || !this.#o.fetch))) {
      err("official_updates_unconfigured", "当前安装包尚未配置可信官方更新来源。");
    }
    return this.#exclusive(dl ? "official-download" : `official-${sha256(packageName!).slice(0, 24)}`, async (signal) => {
      let downloaded: string | undefined;
      return withCleanup(async () => {
        if (dl) {
          downloaded = await fetchSignedCustomizationUpdate({
            feedUrl: this.#o.updateFeedUrl!, inboxRoot: this.#o.updateInboxRoot!, trustedKeys: this.#o.trustedUpdateKeys ?? {},
            fetch: this.#o.fetch!, signal, allowLocalFeed: this.#o.allowLocalFeed, ownerId: this.#downloadOwner(),
          });
        }
        return this.#installOfficialPackage(downloaded ?? packageName!, caller, signal);
      }, () => downloaded
        ? cleanupManagedCustomizationUpdates({ inboxRoot: this.#o.updateInboxRoot!, ownerId: this.#downloadOwner(), packageName: downloaded })
        : Promise.resolve());
    });
  }

  async #installOfficialPackage(packageName: string, caller: CustomizationCaller, signal: AbortSignal): Promise<unknown> {
    const id = `update-${sha256(packageName).slice(0, 24)}`, cur = await this.#effective();
    const { root, envelope } = await readSignedCustomizationUpdate({
      inboxRoot: this.#o.updateInboxRoot!, packageName, trustedKeys: this.#o.trustedUpdateKeys ?? {},
    });
    if (envelope.manifest.dataVersion !== cur.manifest.dataVersion ||
        envelope.manifest.storageFormat !== cur.manifest.storageFormat)
      err("customization_data_migration_unsupported", "此更新需要数据格式迁移，当前安装尚未支持安全迁移，已保留当前版本。");
    const workRoot = await customizationPrivateDirectory(this.#work(id));
    return withCleanup(async () => {
      const probe = await this.#o.runner!.probe({
        workRoot, payloadRoot: root, runtimeEntry: envelope.manifest.runtimeEntry, webDir: envelope.manifest.webDir, signal,
      });
      if (!probe.checks.length) err("customization_validation_missing", "更新缺少本机运行验证。");
      if (cur.manifest.customizationRevision) {
        const packaged = await this.#officialSource(root, envelope.manifest), fb = this.#o.source;
        const srcDef = packaged ?? (fb && archiveMatches(fb, envelope.manifest) ? fb : undefined);
        const defer = (reason: string, extra?: Record<string, unknown>) =>
          ({ status: "deferred", result: "本次更新暂未应用，当前定制可继续使用。", reason, ...extra });
        if (!srcDef || (!srcDef.archivePath && !envelope.manifest.sourceCommit)) return defer("matching-source-unavailable");
        const prep = await this.#stageSource(
          id, srcDef, workRoot, signal, envelope.manifest.sourceTreeHash,
          srcDef.archivePath ? undefined : envelope.manifest.sourceCommit,
        );
        if (prep.treeMismatch) return defer("matching-source-unavailable");
        const { changes } = await this.#sourceRevision(cur.manifest.customizationRevision);
        const { conflicts } = await mergeCustomizationChanges({ sourceRoot: path.join(workRoot, "source"), workRoot, changes, signal });
        if (conflicts.length) return defer("source-conflict", { conflicts });
        const official = await this.#o.recovery.stageRelease(root, envelope.manifest, { schedule: false });
        const session = this.#makeSession(id, caller.id, "保留定制升级", cur.id, envelope.manifest.version, prep.snapshot);
        await this.#save(session);
        return this.#buildAndStage(session, signal, official.id);
      }
      if (signal.aborted) throw new DOMException("更新已取消。", "AbortError");
      const rec = await this.#o.recovery.stageRelease(root, envelope.manifest, { schedule: true, expectedBaseId: cur.id });
      return { status: "pending", releaseId: rec.id, result: "更新准备完成，下次打开时生效。" };
    }, () => this.#releaseWorkspace(id));
  }

  async cancel(sessionId: string, caller: CustomizationCaller) {
    this.#authorize(caller, true);
    await this.#session(sessionId, caller);
    await this.#abortRunning(sessionId);
    const session = await this.#session(sessionId, caller), pending = (await this.#o.recovery.inspect()).pending;
    if (session.status === "submitted")
      err("customization_handoff_unconfirmed", "生效请求缺少回执，请核对实际版本后通过恢复入口处理。");
    if (session.status === "pending" || (pending && pending.id !== session.baseReleaseId))
      err("customization_already_staged", "启动选择已提交。请先核对状态，若要撤回已批准的界面改动，可请求 withdraw 并由用户确认。");
    return this.#discard(session);
  }

  async #discard(session: SourceSession) {
    session.status = "cancelled";
    session.revision++;
    clearSource(session);
    await this.#save(session);
    await this.#releaseWorkspace(session.id);
    await this.#prune();
    return this.#view(session);
  }

  async #releaseWorkspace(id: string) {
    await rmSafe(this.#work(id));
    await rmSafe(path.join(this.#root, "bases", id));
  }
  async #releaseBuildCache(id: string) {
    const root = this.#work(id);
    for (const name of ["payload", ".store", ".tmp"]) await rmSafe(path.join(root, name));
    const walk = async (dir: string) => {
      for (const e of await ignoreEnoent(fs.readdir(dir, { withFileTypes: true })) ?? []) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const ch = path.join(dir, e.name);
        if (CACHE_DIRS.has(e.name)) await rmSafe(ch);
        else await walk(ch);
      }
    };
    await walk(path.join(root, "source"));
  }
  async #prune() {
    const st = await this.#o.recovery.inspect(), prot = new Set(st.protectedReleaseIds), activeId = await this.#activeId();
    const retained = new Set(st.releases.filter((r) => prot.has(r.id)).map((r) => r.manifest.customizationRevision).filter((v): v is string => Boolean(v)));
    const now = this.#now(), maxAgeMs = 90 * 86_400_000;
    await pruneDirectoryEntries(path.join(this.#root, "revisions"), /^[a-f0-9]{64}\.json$/, {
      maxCount: 200, maxBytes: 64 * 1024 * 1024, maxAgeMs, now, keep: (id) => retained.has(id), countKept: true,
    });
    await pruneDirectoryEntries(path.join(this.#root, "sessions"), /^(?:custom|update)-[a-f0-9]{24}\.json$/, {
      maxCount: 200, maxBytes: 4 * 1024 * 1024, maxAgeMs, now, keep: (id) => id === activeId || id === this.#running?.id,
    });
  }
  async close(): Promise<void> {
    this.#closed = true;
    await this.#abortRunning();
  }
}

function readHostFile(root: string, filename: string, manifest: RecoveryReleaseManifest): unknown | undefined {
  let bytes: Buffer;
  try {
    bytes = readNoFollowFileSync(path.join(root, filename), {
      maxSize: 64 * 1024,
      onBad: () => {
        throw new Error("受信桌面元信息不可用。");
      },
    });
  } catch (e) {
    if (isErrCode(e, "ENOENT")) return undefined;
    throw e;
  }
  const exp = manifest.files.find((e) => e.path === filename && e.kind === "file");
  if (!exp || exp.sha256 !== sha256(bytes)) throw new Error("桌面元信息与已验证制品不匹配。");
  return JSON.parse(bytes.toString("utf8"));
}

function readHostMetadata(root: string, manifest: RecoveryReleaseManifest) {
  const input = readHostFile(root, "kulo-update-trust.json", manifest);
  if (input === undefined) return { keys: {} as Record<string, string> };
  if (!isRecord(input) || input.formatVersion !== 1) throw new Error("更新信任配置格式或版本无效。");
  const rawKeys = input.keys ?? {}, keys: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!isRecord(rawKeys) || Object.keys(rawKeys).length > 16) throw new Error("更新信任公钥配置无效。");
  for (const [id, pem] of Object.entries(rawKeys)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id) || typeof pem !== "string" || pem.length > 8192 || createPublicKey(pem).asymmetricKeyType !== "ed25519")
      throw new Error("更新信任公钥无效。");
    keys[id] = pem;
  }
  let feedUrl: string | undefined, feedUrls: string[] | undefined, source: { repositoryUrl: string; commit: string; version: string } | undefined;
  const badFeed = (): never => { throw new Error("官方更新必须使用不含凭据的固定 HTTPS 地址。"); };
  if (input.feedUrl !== undefined) {
    if (typeof input.feedUrl !== "string" || input.feedUrl.length > 2048) throw new Error("官方更新地址无效。");
    feedUrl = parseUrlNoAuth(input.feedUrl, badFeed, { httpsOnly: true }).href;
  }
  if (input.feedUrls !== undefined) {
    if (!Array.isArray(input.feedUrls) || input.feedUrls.length > 8) throw new Error("官方更新地址列表无效。");
    feedUrls = input.feedUrls.map((raw) => {
      if (typeof raw !== "string" || raw.length > 2048) throw new Error("官方更新地址无效。");
      return parseUrlNoAuth(raw, badFeed, { httpsOnly: true }).href;
    });
  }
  if (input.macTeamId !== undefined && (typeof input.macTeamId !== "string" || !/^[A-Z0-9]{10}$/.test(input.macTeamId))) {
    throw new Error("macOS 签名团队标识无效。");
  }
  if (input.source !== undefined) {
    if (!isRecord(input.source) || typeof input.source.repositoryUrl !== "string" || !isCommitHex(input.source.commit) || typeof input.source.version !== "string" || !input.source.version.trim() || input.source.version.length > 80)
      throw new Error("官方源码配置不完整。");
    function badRepo(): never {
      throw new Error("官方源码必须使用固定的公开 GitHub 仓库地址。");
    }
    const url = parseUrlNoAuth(input.source.repositoryUrl, badRepo, { httpsOnly: true, allowPort: false });
    if (url.hostname !== "github.com" || !/^\/[\w.-]+\/[\w.-]+(?:\.git)?\/?$/.test(url.pathname)) badRepo();
    source = { repositoryUrl: url.href, commit: input.source.commit, version: input.source.version };
  }
  return compact({ keys, source, feedUrl: feedUrl ?? feedUrls?.[0], feedUrls });
}

export async function createDesktopCustomizationService(config: KuloHubConfig, redact: (text: string) => string): Promise<KuloCustomizationService> {
  const host = config.customization;
  if (!host) throw new Error("当前实例没有受管桌面运行环境。");
  if ([host.dataDir, host.appRoot, host.nodePath, host.trustedRoot ?? host.appRoot, ...(host.sourceRoot ? [host.sourceRoot] : [])].some((v) => !isAbsNonRoot(v)))
    throw new Error("桌面定制路径无效。");
  if (path.resolve(config.stateDir) !== path.join(path.resolve(host.dataDir), "hub")) throw new Error("定制环境与当前数据目录不匹配。");
  const trustedRoot = syncFs.realpathSync(host.trustedRoot ?? host.appRoot);
  const trustedManifest = await readReleaseManifest(trustedRoot), meta = readHostMetadata(trustedRoot, trustedManifest);
  const recovery = new RecoveryManager(host.dataDir, { shellVersion: host.shellVersion }), state = await recovery.inspect();
  const eff = state.pending ?? state.current;
  const basis = eff?.manifest.baseReleaseId ? state.releases.find((r) => r.id === eff.manifest.baseReleaseId) : eff;
  if (eff?.manifest.baseReleaseId && !basis) throw new Error("此定制的源码基线缺失，已保留当前运行版本，请先检查恢复资料。");
  const basisRoot = basis?.root ?? trustedRoot;
  const manifest = basisRoot === trustedRoot ? trustedManifest : await readReleaseManifest(basisRoot);
  const repo = meta.source?.repositoryUrl;
  const selected = host.sourceRoot
    ? compact({ directory: syncFs.realpathSync(host.sourceRoot), version: manifest.version, commit: manifest.sourceCommit, treeHash: manifest.sourceTreeHash, repositoryUrl: repo })
    : validateSourceArchiveMeta(readHostFile(basisRoot, "kulo-source.json", manifest), basisRoot, manifest, true)
      ?? (meta.source && (manifest.sourceCommit || meta.source.version === manifest.version)
        ? compact({ ...meta.source, version: manifest.version, commit: manifest.sourceCommit ?? meta.source.commit, treeHash: manifest.sourceTreeHash }) : undefined);
  return new KuloCustomizationService({
    authorizeReview: desktopReviewOwner(trustedRoot, host.nodePath),
    dataDir: host.dataDir, stateDir: config.stateDir, recovery, shellVersion: host.shellVersion,
    source: selected && repo ? { ...selected, repositoryUrl: repo } : selected,
    runner: createLocalCustomizationRunner({ nodePath: host.nodePath, dataDir: host.dataDir, trustedRoot }),
    trustedUpdateKeys: meta.keys, updateFeedUrl: meta.feedUrl, fetch: proxyFetch,
    updateInboxRoot: path.join(host.dataDir, "updates", "inbox"), redact,
  });
}
