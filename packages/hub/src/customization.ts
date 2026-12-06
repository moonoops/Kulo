import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  acquireCustomizationOperationLock, createReleaseManifest, readReleaseManifest, verifyRelease,
  type RecoveryManager, type RecoveryReleaseManifest, type RecoveryReleaseRecord,
} from "@kulo/recovery";
import { redactSecrets } from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import {
  ignoreEnoent, isRegularFile, kset, mkdirPrivate, readCheckedJson, rmSafe,
  sha256, writePrivateFile, writePrivateJsonAtomic,
} from "./capability-helpers.js";
import {
  CustomizationError, assertCustomizationDataCompatibility, cleanupLocalCustomizationExecutions,
  customizationChanges, customizationEditablePath, customizationIdentifier, customizationPrivateDirectory,
  customizationSourceFile, customizationSourceIdentity, prepareCustomizationSource, validateSourceArchiveMeta,
  type CustomizationFileChange, type CustomizationRunner, type CustomizationSource, type CustomizationSourceSnapshot,
} from "./customization-source.js";
import {
  cleanupManagedCustomizationUpdates, fetchSignedCustomizationUpdate,
  mergeCustomizationChanges, readSignedCustomizationUpdate,
} from "./customization-updates.js";

export interface CustomizationCaller { id: string; canModify: boolean }
export interface KuloCustomizationOptions {
  dataDir: string; stateDir?: string; source?: CustomizationSource;
  recovery: Pick<RecoveryManager, "inspect" | "stageRelease" | "schedule">;
  runner?: CustomizationRunner; trustedUpdateKeys?: Readonly<Record<string, string>>;
  updateInboxRoot?: string; updateFeedUrl?: string; fetch?: typeof fetch; allowLocalFeed?: boolean;
  shellVersion?: string; redact?: (text: string) => string; onChanged?: () => void | Promise<void>; now?: () => number;
}
interface SourceSession {
  formatVersion: 1; id: string; ownerId: string; summary: string;
  status: "prepared" | "validating" | "pending" | "failed" | "cancelled" | "conflict";
  revision: number; baseReleaseId: string; officialVersion: string;
  source: CustomizationSourceSnapshot; changedFiles?: string[];
  createdAt: number; updatedAt: number; releaseId?: string; error?: string;
}
interface SourceRevision {
  formatVersion: 1; id: string; sourceCommit?: string; sourceTreeHash: string;
  changes: CustomizationFileChange[]; createdAt: number;
}
export interface CustomizationSessionView {
  id: string; summary: string; status: SourceSession["status"]; revision: number;
  changedFiles: string[]; releaseId?: string; error?: string;
}

const REQUIRED_CHECKS = [
  "typecheck", "build", "build:web", "runtime:base-reused", "test",
  "candidate-test-plan:web-v1", "frontend-regression", "host-native:not-rerun",
] as const;
const EDITABLE = kset("prepared failed conflict"), ACTIVE_STATUS = kset("prepared validating failed conflict");
const CACHE_DIRS = kset("node_modules dist coverage .cache");
function err(code: string, msg: string, status = 409): never { throw new CustomizationError(code, msg, status); }
const isCleanupPending = (e: unknown) => e instanceof CustomizationError && e.code === "customization_cleanup_pending";
const readJson = (file: string, maxBytes = 8 * 1024 * 1024) =>
  readCheckedJson(file, maxBytes, () => err("customization_record_invalid", "定制记录无效。"), true);
const atomicJson = (file: string, val: unknown) =>
  writePrivateJsonAtomic(file, val, () => err("customization_directory_invalid", "定制目录不可用。"));
const verifyFull = (root: string, manifest: RecoveryReleaseManifest) => verifyRelease(root, manifest, { full: true });
const archiveMatches = (
  src: CustomizationSource, bm: Pick<RecoveryReleaseManifest, "sourceTreeHash" | "sourceCommit">,
) => !src.archivePath || (
  Boolean(bm.sourceTreeHash) && src.treeHash === bm.sourceTreeHash && (!bm.sourceCommit || src.commit === bm.sourceCommit)
);
const clearSource = (s: SourceSession) => { s.source.files = {}; s.source.scripts = {}; };

