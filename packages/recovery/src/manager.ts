import fs from "node:fs";
import fsp from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  RecoveryInspection, RecoveryLaunch, RecoveryReleaseIdentity as Identity, RecoveryReleaseManifest as Manifest,
  RecoveryReleaseRecord as RelRec, RecoverySession as Session, RecoveryTransaction as Tx,
} from "@kulo/protocol";
import {
  alive, asObj, atomicJson, clearWindowsReadonlyTreeSync, dataDirectory, errMsg, fail, HASH_RE, HOST_DEFAULTS,
  inside, isPlainDir, isPlainFile, isStr, IS_WIN, operationLock, prefixedUuid, privateDirectory, readJson, readText,
  redact, RELEASE_IDENTITY_FILE, RELEASE_MANIFEST_FILE, releaseId, releaseIdentity, safeInt, sha256, UUID_RE,
  validateReleaseIdentity, validateReleaseManifest, verifyRelease, verifyReleaseIdentity, withReadFd, writeReleaseManifest,
  type RecoveryManagerOptions,
} from "./manifest.js";

type Stored = Omit<RelRec, "manifest"> & { identityHash: string; readyAt?: number; normalLaunches?: number; usedMs?: number };
interface Catalog {
  formatVersion: 1; revision: number; current?: string; pending?: string; baseline?: string; stable?: string;
  history: string[]; releases: Record<string, Stored>; session?: Session; transaction?: Tx;
}
interface Intent { id: string; kind: "install" | "delete"; releaseId: string; stage?: string; managed: boolean; createdAt: number }
interface Verified { file: string; real: string; dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; mode: number }
type HostSpec = Pick<Manifest, keyof typeof HOST_DEFAULTS>;

const DEFAULT_BUDGET = 4 * 1024 ** 3, LOG_LIMIT = 8 * 1024 ** 2;
const HOST_KEYS = Object.keys(HOST_DEFAULTS) as Array<keyof HostSpec>;
const OPT_INTS = ["readyAt", "normalLaunches", "usedMs", "startupInterruptions"] as const;
const STAT_FIELDS = ["real", "dev", "ino", "size", "mtimeNs", "mode"] as const;
const STATUSES = new Set(["baseline", "staged", "ready", "failed"]), PHASES = new Set(["prepared", "activating", "committed", "reverted"]);
const uniq = (ids: Array<string | undefined>): string[] => [...new Set(ids.filter((x): x is string => Boolean(x)))];
const usedBytes = (cat: Catalog) => Object.values(cat.releases).reduce((s, r) => s + (r.managed ? r.bytes : 0), 0);
const chmodUnix = (p: string, mode: number) => (IS_WIN ? Promise.resolve() : fsp.chmod(p, mode));
async function statEntry(file: string): Promise<Verified | null> {
  const [st, real] = await Promise.all([fsp.lstat(file, { bigint: true }), fsp.realpath(file)]);
  return isPlainFile(st) ? { file, real, dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, mode: IS_WIN ? 0 : Number(st.mode) & 0o111 } : null;
}

export class RecoveryManager {
  readonly dataDir: string;
  readonly recoveryDir: string;
  readonly versionsDir: string;
  readonly #host: HostSpec;
  readonly #budget: number;
  readonly #now: () => number;
  readonly #alive: (pid: number) => boolean;
  readonly #p: Record<"cat" | "prev" | "man" | "tx" | "diag" | "log" | "int", string>;
  #q: Promise<unknown> = Promise.resolve();
  #verified?: { root: string; hash: string; entries: Verified[] };

  constructor(dataDir: string, options: RecoveryManagerOptions = {}) {
    this.dataDir = dataDirectory(dataDir);
    this.recoveryDir = join(this.dataDir, "recovery");
    this.versionsDir = join(this.dataDir, "versions");
    this.#host = { ...HOST_DEFAULTS };
    for (const k of HOST_KEYS) if (options[k] !== undefined) (this.#host as Record<string, unknown>)[k] = options[k];
    this.#budget = options.maxStorageBytes === undefined ? DEFAULT_BUDGET : safeInt(options.maxStorageBytes, 1, "invalid_budget", "空间预算无效。");
    this.#now = options.now ?? Date.now;
    this.#alive = options.isProcessAlive ?? alive;
    const r = this.recoveryDir, diag = join(r, "diagnostics");
    this.#p = {
      cat: join(r, "catalog.json"), prev: join(r, "catalog.previous.json"), man: join(r, "manifests"),
      tx: join(r, "transactions"), diag, log: join(diag, "events.jsonl"), int: join(r, "file-intents.json"),
    };
  }