export class KuloCustomizationService {
  readonly #o: KuloCustomizationOptions;
  readonly #root: string;
  readonly #staging: string;
  readonly #now: () => number;
  #running?: { id: string; controller: AbortController; promise: Promise<unknown> };
  #closed = false;

  constructor(options: KuloCustomizationOptions) {
    if (!path.isAbsolute(options.dataDir) || path.parse(options.dataDir).root === options.dataDir) {
      err("customization_directory_invalid", "定制数据目录无效。");
    }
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
    officialVersion: string, source: CustomizationSourceSnapshot, changedFiles?: string[],
  ): SourceSession {
    const now = this.#now();
    return {
      formatVersion: 1, id, ownerId, summary, status: "prepared", revision: 1,
      baseReleaseId, officialVersion, source, ...(changedFiles ? { changedFiles } : {}),
      createdAt: now, updatedAt: now,
    };
  }

  async #activeId(): Promise<string | undefined> {
    const ptr = await readJson(path.join(this.#root, "active-session.json"), 1000);
    return isRecord(ptr) && typeof ptr.id === "string" ? ptr.id : undefined;
  }
  async #abortRunning(id?: string) {
    if (!this.#running || (id && this.#running.id !== id)) return;
    const op = this.#running; op.controller.abort(); await op.promise.catch(() => {});
  }
  async #save(session: SourceSession) {
    session.updatedAt = this.#now();
    await atomicJson(this.#sessionPath(session.id), session);
    await this.#o.onChanged?.();
  }
  async #session(id: string, caller: CustomizationCaller): Promise<SourceSession> {
    const owner = this.#authorize(caller), raw = await readJson(this.#sessionPath(id));
    if (!isRecord(raw) || raw.formatVersion !== 1 || raw.id !== id || raw.ownerId !== owner
      || !isRecord(raw.source) || typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision)) {
      err("customization_session_missing", "此定制不属于当前会话或已不可用。", 404);
    }
    return raw as unknown as SourceSession;
  }
  #view(s: SourceSession): CustomizationSessionView {
    return compact({
      id: s.id, summary: this.#redact(s.summary), status: s.status, revision: s.revision,
      changedFiles: s.changedFiles ?? [], releaseId: s.releaseId,
      error: s.error ? this.#redact(s.error) : undefined,
    });
  }
  async #effective(): Promise<RecoveryReleaseRecord> {
    const st = await this.#o.recovery.inspect();
    return st.pending ?? st.current ?? err("customization_baseline_missing", "当前安装尚未登记可恢复的运行版本。");
  }
  async #officialSource(root: string, manifest: Pick<RecoveryReleaseManifest, "version" | "sourceTreeHash" | "sourceCommit">) {
    return validateSourceArchiveMeta(await readJson(path.join(root, "kulo-source.json"), 32 * 1024), root, manifest);
  }

  async #snapshotEditableBase(id: string, sourceRoot: string, files: Record<string, string>) {
    const baseRoot = await customizationPrivateDirectory(path.join(this.#root, "bases", id));
    for (const rel of Object.keys(files)) {
      try { customizationEditablePath(rel); } catch (e) { if (e instanceof CustomizationError) continue; throw e; }
      const content = await fs.readFile(path.join(sourceRoot, rel));
      if (content.length > 2 * 1024 * 1024 || content.includes(0)) continue;
      const dest = path.join(baseRoot, rel);
      await mkdirPrivate(path.dirname(dest)); await writePrivateFile(dest, content);
    }
  }

  async #sourceRevision(id: string): Promise<SourceRevision> {
    const raw = await readJson(path.join(this.#root, "revisions", `${customizationIdentifier(id)}.json`), 32 * 1024 * 1024);
    if (!isRecord(raw) || raw.formatVersion !== 1 || raw.id !== id || !Array.isArray(raw.changes)) {
      err("customization_revision_missing", "定制修订缺失，已保留当前环境。");
    }
    for (const ch of raw.changes) {
      if (!isRecord(ch) || typeof ch.path !== "string"
        || (ch.before !== null && typeof ch.before !== "string")
        || (ch.after !== null && typeof ch.after !== "string")) {
        err("customization_revision_invalid", "定制修订格式无效。");
      }
      customizationEditablePath(ch.path);
    }
    return raw as unknown as SourceRevision;
  }

  async #exclusive<T>(id: string, op: (signal: AbortSignal) => Promise<T>): Promise<T> {
    customizationIdentifier(id);
    if (this.#running) err("customization_busy", "已有一项定制正在准备，当前版本可继续使用。");
    await customizationPrivateDirectory(this.#root);
    const releaseLock = acquireCustomizationOperationLock(this.#o.dataDir), controller = new AbortController();
    if (this.#closed) { releaseLock(); err("customization_closed", "定制服务已关闭。"); }
    const promise = Promise.resolve().then(async () => {
      if ((await cleanupLocalCustomizationExecutions(this.#o.dataDir, true)).pending.length) {
        err("customization_cleanup_pending", "先前定制进程尚未确认清理，已保留现场并暂停新定制，可通过独立救援修复。");
      }
      if (this.#o.updateInboxRoot) {
        await cleanupManagedCustomizationUpdates({ inboxRoot: this.#o.updateInboxRoot, ownerId: this.#downloadOwner() });
      }
      return op(controller.signal);
    }).finally(() => { try { releaseLock(); } finally { this.#running = undefined; } });
    this.#running = { id, controller, promise };
    return promise;
  }

  async status(caller: CustomizationCaller) {
    this.#authorize(caller);
    const st = await this.#o.recovery.inspect(), activeId = await this.#activeId();
    let session: (CustomizationSessionView & { applicationState: "active" | "pending" | "failed" | "inactive" }) | undefined;
    if (activeId) {
      const raw = await readJson(this.#sessionPath(activeId));
      if (isRecord(raw) && raw.ownerId === caller.id) {
        const view = this.#view(raw as unknown as SourceSession);
        const rel = view.releaseId ? st.releases.find((r) => r.id === view.releaseId) : undefined;
        session = {
          ...view,
          applicationState: !view.releaseId ? "inactive" : rel?.status === "failed" ? "failed"
            : st.current?.id === view.releaseId && st.current.status !== "failed" ? "active"
            : st.pending?.id === view.releaseId ? "pending" : "inactive",
        };
      }
    }
    return compact({
      currentVersion: st.current?.manifest.version ?? null, currentReleaseId: st.current?.id ?? null,
      pendingReleaseId: st.pending?.id ?? null, hasPendingUpdate: Boolean(st.pending),
      sourceCustomizationAvailable: Boolean(this.#o.source && this.#o.runner),
      officialUpdatesAvailable: Boolean(
        this.#o.updateFeedUrl && this.#o.fetch && Object.keys(this.#o.trustedUpdateKeys ?? {}).length && this.#o.runner,
      ),
      session,
    });
  }

  async prepare(input: { summary: string; commandId: string }, caller: CustomizationCaller): Promise<CustomizationSessionView> {
    this.#authorize(caller, true);
    if (!this.#o.source || !this.#o.runner) {
      err("customization_source_unavailable", "当前安装尚未准备匹配的源码定制环境，原版本可继续使用。");
    }
    customizationIdentifier(input.commandId);
    if (typeof input.summary !== "string" || !input.summary.trim() || input.summary.length > 1000) {
      err("invalid_customization_summary", "请提供简短的功能修改目标。", 400);
    }
    const id = `custom-${sha256(`${caller.id}\0${input.commandId}`).slice(0, 24)}`;
    if (await readJson(this.#sessionPath(id))) {
      const session = await this.#session(id, caller);
      if (session.summary !== input.summary.trim()) err("customization_command_conflict", "此操作标识已用于另一项定制。");
      return this.#view(session);
    }
    return this.#exclusive(id, async (signal) => {
      let ownsWork = false;
      try {
        const activeId = await this.#activeId();
        if (activeId) {
          const active = await readJson(this.#sessionPath(activeId));
          if (isRecord(active) && ACTIVE_STATUS.has(String(active.status))) {
            if (active.ownerId === caller.id) return this.#view(active as unknown as SourceSession);
            err("customization_busy", "另一会话已有待完成的定制，当前版本可继续使用。");
          }
        }
        const release = await this.#effective(), workRoot = await customizationPrivateDirectory(this.#work(id));
        ownsWork = true;
        const base = (await this.#o.recovery.inspect()).releases
          .find((r) => r.id === (release.manifest.baseReleaseId ?? release.id));
        const packaged = base ? await this.#officialSource(base.root, base.manifest) : undefined;
        const source = packaged ?? this.#o.source!, bm = base?.manifest ?? release.manifest;
        if (!packaged && !archiveMatches(source, bm)) {
          err("customization_source_unavailable", "当前尚未准备与运行版本匹配的源码归档。");
        }
        const targetCommit = !source.archivePath && bm.sourceCommit
          && (bm.sourceCommit !== source.commit
            || (bm.sourceTreeHash && source.treeHash && bm.sourceTreeHash !== source.treeHash))
          ? bm.sourceCommit : undefined;
        const sourceRoot = path.join(workRoot, "source");
        const snapshot = await prepareCustomizationSource(source, sourceRoot, workRoot, signal, targetCommit);
        if (bm.sourceTreeHash && snapshot.sourceTreeHash !== bm.sourceTreeHash) {
          err("source_version_changed", "候选源码与运行基线的实际源树不一致。");
        }
        await this.#snapshotEditableBase(id, sourceRoot, snapshot.files);
        let inherited: string[] = [];
        if (release.manifest.customizationRevision) {
          const rev = await this.#sourceRevision(release.manifest.customizationRevision);
          inherited = rev.changes.map((c) => c.path);
          if ((await mergeCustomizationChanges({ sourceRoot, workRoot, changes: rev.changes, signal })).conflicts.length) {
            err("customization_source_conflict", "本机源码与已有定制存在冲突，已保留当前环境。");
          }
        }
        const session = this.#makeSession(id, caller.id, input.summary.trim(), release.id, release.manifest.version, snapshot, inherited);
        await this.#save(session);
        await atomicJson(path.join(this.#root, "active-session.json"), { id });
        return this.#view(session);
      } catch (e) {
        if (ownsWork && !isCleanupPending(e) && !await readJson(this.#sessionPath(id))) await this.#releaseWorkspace(id);
        throw e;
      }
    });
  }

  async read(sessionId: string, relative: string, caller: CustomizationCaller) {
    const session = await this.#session(sessionId, caller);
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
      const session = await this.#session(sessionId, caller);
      customizationEditablePath(relative);
      if (!EDITABLE.has(session.status) || session.revision !== expectedRevision) {
        err("customization_revision_conflict", "候选已变化或正在验证，请重新读取。");
      }
      if (content !== null && (typeof content !== "string" || Buffer.byteLength(content) > 2 * 1024 * 1024 || content.includes("\0"))) {
        err("customization_file_limit", "候选源码内容无效或过大。", 400);
      }
      const file = await customizationSourceFile(path.join(this.#work(session.id), "source"), relative, content !== null);
      assertCustomizationDataCompatibility(relative, await ignoreEnoent(fs.readFile(file, "utf8")) ?? null, content);
      if (content === null) await fs.rm(file);
      else {
        const tmp = `${file}.${randomUUID()}.tmp`;
        try { await writePrivateFile(tmp, content, true); await fs.rename(tmp, file); } finally { await fs.rm(tmp, { force: true }); }
      }
      const changed = new Set(session.changedFiles ?? []);
      if ((content === null ? undefined : sha256(content)) === session.source.files[relative]) changed.delete(relative); else changed.add(relative);
      session.changedFiles = [...changed].sort(); session.revision++; session.status = "prepared"; delete session.error;
      await this.#save(session);
      return this.#view(session);
    });
  }

  async #revision(session: SourceSession, changes: CustomizationFileChange[]): Promise<SourceRevision> {
    const id = sha256(JSON.stringify([session.source.sourceCommit, session.source.sourceTreeHash, changes]));
    const rev: SourceRevision = {
      formatVersion: 1, id, sourceCommit: session.source.sourceCommit,
      sourceTreeHash: session.source.sourceTreeHash, changes, createdAt: this.#now(),
    };
    if (Buffer.byteLength(JSON.stringify(rev)) > 16 * 1024 * 1024) {
      err("customization_revision_limit", "本次源码修订超过本地历史大小限制。");
    }
    const file = path.join(this.#root, "revisions", `${id}.json`);
    if (!await readJson(file, 32 * 1024 * 1024)) await atomicJson(file, rev);
    return rev;
  }

  async #buildAndStage(session: SourceSession, signal: AbortSignal, baseReleaseId?: string) {
    const runner = this.#o.runner!, workRoot = this.#work(session.id);
    const sourceRoot = path.join(workRoot, "source"), outputRoot = path.join(workRoot, "payload");
    const baseDir = path.join(this.#root, "bases", session.id);
    const changes = await customizationChanges(sourceRoot, baseDir, session.source);
    if (!changes.length) err("customization_unchanged", "候选没有实际源码修改。");
    session.status = "validating"; session.changedFiles = changes.map((c) => c.path); delete session.error;
    await this.#save(session); await rmSafe(outputRoot);
    const st = await this.#o.recovery.inspect(), prepBase = st.pending ?? st.current;
    if (!prepBase || prepBase.id !== session.baseReleaseId) {
      err("customization_base_changed", "运行版本在验证期间已更新，请重新准备。");
    }
    const foundationId = baseReleaseId ?? prepBase.manifest.baseReleaseId ?? prepBase.id;
    const foundation = st.releases.find((r) => r.id === foundationId)
      ?? err("customization_base_missing", "定制基线制品已不可用，已保留当前运行版本。");
    const fm = await readReleaseManifest(foundation.root);
    if (fm.id !== foundation.id || fm.artifactHash !== foundation.manifest.artifactHash) {
      err("customization_base_changed", "基线运行制品身份发生变化，已保留当前版本。");
    }
    await verifyFull(foundation.root, fm);
    const build = await runner.build({
      workRoot, sourceRoot, outputRoot, basePayloadRoot: foundation.root, baseReleaseId: foundationId, signal,
    });
    if (!REQUIRED_CHECKS.every((c) => build.checks.includes(c))) {
      err("customization_validation_missing", "源码定制缺少本阶段必要验证结果。");
    }
    if (JSON.stringify(await customizationChanges(sourceRoot, baseDir, session.source)) !== JSON.stringify(changes)) {
      err("customization_source_changed", "验证期间源码发生变化，请重新验证。");
    }
    const rev = await this.#revision(session, changes), eff = await this.#effective();
    if (eff.id !== session.baseReleaseId) err("customization_base_changed", "运行版本在验证期间已更新，请重新准备。");
    let manifest = await createReleaseManifest(outputRoot, {
      version: session.officialVersion, kind: "custom", sourceCommit: session.source.sourceCommit,
      sourceTreeHash: (await customizationSourceIdentity(sourceRoot)).treeHash,
      baseReleaseId: foundationId, customizationRevision: rev.id,
      shellVersion: this.#o.shellVersion ?? eff.manifest.shellVersion, protocolVersion: eff.manifest.protocolVersion,
      dataVersion: eff.manifest.dataVersion, minDataVersion: eff.manifest.minDataVersion, maxDataVersion: eff.manifest.maxDataVersion,
      checks: [...build.checks, `validation-base:${foundationId}`],
    });
    await verifyFull(outputRoot, manifest);
    const probe = await runner.probe({
      workRoot, payloadRoot: outputRoot, runtimeEntry: manifest.runtimeEntry, webDir: manifest.webDir, signal,
    });
    await verifyFull(outputRoot, manifest);
    const validatedHash = manifest.artifactHash;
    manifest = await createReleaseManifest(outputRoot, { ...manifest, checks: [...manifest.checks, ...probe.checks] });
    if (manifest.artifactHash !== validatedHash) err("customization_artifact_changed", "验证后的运行制品发生变化，请重新验证。");
    await verifyFull(outputRoot, manifest);
    if (signal.aborted) throw new DOMException("定制操作已取消。", "AbortError");
    const rec = await this.#o.recovery.stageRelease(outputRoot, manifest, { schedule: true, expectedBaseId: session.baseReleaseId });
    session.status = "pending"; session.releaseId = rec.id; clearSource(session);
    await this.#save(session); await this.#releaseWorkspace(session.id); await this.#prune();
    return { ...this.#view(session), result: "准备完成，下次打开时生效。" };
  }

  async validateAndStage(sessionId: string, caller: CustomizationCaller) {
    this.#authorize(caller, true);
    const session = await this.#session(sessionId, caller);
    if (session.status === "pending") return { ...this.#view(session), result: "准备完成，下次打开时生效。" };
    if (!this.#o.runner || !EDITABLE.has(session.status)) err("customization_not_ready", "此定制尚不能验证。");
    return this.#exclusive(session.id, async (signal) => {
      try { return await this.#buildAndStage(session, signal); } catch (e) {
        session.status = signal.aborted ? "cancelled" : "failed";
        session.error = this.#redact(e instanceof Error ? e.message : "定制未完成。");
        await this.#save(session);
        if (!isCleanupPending(e)) await this.#releaseBuildCache(session.id);
        throw e;
      }
    });
  }

  async installOfficial(packageName: string | undefined, caller: CustomizationCaller): Promise<unknown> {
    this.#authorize(caller, true);
    const dl = !packageName;
    if (dl ? (!this.#o.updateFeedUrl || !this.#o.fetch || !this.#o.updateInboxRoot)
      : (customizationIdentifier(packageName), false) || !this.#o.updateInboxRoot || !this.#o.runner) {
      err("official_updates_unconfigured", "当前安装包尚未配置可信官方更新来源。");
    }
    const opId = dl ? "official-download" : `official-${sha256(packageName!).slice(0, 24)}`;
    return this.#exclusive(opId, async (signal) => {
      let downloaded: string | undefined, canClean = true;
      try {
        if (dl) {
          downloaded = await fetchSignedCustomizationUpdate({
            feedUrl: this.#o.updateFeedUrl!, inboxRoot: this.#o.updateInboxRoot!, trustedKeys: this.#o.trustedUpdateKeys ?? {},
            fetch: this.#o.fetch!, signal, allowLocalFeed: this.#o.allowLocalFeed, ownerId: this.#downloadOwner(),
          });
        }
        return await this.#installOfficialPackage(downloaded ?? packageName!, caller, signal);
      } catch (e) { if (isCleanupPending(e)) canClean = false; throw e; }
      finally { if (downloaded && canClean) await cleanupManagedCustomizationUpdates({ inboxRoot: this.#o.updateInboxRoot!, ownerId: this.#downloadOwner(), packageName: downloaded }); }
    });
  }

  async #installOfficialPackage(packageName: string, caller: CustomizationCaller, signal: AbortSignal): Promise<unknown> {
    const id = `update-${sha256(packageName).slice(0, 24)}`, cur = await this.#effective();
    const { root, envelope } = await readSignedCustomizationUpdate({
      inboxRoot: this.#o.updateInboxRoot!, packageName, trustedKeys: this.#o.trustedUpdateKeys ?? {},
    });
    if (envelope.manifest.dataVersion !== cur.manifest.dataVersion) {
      err("customization_data_migration_unsupported", "此更新需要数据格式迁移，当前安装尚未支持安全迁移，已保留当前版本。");
    }
    const workRoot = await customizationPrivateDirectory(this.#work(id));
    let canClean = true;
    try {
      const probe = await this.#o.runner!.probe({
        workRoot, payloadRoot: root, runtimeEntry: envelope.manifest.runtimeEntry, webDir: envelope.manifest.webDir, signal,
      });
      if (!probe.checks.length) err("customization_validation_missing", "更新缺少本机运行验证。");
      if (cur.manifest.customizationRevision) {
        const packaged = await this.#officialSource(root, envelope.manifest), fb = this.#o.source;
        const srcDef = packaged ?? (fb && archiveMatches(fb, envelope.manifest) ? fb : undefined);
        const defer = (reason: string, extra?: Record<string, unknown>) => ({
          status: "deferred", result: "本次更新暂未应用，当前定制可继续使用。", reason, ...extra,
        });
        if (!srcDef || (!srcDef.archivePath && !envelope.manifest.sourceCommit)) return defer("matching-source-unavailable");
        const rev = await this.#sourceRevision(cur.manifest.customizationRevision), sourceRoot = path.join(workRoot, "source");
        const source = await prepareCustomizationSource(
          srcDef, sourceRoot, workRoot, signal, srcDef.archivePath ? undefined : envelope.manifest.sourceCommit,
        );
        if (envelope.manifest.sourceTreeHash && source.sourceTreeHash !== envelope.manifest.sourceTreeHash) {
          return defer("matching-source-unavailable");
        }
        await this.#snapshotEditableBase(id, sourceRoot, source.files);
        const merged = await mergeCustomizationChanges({ sourceRoot, workRoot, changes: rev.changes, signal });
        if (merged.conflicts.length) return defer("source-conflict", { conflicts: merged.conflicts });
        const official = await this.#o.recovery.stageRelease(root, envelope.manifest, { schedule: false });
        const session = this.#makeSession(id, caller.id, "保留定制升级", cur.id, envelope.manifest.version, source);
        await this.#save(session);
        return await this.#buildAndStage(session, signal, official.id);
      }
      if (signal.aborted) throw new DOMException("更新已取消。", "AbortError");
      const rec = await this.#o.recovery.stageRelease(root, envelope.manifest, { schedule: true, expectedBaseId: cur.id });
      return { status: "pending", releaseId: rec.id, result: "更新准备完成，下次打开时生效。" };
    } catch (e) { if (isCleanupPending(e)) canClean = false; throw e; }
    finally { if (canClean) await this.#releaseWorkspace(id); }
  }

  async cancel(sessionId: string, caller: CustomizationCaller) {
    this.#authorize(caller, true); await this.#session(sessionId, caller); await this.#abortRunning(sessionId);
    const session = await this.#session(sessionId, caller), pending = (await this.#o.recovery.inspect()).pending;
    if (session.status === "pending" || (pending && pending.id !== session.baseReleaseId)) {
      err("customization_already_staged", "此修改已提交为待更新版本，取消未执行，请通过恢复入口撤回。");
    }
    session.status = "cancelled"; session.revision++; clearSource(session);
    await this.#save(session); await this.#releaseWorkspace(session.id); await this.#prune();
    return this.#view(session);
  }

  async #releaseWorkspace(id: string) { await rmSafe(this.#work(id)); await rmSafe(path.join(this.#root, "bases", id)); }

  async #releaseBuildCache(id: string) {
    const root = this.#work(id);
    for (const name of ["payload", ".store", ".tmp"]) await rmSafe(path.join(root, name));
    const walk = async (dir: string) => {
      for (const e of await ignoreEnoent(fs.readdir(dir, { withFileTypes: true })) ?? []) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const child = path.join(dir, e.name);
        if (CACHE_DIRS.has(e.name)) await rmSafe(child); else await walk(child);
      }
    };
    await walk(path.join(root, "source"));
  }

  async #pruneJsonDir(dir: string, pattern: RegExp, maxBytes: number, keep: (id: string) => boolean, countKept: boolean) {
    const files = await ignoreEnoent(fs.readdir(dir));
    if (!files) return;
    const recs: { file: string; id: string; time: number; bytes: number }[] = [];
    for (const file of files) {
      if (!pattern.test(file)) continue;
      const st = await fs.lstat(path.join(dir, file));
      if (isRegularFile(st)) recs.push({ file, id: file.slice(0, -5), time: st.mtimeMs, bytes: st.size });
    }
    recs.sort((a, b) => b.time - a.time);
    let count = 0, bytes = 0;
    for (const r of recs) {
      if (keep(r.id)) { if (countKept) bytes += r.bytes; continue; }
      count++; bytes += r.bytes;
      if (count > 200 || bytes > maxBytes || this.#now() - r.time > 90 * 86_400_000) { await fs.unlink(path.join(dir, r.file)); bytes -= r.bytes; }
    }
  }

  async #prune() {
    const st = await this.#o.recovery.inspect(), prot = new Set(st.protectedReleaseIds);
    const retained = new Set(
      st.releases.filter((r) => prot.has(r.id)).map((r) => r.manifest.customizationRevision).filter((v): v is string => Boolean(v)),
    );
    await this.#pruneJsonDir(
      path.join(this.#root, "revisions"), /^[a-f0-9]{64}\.json$/, 64 * 1024 * 1024, (id) => retained.has(id), true,
    );
    const activeId = await this.#activeId();
    await this.#pruneJsonDir(
      path.join(this.#root, "sessions"), /^(?:custom|update)-[a-f0-9]{24}\.json$/, 4 * 1024 * 1024,
      (id) => id === activeId || id === this.#running?.id, false,
    );
  }

  async close(): Promise<void> { this.#closed = true; await this.#abortRunning(); }
}