  #mf = (id: string, ext = ".json") => join(this.#p.man, releaseId(id) + ext);
  #pay = (id: string) => join(this.versionsDir, releaseId(id), "payload");
  #own = (dir: string) => join(dir, ".kulo-owned.json");

  #validateCatalog(raw: unknown): Catalog {
    const v = asObj(raw);
    function bad(): never { fail("invalid_catalog", "恢复索引无效。"); }
    if (v.formatVersion !== 1 || !Array.isArray(v.history) || v.history.length > 2) bad();
    const recs = asObj(v.releases), releases: Catalog["releases"] = {};
    if (Object.keys(recs).length > 256) bad();
    for (const [id, rawRec] of Object.entries(recs)) {
      releaseId(id);
      const r = asObj(rawRec);
      if (r.id !== id || !isStr(r.root) || !isAbsolute(r.root) || resolve(r.root) !== r.root ||
          typeof r.managed !== "boolean" || !STATUSES.has(String(r.status)) || !isStr(r.identityHash, HASH_RE)) bad();
      if (r.managed && r.root !== this.#pay(id)) fail("unsafe_release_root", "受管版本根目录无效。");
      const s: Stored = {
        id, root: r.root, managed: r.managed, registeredAt: safeInt(r.registeredAt),
        status: r.status as Stored["status"], bytes: safeInt(r.bytes), identityHash: r.identityHash,
      };
      for (const k of OPT_INTS) if (r[k] !== undefined) s[k] = safeInt(r[k]);
      releases[id] = s;
    }
    const ref = (x: unknown): string | undefined => (x === undefined ? undefined : releases[releaseId(x)] ? (x as string) : bad());
    const cat: Catalog = {
      formatVersion: 1, revision: safeInt(v.revision), current: ref(v.current), pending: ref(v.pending),
      baseline: ref(v.baseline), stable: ref(v.stable), history: v.history.map((id) => ref(id)!), releases,
    };
    if (new Set(cat.history).size !== cat.history.length) bad();
    if (v.session !== undefined) {
      const s = asObj(v.session);
      if (!prefixedUuid(s.attemptId, "attempt_") || !Array.isArray(s.childPids) || s.childPids.length > 16) bad();
      cat.session = {
        attemptId: s.attemptId, releaseId: ref(s.releaseId)!, pid: safeInt(s.pid, 1),
        childPids: s.childPids.map((p) => safeInt(p, 1)), startedAt: safeInt(s.startedAt),
        ...(s.readyAt !== undefined && { readyAt: safeInt(s.readyAt) }),
      };
    }
    if (v.transaction !== undefined) {
      const t = asObj(v.transaction), ph = String(t.phase), active = ph !== "committed" && ph !== "reverted";
      if (!prefixedUuid(t.id, "transaction_") || !PHASES.has(ph)) bad();
      cat.transaction = {
        id: t.id, from: t.from === undefined ? undefined : active ? ref(t.from) : releaseId(t.from),
        target: active ? ref(t.target)! : releaseId(t.target), phase: ph as Tx["phase"], startedAt: safeInt(t.startedAt),
        ...(t.finishedAt !== undefined && { finishedAt: safeInt(t.finishedAt) }),
        ...(t.error !== undefined && { error: isStr(t.error) ? redact(t.error) : bad() }),
      };
    }
    return cat;
  }

  #read(): { catalog: Catalog; warnings: string[] } {
    if (!fs.existsSync(this.#p.cat) && !fs.existsSync(this.#p.prev)) {
      return { catalog: { formatVersion: 1, revision: 0, history: [], releases: {} }, warnings: [] };
    }
    let orig: unknown;
    try { return { catalog: this.#validateCatalog(readJson(this.#p.cat)), warnings: [] }; } catch (e) { orig = e; }
    try { return { catalog: this.#validateCatalog(readJson(this.#p.prev)), warnings: ["恢复索引已从上一有效副本读取。"] }; }
    catch {
      if (orig instanceof Error && "code" in orig && orig.code === "EACCES") throw orig;
      return fail("catalog_corrupt", "恢复索引损坏且无法读取副本。");
    }
  }
  #event(kind: string, releaseId?: string, detail?: string): void {
    const f = this.#p.log, cur = fs.existsSync(f) ? fs.lstatSync(f) : undefined;
    if (cur && !isPlainFile(cur)) fail("unsafe_diagnostic_file", "诊断日志无效。");
    const line = JSON.stringify({ at: this.#now(), kind, ...(releaseId ? { releaseId } : {}), ...(detail ? { detail: redact(detail) } : {}) }) + "\n";
    if (cur && (cur.size + Buffer.byteLength(line) > LOG_LIMIT || this.#now() - (cur.birthtimeMs || cur.mtimeMs) > 14 * 86_400_000)) fs.rmSync(f);
    fs.appendFileSync(f, line, { mode: 0o600 });
  }
  #write(cat: Catalog, kind?: string, relId?: string, detail?: string): void {
    if (kind) this.#event(kind, relId, detail);
    this.#validateCatalog(cat);
    if (fs.existsSync(this.#p.cat)) {
      try { atomicJson(this.#p.prev, this.#validateCatalog(readJson(this.#p.cat))); }
      catch (e) { if (!fs.existsSync(this.#p.prev)) throw e; this.#validateCatalog(readJson(this.#p.prev)); }
    }
    cat.revision++;
    if (cat.transaction) atomicJson(join(this.#p.tx, cat.transaction.id + ".json"), cat.transaction);
    atomicJson(this.#p.cat, cat);
  }
  #mutate<T>(op: (cat: Catalog) => Promise<T> | T): Promise<T> {
    const p = this.#q.then(async () => {
      for (const d of [this.dataDir, this.recoveryDir, this.versionsDir, this.#p.man, this.#p.tx, this.#p.diag]) privateDirectory(d);
      const readme = join(this.recoveryDir, "README.md");
      if (!fs.existsSync(readme)) fs.writeFileSync(readme, "# Kulo recovery\n\nRun kulo-rescue inspect --data-dir <dir> --json first.\n", { mode: 0o600, flag: "wx" });
      const release = operationLock(this.recoveryDir, this.#alive);
      try {
        const loaded = this.#read();
        if (loaded.warnings.length) fail("catalog_recovery_required", "恢复索引损坏，不能修改版本。");
        await this.#resumeIntents(loaded.catalog);
        return await op(loaded.catalog);
      } finally { release(); }
    });
    this.#q = p.catch(() => {});
    return p;
  }

  #readIntents(): Intent[] {
    if (!fs.existsSync(this.#p.int)) return [];
    const input = readJson(this.#p.int, 64 * 1024);
    if (!Array.isArray(input) || input.length > 512) fail("invalid_file_intents", "待办无效。");
    return input.map((raw) => {
      const v = asObj(raw, "invalid_file_intents", "待办无效。");
      if (!isStr(v.id, UUID_RE) || (v.kind !== "install" && v.kind !== "delete") || typeof v.managed !== "boolean" ||
          (v.stage !== undefined && !prefixedUuid(v.stage, ".stage-"))) fail("invalid_file_intents", "待办无效。");
      return { id: v.id, kind: v.kind, releaseId: releaseId(v.releaseId), managed: v.managed, ...(v.stage !== undefined && { stage: v.stage }), createdAt: safeInt(v.createdAt) };
    });
  }
  #pushIntents(add: Intent[]): void { atomicJson(this.#p.int, [...this.#readIntents(), ...add]); }
  #owned(dir: string, id: string, intentId?: string): boolean {
    if (!fs.existsSync(dir)) return false;
    if (!isPlainDir(fs.lstatSync(dir))) fail("unsafe_managed_directory", "制品目录无效。");
    const o = asObj(readJson(this.#own(dir), 4096));
    if (o.releaseId !== id || (intentId !== undefined && o.intentId !== intentId)) fail("unsafe_managed_directory", "制品归属不匹配。");
    return true;
  }
  async #removeOwned(dir: string, id: string, intentId?: string): Promise<void> {
    if (!fs.existsSync(dir)) return;
    if (!fs.existsSync(this.#own(dir))) {
      if (isPlainDir(fs.lstatSync(dir)) && !fs.readdirSync(dir).length) { fs.rmdirSync(dir); return; }
      fail("unsafe_managed_directory", "制品缺少归属记录。");
    }
    if (this.#owned(dir, id, intentId)) { clearWindowsReadonlyTreeSync(dir); await fsp.rm(dir, { recursive: true, force: true }); }
  }
  async #resumeIntents(cat: Catalog): Promise<void> {
    let list = this.#readIntents();
    while (list.length) {
      const it = list[0]!, final = dirname(this.#pay(it.releaseId));
      if (!cat.releases[it.releaseId]) {
        if (it.kind === "install" || it.managed) await this.#removeOwned(final, it.releaseId, it.kind === "install" ? it.id : undefined);
        await Promise.all([fsp.rm(this.#mf(it.releaseId), { force: true }), fsp.rm(this.#mf(it.releaseId, ".identity.json"), { force: true })]);
      }
      if (it.kind === "install" && it.stage) await this.#removeOwned(join(this.versionsDir, it.stage), it.releaseId, it.id);
      atomicJson(this.#p.int, list = list.slice(1));
    }
  }
  #saveIdentity(id: Identity): string {
    const f = this.#mf(id.id, ".identity.json");
    atomicJson(f, id);
    return sha256(readText(f, 64 * 1024));
  }
  #record(cat: Catalog, id: string): RelRec {
    const rec = cat.releases[releaseId(id)];
    if (!rec) return fail("unknown_release", "未找到版本。");
    const text = readText(this.#mf(id, ".identity.json"), 64 * 1024);
    if (sha256(text) !== rec.identityHash) fail("release_digest_mismatch", "启动清单摘要不一致。");
    const manifest = validateReleaseIdentity(JSON.parse(text));
    if (manifest.id !== id) fail("release_digest_mismatch", "版本身份不一致。");
    return { ...structuredClone(rec), manifest };
  }
  #dataVersion(): number {
    const f = join(this.dataDir, "hub", "state-version.json");
    return fs.existsSync(f) ? safeInt(asObj(readJson(f, 4096)).version, 1) : this.#host.dataVersion;
  }
  #compatible(m: Manifest | Identity): boolean {
    const dv = this.#dataVersion();
    return HOST_KEYS.every((k) => m[k] === this.#host[k]) && m.dataVersion === dv && dv >= m.minDataVersion && dv <= m.maxDataVersion;
  }
  #assertCandidate(cat: Catalog, m: Manifest | Identity, status?: Stored["status"]): void {
    if (status === "failed") fail("quarantined_release", "此候选已隔离。");
    if (!this.#compatible(m)) fail("incompatible_release", "候选版本不兼容。");
    const seen = new Set([m.id]);
    for (let base = m.baseReleaseId; base; base = this.#record(cat, base).manifest.baseReleaseId) {
      if (seen.has(base)) fail("invalid_base_dependency", "源码基线循环依赖。");
      seen.add(base);
      if (!cat.releases[base]) fail("missing_base_release", `源码基线 ${base} 缺失。`);
    }
  }
  #assertInactive(pids: readonly number[], msg = "Kulo 仍在运行。"): void { if (pids.some((pid) => this.#alive(pid))) fail("runtime_active", msg); }
  #assertOffline(cat: Catalog): void {
    if (cat.session) this.#assertInactive([cat.session.pid, ...cat.session.childPids]);
    const f = join(this.dataDir, "desktop-status.json");
    if (fs.existsSync(f)) {
      const pid = asObj(readJson(f, 16384)).pid;
      if (typeof pid !== "number" || !Number.isSafeInteger(pid)) fail("invalid_runtime_status", "桌面状态无效。");
      this.#assertInactive([pid], "Kulo 桌面仍在运行。");
    }
  }
  #newTx(cat: Catalog, from: string | undefined, target: string, phase: Tx["phase"], done = false): void {
    const now = this.#now();
    cat.transaction = { id: "transaction_" + randomUUID(), from, target, phase, startedAt: now, ...(done && { finishedAt: now }) };
  }
  #endTx(cat: Catalog, phase: "committed" | "reverted", err?: string): void {
    if (cat.transaction) Object.assign(cat.transaction, { phase, finishedAt: this.#now(), ...(err !== undefined && { error: redact(err) }) });
  }
  #ownSession(cat: Catalog, attemptId: string): Session {
    if (!cat.session || cat.session.attemptId !== attemptId || cat.session.pid !== process.pid) fail("stale_attempt", "启动状态已接管。");
    return cat.session;
  }
  #selectHistory(cat: Catalog, cur: string, prev?: string): string[] {
    const ok = (id?: string): id is string => Boolean(id && id !== cur && cat.releases[id]?.status !== "failed");
    const hist = uniq([prev, ...cat.history].filter(ok));
    return uniq([hist[0], ok(cat.stable) ? cat.stable : undefined, ...hist]).slice(0, 2);
  }
  async #fallback(cat: Catalog, failed?: string): Promise<RelRec | null> {
    for (const id of uniq([cat.transaction?.from, cat.current, ...cat.history, cat.stable, cat.baseline])) {
      const st = cat.releases[id];
      if (id === failed || !st || st.status === "failed" || (st.startupInterruptions ?? 0) >= 2) continue;
      try {
        const rec = this.#record(cat, id);
        if (!this.#compatible(rec.manifest)) continue;
        await verifyReleaseIdentity(rec.root, rec.manifest);
        return rec;
      } catch (e) { st.status = "failed"; this.#event("fallback-unavailable", id, errMsg(e)); }
    }
    return null;
  }
  async #cacheValid(rec: RelRec, c?: { root: string; hash: string; entries: Verified[] }): Promise<boolean> {
    if (!c || c.root !== rec.root || c.hash !== rec.manifest.inventoryHash || c.entries.length !== rec.manifest.entryFiles.length) return false;
    try {
      if (!isPlainDir(await fsp.lstat(rec.root)) || await fsp.realpath(rec.root) !== rec.root) return false;
      const stats = await Promise.all(c.entries.map((e) => statEntry(e.file)));
      return stats.every((cur, i) => Boolean(cur && STAT_FIELDS.every((k) => cur[k] === c.entries[i]![k])));
    } catch { return false; }
  }

  async initializeBaseline(root: string, input: Manifest | Identity): Promise<RelRec> {
    const m = "files" in input ? releaseIdentity(input) : validateReleaseIdentity(input), canon = fs.realpathSync(root);
    await verifyReleaseIdentity(canon, m);
    const entries = (await Promise.all(m.entryFiles.map((e) => statEntry(join(canon, e.path))))).filter((e): e is Verified => e !== null);
    if (entries.length === m.entryFiles.length) this.#verified = { root: canon, hash: m.inventoryHash, entries };
    return this.#mutate(async (cat) => {
      if (!this.#compatible(m)) fail("incompatible_release", "基础版本不兼容。");
      const old = cat.baseline;
      if (old === m.id && cat.releases[m.id]?.root === canon) return this.#record(cat, m.id);
      if (Object.keys(cat.releases).length >= 200) await this.#gcLocked(cat, false);
      if (!cat.releases[m.id]) {
        if ("files" in input) atomicJson(this.#mf(m.id), validateReleaseManifest(input));
        cat.releases[m.id] = { id: m.id, root: canon, managed: false, registeredAt: this.#now(), status: "baseline", bytes: 0, identityHash: this.#saveIdentity(m) };
      } else if (!cat.releases[m.id]!.managed) cat.releases[m.id]!.root = canon;
      cat.baseline = m.id;
      const curRec = cat.current ? cat.releases[cat.current] : undefined;
      if (!cat.current) cat.current = cat.stable = m.id;
      else if (old !== m.id && cat.current !== m.id && !curRec?.managed && !cat.pending && cat.releases[m.id]?.status !== "failed") cat.pending = m.id;
      this.#write(cat);
      return this.#record(cat, m.id);
    });
  }

  async stageRelease(sourceRoot: string, input: Manifest, opts: { schedule?: boolean; expectedBaseId?: string } = {}): Promise<RelRec> {
    const m = validateReleaseManifest(input), src = await fsp.realpath(sourceRoot);
    if (["recovery", "versions", "hub", "chromium", "peer"].some((d) => { const p = join(this.dataDir, d); return inside(p, src) || inside(src, p); })) {
      fail("unsafe_release_source", "不能从运行目录创建候选版本。");
    }
    await verifyRelease(src, m);
    return this.#mutate(async (cat) => {
      if (opts.expectedBaseId !== undefined && releaseId(opts.expectedBaseId) !== (cat.pending ?? cat.current)) fail("base_release_changed", "当前或待应用版本已变化。");
      this.#assertCandidate(cat, m, cat.releases[m.id]?.status);
      if (cat.releases[m.id]) { if (opts.schedule) { cat.pending = m.id; this.#write(cat); } return this.#record(cat, m.id); }
      const bytes = m.files.reduce((s, f) => s + f.size, 0), over = () => usedBytes(cat) + bytes > this.#budget;
      if (over()) await this.#gcLocked(cat, false, m.baseReleaseId ? [m.baseReleaseId] : []);
      if (over()) fail("storage_budget_exceeded", "恢复空间不足。");
      const free = fs.statfsSync(this.versionsDir);
      if (Number(free.bavail) * Number(free.bsize) < bytes + 16 * 1024 ** 2) fail("insufficient_space", "可用磁盘空间不足。");
      const stage = join(this.versionsDir, ".stage-" + randomUUID()), final = dirname(this.#pay(m.id));
      if (fs.existsSync(final)) fail("unowned_release_directory", "版本目录已存在未知内容。");
      const intent: Intent = { id: randomUUID(), kind: "install", releaseId: m.id, stage: basename(stage), managed: true, createdAt: this.#now() };
      this.#pushIntents([intent]);
      privateDirectory(stage);
      atomicJson(this.#own(stage), { releaseId: m.id, intentId: intent.id });
      const payload = join(stage, "payload");
      privateDirectory(payload);
      try {
        for (const e of m.files) {
          const target = join(payload, e.path);
          await fsp.mkdir(dirname(target), { recursive: true, mode: 0o700 });
          if (e.kind === "symlink") await fsp.symlink(e.target!, target);
          else { await fsp.copyFile(join(src, e.path), target, fs.constants.COPYFILE_FICLONE); await chmodUnix(target, e.executable ? 0o555 : 0o444); }
        }
        await verifyRelease(payload, m);
        writeReleaseManifest(payload, m);
        await Promise.all([RELEASE_MANIFEST_FILE, RELEASE_IDENTITY_FILE].map((f) => chmodUnix(join(payload, f), 0o444)));
        atomicJson(this.#mf(m.id), m);
        const identityHash = this.#saveIdentity(releaseIdentity(m));
        await fsp.rename(stage, final);
        cat.releases[m.id] = { id: m.id, root: this.#pay(m.id), managed: true, registeredAt: this.#now(), status: "staged", bytes, identityHash };
        if (opts.schedule) cat.pending = m.id;
        this.#write(cat, "release-staged", m.id);
        return this.#record(cat, m.id);
      } finally { const loaded = this.#read(); if (!loaded.warnings.length) await this.#resumeIntents(loaded.catalog); }
    });
  }

  schedule(id: string): Promise<void> {
    return this.#mutate((cat) => { const rec = this.#record(cat, id); this.#assertCandidate(cat, rec.manifest, rec.status); cat.pending = id; this.#write(cat); });
  }

  async prepareLaunch(): Promise<RecoveryLaunch> {
    return this.#mutate(async (cat) => {
      if (!cat.current) fail("not_initialized", "尚未登记基础版本。");
      if (cat.session) this.#assertInactive([cat.session.pid, ...cat.session.childPids]);
      let recovered = false;
      const tryFallback = async (badId: string, clearPending: boolean): Promise<RelRec | null> => {
        const fb = await this.#fallback(cat, badId);
        if (clearPending) delete cat.pending;
        if (fb) { cat.current = fb.id; recovered = true; }
        return fb;
      };
      if (cat.session && !cat.session.readyAt) {
        const inter = cat.session.releaseId, st = cat.releases[inter]!, unchanged = inter === cat.current;
        st.startupInterruptions = (st.startupInterruptions ?? 0) + 1;
        delete cat.session;
        this.#endTx(cat, "reverted", "启动中断。");
        this.#event("launch-interrupted", inter, String(st.startupInterruptions));
        if (!unchanged || st.startupInterruptions >= 2) {
          if (!unchanged) st.status = "failed";
          if (!await tryFallback(inter, cat.pending === inter)) { this.#write(cat); fail(unchanged ? "startup_recovery_exhausted" : "no_compatible_release", "启动恢复已停止。"); }
        }
      } else delete cat.session;
      const target = cat.pending ?? cat.current;
      if ((cat.releases[target]?.startupInterruptions ?? 0) >= 2) fail("startup_recovery_exhausted", "启动连续中断，已停止自动重试。");
      const cached = this.#verified; this.#verified = undefined;
      let rec: RelRec;
      try {
        rec = this.#record(cat, target);
        if (!this.#compatible(rec.manifest) || rec.status === "failed") fail("incompatible_release", "目标版本不兼容。");
        if (!await this.#cacheValid(rec, cached)) await verifyReleaseIdentity(rec.root, rec.manifest);
      } catch (e) {
        cat.releases[target]!.status = "failed";
        const fb = await tryFallback(target, true);
        if (!fb) { this.#write(cat); throw e; }
        rec = fb;
      }
      const attemptId = "attempt_" + randomUUID(), previous = cat.current;
      cat.session = { attemptId, releaseId: rec.id, pid: process.pid, childPids: [], startedAt: this.#now() };
      this.#newTx(cat, previous, rec.id, "activating");
      this.#write(cat, "launch-started", rec.id);
      return { attemptId, releaseId: rec.id, root: rec.root, manifest: rec.manifest, previousReleaseId: previous, recovered };
    });
  }

  trackProcess(attemptId: string, pid: number): Promise<void> {
    return this.#mutate((cat) => {
      const s = this.#ownSession(cat, attemptId);
      safeInt(pid, 1);
      if (!s.childPids.includes(pid)) s.childPids.push(pid);
      if (s.childPids.length > 16) fail("too_many_processes", "关联进程过多。");
      this.#write(cat);
    });
  }
  markReady(attemptId: string): Promise<void> {
    return this.#mutate((cat) => {
      const s = this.#ownSession(cat, attemptId);
      if (s.readyAt) return;
      const before = cat.current, rec = cat.releases[s.releaseId]!;
      s.readyAt = rec.readyAt = this.#now();
      rec.normalLaunches = (rec.normalLaunches ?? 0) + 1; rec.startupInterruptions = 0;
      rec.status = rec.id === cat.baseline ? "baseline" : "ready";
      cat.current = rec.id;
      if (cat.pending === rec.id) delete cat.pending;
      cat.history = this.#selectHistory(cat, rec.id, before);
      this.#endTx(cat, "committed");
      this.#write(cat, "launch-ready", rec.id);
    });
  }
  markFailed(attemptId: string, error: unknown): Promise<RelRec | null> {
    return this.#mutate(async (cat) => {
      const failed = this.#ownSession(cat, attemptId).releaseId, detail = error instanceof Error ? error.message : String(error);
      cat.releases[failed]!.status = "failed";
      const fb = await this.#fallback(cat, failed);
      delete cat.session; delete cat.pending;
      if (fb) cat.current = fb.id;
      if (cat.stable === failed) cat.stable = fb?.id;
      cat.history = cat.history.filter((id) => id !== failed);
      this.#endTx(cat, "reverted", detail);
      this.#write(cat, "launch-failed", failed, detail);
      return fb;
    });
  }
  markStopped(attemptId?: string): Promise<void> {
    return this.#mutate((cat) => {
      if (!cat.session) return;
      const s = this.#ownSession(cat, attemptId ?? cat.session.attemptId), rec = cat.releases[s.releaseId]!;
      this.#assertInactive(s.childPids, "后台进程仍在运行。");
      if (s.readyAt) {
        rec.usedMs = (rec.usedMs ?? 0) + Math.max(0, this.#now() - s.readyAt);
        if ((rec.normalLaunches ?? 0) >= 2 && rec.usedMs >= 86_400_000) cat.stable = rec.id;
      }
      delete cat.session; this.#write(cat);
    });
  }
  rollback(id?: string): Promise<RelRec> {
    return this.#mutate(async (cat) => {
      this.#assertOffline(cat);
      const target = id ? this.#record(cat, id) : await this.#fallback(cat, cat.current);
      if (!target) return fail("no_compatible_release", "无兼容恢复版本。");
      if (target.status === "failed" || !this.#compatible(target.manifest)) fail("incompatible_release", "目标版本不兼容或已隔离。");
      await verifyReleaseIdentity(target.root, target.manifest);
      const prev = cat.current;
      cat.releases[target.id]!.startupInterruptions = 0; cat.current = target.id;
      delete cat.pending; delete cat.session;
      this.#newTx(cat, prev, target.id, "committed", true);
      cat.history = this.#selectHistory(cat, target.id, prev);
      this.#write(cat, "offline-rollback", target.id);
      return target;
    });
  }
  relocateRelease(id: string, newRoot: string): Promise<void> {
    return this.#mutate(async (cat) => {
      this.#assertOffline(cat);
      const rec = this.#record(cat, id);
      if (rec.managed) fail("managed_release", "受管制品不能迁出。");
      const root = await fsp.realpath(newRoot);
      await verifyReleaseIdentity(root, rec.manifest);
      cat.releases[id]!.root = root; this.#write(cat);
    });
  }

  async inspect(): Promise<RecoveryInspection> {
    const { catalog: cat, warnings } = this.#read(), releases: RelRec[] = [];
    for (const id of Object.keys(cat.releases)) {
      try { releases.push(this.#record(cat, id)); } catch (e) { warnings.push(`无法读取版本 ${id}：${redact(errMsg(e))}`); }
    }
    const hostDv = this.#host.dataVersion;
    let diskDv: number | undefined;
    try { diskDv = this.#dataVersion(); } catch (e) { warnings.push(`无法核对磁盘格式：${redact(errMsg(e))}`); }
    for (const r of releases) {
      if (r.manifest.dataVersion !== hostDv || r.manifest.dataVersion !== diskDv) {
        warnings.push(`版本 ${r.id} 的数据写入格式为 ${r.manifest.dataVersion}，当前宿主为 ${hostDv}、磁盘为 ${diskDv ?? "无法确认"}，不能应用。`);
      }
    }
    const get = (id?: string) => releases.find((r) => r.id === id) ?? null;
    return {
      formatVersion: 1, initialized: Boolean(cat.current), current: get(cat.current), pending: get(cat.pending), baseline: get(cat.baseline),
      history: cat.history.map(get).filter((r): r is RelRec => r !== null), releases,
      session: cat.session ? structuredClone(cat.session) : null, transaction: cat.transaction ? structuredClone(cat.transaction) : null, warnings,
      protectedReleaseIds: [...this.#protected(cat, warnings)],
      storage: { managedBytes: releases.reduce((s, r) => s + (r.managed ? r.bytes : 0), 0), budgetBytes: this.#budget },
    };
  }
  #protected(cat: Catalog, warnings?: string[], extra: readonly string[] = []): Set<string> {
    const tx = cat.transaction && !["committed", "reverted"].includes(cat.transaction.phase) ? [cat.transaction.from, cat.transaction.target] : [];
    const roots = new Set(uniq([cat.current, cat.pending, cat.baseline, cat.stable, ...cat.history, cat.session?.releaseId, ...extra, ...tx]));
    const queue = [...roots], seen = new Set<string>();
    for (const id of queue) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (!cat.releases[id]) {
        const msg = `源码基线 ${id} 缺失。`;
        if (!warnings) fail("missing_base_release", msg);
        warnings.push(msg); continue;
      }
      try { const base = this.#record(cat, id).manifest.baseReleaseId; if (base) { roots.add(base); queue.push(base); } }
      catch (e) { if (!warnings) throw e; const msg = `无法核对基线 ${id}：${redact(errMsg(e))}`; if (!warnings.includes(msg)) warnings.push(msg); }
    }
    return roots;
  }
  async protectedReleaseIds(): Promise<string[]> {
    const loaded = this.#read();
    if (loaded.warnings.length) fail("catalog_recovery_required", "恢复索引损坏。");
    return [...this.#protected(loaded.catalog)];
  }
  withOfflineMaintenance<T>(action: (protectedRecords: RelRec[]) => Promise<T>): Promise<T> {
    return this.#mutate(async (cat) => { this.#assertOffline(cat); return action([...this.#protected(cat)].map((id) => this.#record(cat, id))); });
  }

  async #gcLocked(cat: Catalog, dryRun: boolean, extra: readonly string[] = []): Promise<{ removed: string[]; reclaimedBytes: number }> {
    const roots = this.#protected(cat, undefined, extra), removed: string[] = [];
    let reclaimedBytes = 0;
    for (const r of Object.values(cat.releases)) {
      if (roots.has(r.id)) continue;
      const dir = dirname(this.#pay(r.id));
      if (r.managed && fs.existsSync(dir)) this.#owned(dir, r.id);
      removed.push(r.id); reclaimedBytes += r.bytes;
    }
    if (dryRun) return { removed, reclaimedBytes };
    if (removed.length) {
      this.#pushIntents(removed.map((id): Intent => ({ id: randomUUID(), kind: "delete", releaseId: id, managed: cat.releases[id]!.managed, createdAt: this.#now() })));
      for (const id of removed) delete cat.releases[id];
      this.#write(cat, "history-cleanup-prepared", undefined, `${removed.length} unreferenced releases`);
    }
    await this.#resumeIntents(cat);
    const keep = cat.transaction?.id + ".json";
    const exp = (await fsp.readdir(this.#p.tx))
      .filter((n) => n.endsWith(".json") && prefixedUuid(n.slice(0, -5), "transaction_") && n !== keep)
      .map((n) => ({ n, t: fs.lstatSync(join(this.#p.tx, n)).mtimeMs }))
      .sort((a, b) => a.t - b.t);
    for (const { n } of exp.slice(0, Math.max(0, exp.length - 199))) await fsp.rm(join(this.#p.tx, n));
    return { removed, reclaimedBytes };
  }
  gc(opts: { dryRun?: boolean } = {}): Promise<{ removed: string[]; reclaimedBytes: number }> {
    return opts.dryRun ? this.#gcLocked(this.#read().catalog, true) : this.#mutate((cat) => this.#gcLocked(cat, false));
  }

  async exportDiagnostics(dest?: string): Promise<Record<string, unknown>> {
    const inspection = await this.inspect(), f = this.#p.log;
    const events: unknown[] = fs.existsSync(f) ? withReadFd(f, (fd, st) => {
      if (!st.isFile()) fail("unsafe_diagnostic_file", "诊断日志无效。");
      const sz = Math.min(st.size, 256 * 1024), buf = Buffer.alloc(sz);
      fs.readSync(fd, buf, 0, sz, st.size - sz);
      const lines = buf.toString("utf8").split("\n");
      if (st.size > sz) lines.shift();
      return lines.filter(Boolean).slice(-100).map((l) => { try { return JSON.parse(l); } catch { return { detail: "[truncated diagnostic event]" }; } });
    }) : [];
    const diag = JSON.parse(JSON.stringify({ formatVersion: 1, exportedAt: this.#now(), dataDir: this.dataDir, inspection, events }, (_k, v) => (typeof v === "string" ? redact(v) : v))) as Record<string, unknown>;
    if (dest) {
      if (!isAbsolute(dest) || inside(join(this.dataDir, "hub"), dest) || inside(this.versionsDir, dest)) fail("unsafe_export_target", "导出路径无效。");
      const fd = fs.openSync(resolve(dest), "wx", 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(diag, null, 2) + "\n"); } finally { fs.closeSync(fd); }
    }
    return diag;
  }
  async repairInstructions(): Promise<string> {
    const st = await this.inspect();
    return [`Kulo 本地修复信息 (${this.dataDir}, current=${st.current?.id ?? "none"})`, `Run: kulo-rescue inspect --data-dir ${JSON.stringify(this.dataDir)} --json`, ...st.warnings].join("\n");
  }
}
