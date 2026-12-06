import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type { SkillAudience, SkillRecord, SkillSnapshot } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { fileMapDigest, mkdirPrivateSync, walkSyncSegments } from "./archive-source-installer.js";
import {
  assertRelPath, cloneDoc as clone, decodeUtf8, isContained, isErrCode, isHex64, isRegularDir,
  kset, matchCommandReceipt, own, readNoFollowFileSync, readSafeId, readSafeText, safeInt,
  sha256 as digest, vals,
} from "./capability-helpers.js";
import {
  COMPUTER_ONLY_SKILLS, SKILL_AUDIENCES, SkillRuntimeError, detectReactWorkspace, isSkillApplicable,
  loadSkillPresets, parseSkillAudiences, parseSkillFrontmatter, readEnvBinaryFile, readEnvDirPages,
  sameFileInfo, stageProjectSkillSource,
  type SkillPreset, type SkillPresetCondition, type SkillRuntimeContext, type StageProjectSkillOptions,
} from "./skill-runtime.js";
import {
  SKILL_SENSITIVE, SkillSourceError, installSkillSource, parseSkillSource, walkSkillTree, type SkillSourceSpec,
} from "./skill-sources.js";

export {
  SkillRuntimeError, SkillSourceError, detectReactWorkspace, readEnvBinaryFile, readEnvDirPages,
  sameFileInfo, stageProjectSkillSource, type SkillRuntimeContext, type StageProjectSkillOptions,
};

const BUILTINS = ["genui-cards", "interactive-html"] as const;
const SYSTEM_GUIDES = ["capability-setup"] as const;
const ACTIONS = kset("import enable disable update remove rollback");
export type SystemSkillGuideId = (typeof SYSTEM_GUIDES)[number];
const MAX_FILE = 4 * 1024 * 1024;
const MAX_TEXT = 256 * 1024;
const queues = new Map<string, SerialQueue>();
const leases = new Map<string, number>();

export class SkillError extends KuloHttpError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
    this.name = "SkillError";
  }
}
interface SkillFile { size: number; hash: string; executable: boolean }
interface SkillVersion { record: SkillRecord; files: Record<string, SkillFile>; manualOnly?: boolean; commit?: string }
interface StoredSkill {
  record: SkillRecord; versions: Record<string, SkillVersion>; order: string[];
  retired?: Record<string, SkillVersion>; removed?: boolean;
}
export interface KuloSkillsState {
  revision: number; skills: Record<string, StoredSkill>; commands: Record<string, { fingerprint: string }>;
}
export const KuloSkillsDoc = defineDoc<KuloSkillsState & JsonObject>({
  kind: "kulo.skills", version: 1, scope: "session",
  initial: () => ({ revision: 0, skills: {}, commands: {} }) as KuloSkillsState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
export interface KuloSkillsOptions {
  harness: Harness; stateDir: string; onChanged?: () => void | Promise<void>;
  resolveLocalSource?: (source: string) => Promise<{ directory: string; dispose(): Promise<void> }>;
  retention?: {
    maxVersionsPerSkill?: number; maxBytesPerSkill?: number; maxTotalBytes?: number;
    protectedVersions?: () => readonly { id: string; version: string }[];
  };
}
export interface ManageSkillInput {
  action: "import" | "enable" | "disable" | "update" | "remove" | "rollback";
  id?: string; source?: string; audiences?: SkillAudience[]; expectedRevision?: number; commandId: string;
}
interface PreparedSkill {
  record: SkillRecord; files: Record<string, SkillFile>; manualOnly: boolean; commit?: string; created?: boolean;
}
type StagedResult = PreparedSkill | { skippedExistingId: string };

function fail(status: number, code: string, msg: string): never {
  throw new SkillError(status, code, msg);
}
function invalid(msg: string): never {
  fail(400, "invalid_skill", msg);
}
function notFound(msg = "Skill 不存在。"): never {
  fail(404, "skill_not_found", msg);
}
function revConflict(): never {
  fail(409, "skill_revision_conflict", "Skill 目录已更新，请重新读取。");
}
function resChanged(msg: string): never {
  fail(409, "skill_resource_changed", msg);
}
const chkAud = (a: SkillAudience) => {
  if (!SKILL_AUDIENCES.includes(a)) invalid("Skill 使用范围无效。");
};
const decodeSkillText = (bytes: Uint8Array, largeMsg: string, binMsg: string) => {
  if (bytes.byteLength > MAX_TEXT) fail(413, "skill_resource_too_large", largeMsg);
  return decodeUtf8(bytes, () => fail(400, "skill_resource_binary", binMsg));
};
const text = (v: unknown, label: string, max: number) => readSafeText(v, max, () => invalid(`${label}无效。`));
const verBytes = (v: SkillVersion) => vals(v.files).reduce((s, f) => s + f.size, 0);
const sortSkills = (a: SkillRecord, b: SkillRecord) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
const vkey = (id: string, v: string) => `${id}:${v}`;
const readNoFollow = (filePath: string, opts: Parameters<typeof readNoFollowFileSync>[1]) =>
  readNoFollowFileSync(filePath, { onChanged: () => resChanged("Skill 资源在读取期间发生变化。"), ...opts });
const resourcePath = (v: string) => assertRelPath(v, () => invalid("Skill 资源路径无效。"), {
  sensitive: SKILL_SENSITIVE, onPartFail: () => invalid("Skill 资源必须位于受管目录内，不能包含隐藏或凭证文件。"),
});
const audiences = (v: unknown, fb?: SkillAudience[]) => parseSkillAudiences(v, invalid, fb);

function parseSource(input: string): SkillSourceSpec {
  try {
    return parseSkillSource(input);
  } catch (e) {
    if (e instanceof SkillSourceError) fail(e.status, e.code, e.message);
    throw e;
  }
}

function scanSkillDirectory(srcDir: string, dest?: string): Record<string, SkillFile> {
  const files: Record<string, SkillFile> = {};
  walkSkillTree(srcDir, {
    sort: true, onError: fail,
    onTooManyEntries: () => fail(413, "skill_package_too_large", "Skill 超过目录条目上限。"),
    checkRel: resourcePath,
    onDir: (res) => {
      if (dest) mkdirPrivateSync(path.join(dest, res));
    },
    onFile: (abs, res, info) => {
      const content = readNoFollow(abs, { expectedSize: info.size, onBad: () => invalid("Skill 来源在导入期间发生变化。") });
      if (dest) fs.writeFileSync(path.join(dest, res), content, { flag: "wx", mode: 0o400 });
      files[res] = { size: content.length, hash: digest(content), executable: Boolean(info.mode & 0o111) };
    },
  });
  return files;
}

function skillMetadata(dir: string, files: Record<string, SkillFile>, scope?: SkillAudience[]) {
  const header = own(files, "SKILL.md");
  if (!header) invalid("来源目录缺少 SKILL.md。");
  if (header.size > MAX_TEXT) fail(413, "skill_resource_too_large", "SKILL.md 超过体积上限。");
  const raw = readNoFollow(path.join(dir, "SKILL.md"), {
    expectedSize: header.size, expectedHash: header.hash, onBad: () => invalid("Skill 来源在导入期间发生变化。"),
  });
  return parseSkillFrontmatter(decodeUtf8(raw, () => invalid("SKILL.md 必须是 UTF-8 文本。")), invalid, scope);
}

export class KuloSkills {
  readonly #o: KuloSkillsOptions;
  readonly #root: string;
  readonly #presets = new Map<string, SkillPreset>();
  #rootId: { dev: number; ino: number } | undefined;

  constructor(options: KuloSkillsOptions) {
    this.#o = options;
    this.#root = path.resolve(options.stateDir, "skills");
    const r = options.retention;
    if ((r?.maxVersionsPerSkill !== undefined && !safeInt(r.maxVersionsPerSkill, 3)) || [r?.maxBytesPerSkill, r?.maxTotalBytes].some((v) => v !== undefined && !safeInt(v, 1))) {
      throw new Error("Invalid Skill history retention limits");
    }
  }

  #state = () => this.#o.harness.snapshot(KuloSkillsDoc, BACKGROUND_CONTEXT);
  #commit = <T>(fn: (s: KuloSkillsState) => T | Promise<T>) =>
    this.#o.harness.commit(async (tx) => fn(await tx.doc(KuloSkillsDoc)), BACKGROUND_CONTEXT);
  #serial<T>(work: () => Promise<T>): Promise<T> {
    let q = queues.get(this.#root);
    if (!q) {
      q = new SerialQueue();
      queues.set(this.#root, q);
    }
    return q.run(work);
  }
  retainVersion(id: string, version: string): () => void {
    this.#dir(id, version);
    const key = `${this.#root}\0${vkey(id, version)}`;
    leases.set(key, (leases.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (leases.get(key) ?? 1) - 1;
      if (left) leases.set(key, left);
      else leases.delete(key);
    };
  }
  #dir(id: string, version: string): string {
    if (!/^[a-z0-9-]{1,80}$/.test(id) || !isHex64(version)) invalid("Skill 版本引用无效。");
    return path.join(this.#root, "packages", id, version);
  }
  #ensureRoot() {
    mkdirPrivateSync(this.#root, true);
    const st = fs.lstatSync(this.#root);
    if (!isRegularDir(st) || (this.#rootId && (st.dev !== this.#rootId.dev || st.ino !== this.#rootId.ino))) {
      invalid("Skill 管理目录不能为符号链接或被替换。");
    }
    this.#rootId ??= { dev: st.dev, ino: st.ino };
  }
  #resolveLocalRoot(dir: string): string {
    if (!isRegularDir(fs.lstatSync(dir))) invalid("Skill 来源需要是普通目录。");
    const canonical = fs.realpathSync(dir);
    if (isContained(this.#root, canonical) || isContained(canonical, this.#root)) invalid("Skill 来源不能包含管理目录或位于其中。");
    return canonical;
  }
  #checkCmd = (s: Readonly<KuloSkillsState> | undefined, cmd: string, fp: string): boolean =>
    Boolean(matchCommandReceipt(s?.commands, cmd, fp, () => fail(409, "skill_command_conflict", "同一操作编号不能用于不同的 Skill 请求。")));
  #findConflict = (s: Readonly<KuloSkillsState> | undefined, name: string, id: string) =>
    vals(s?.skills).find((e) => !e.removed && (e.record.name === name || e.record.id === id));
  #builtinRoot() {
    const adj = fileURLToPath(new URL("./skills/", import.meta.url));
    return fs.existsSync(adj) ? adj : fileURLToPath(new URL("../skills/", import.meta.url));
  }
  #isHidden = (rec: Pick<SkillRecord, "id" | "source">) => rec.source === "builtin" && Boolean(this.#presets.get(rec.id)?.hidden);
  async #withStaging<T>(fn: (work: string) => T | Promise<T>): Promise<T> {
    const w = fs.mkdtempSync(path.join(this.#root, ".staging-"));
    try {
      return await fn(w);
    } finally {
      fs.rmSync(w, { recursive: true, force: true });
    }
  }
  #protectedVersions(s: KuloSkillsState): Set<string> {
    const set = new Set<string>();
    const prefix = `${this.#root}\0`;
    for (const [id, sk] of Object.entries(s.skills)) {
      set.add(vkey(id, sk.record.version));
      for (const v of [...sk.order].reverse().filter((x) => x !== sk.record.version).slice(0, 2)) {
        set.add(vkey(id, v));
      }
    }
    for (const k of leases.keys()) {
      if (k.startsWith(prefix)) set.add(k.slice(prefix.length));
    }
    for (const ref of this.#o.retention?.protectedVersions?.() ?? []) {
      this.#dir(ref.id, ref.version);
      set.add(vkey(ref.id, ref.version));
    }
    return set;
  }
  #verifiedSnapshot(id: string, version: string, files: Record<string, SkillFile>): boolean {
    this.#dir(id, version);
    const target = walkSyncSegments(this.#root, ["packages", id, version], {
      requireDir: true, allowMissing: true, onBad: () => invalid("Skill 快照目录无效。"),
    });
    if (!target) return false;
    const chg = (): never => fail(409, "skill_snapshot_changed", "已有 Skill 快照发生变化，请移除损坏快照后重试。");
    for (const [res, file] of Object.entries(files)) {
      readNoFollow(walkSyncSegments(target, res.split("/"), { onBad: chg })!, { expectedSize: file.size, expectedHash: file.hash, onBad: chg });
    }
    return true;
  }
  #cmdId = (v: unknown) => readSafeId(v, 256, () => invalid("操作编号无效。"));
  async #afterMutation() {
    await this.#collectHistory();
    await this.#o.onChanged?.();
    return this.snapshot();
  }
  #removeOwnedSnapshot(id: string, version: string, val: SkillVersion): boolean {
    const root = fs.lstatSync(this.#root);
    const target = this.#dir(id, version);
    if (!isRegularDir(root) || !this.#rootId || root.dev !== this.#rootId.dev || root.ino !== this.#rootId.ino) return false;
    if (!fs.existsSync(target)) {
      try {
        fs.lstatSync(target);
        return false;
      } catch (e) {
        if (isErrCode(e, "ENOENT")) return true;
        throw e;
      }
    }
    try {
      walkSyncSegments(this.#root, ["packages", id, version], { requireDir: true, onBad: () => invalid("bad") });
    } catch {
      return false;
    }
    const expected = new Map<string, "file" | "directory">();
    for (const file of Object.keys(val.files)) {
      expected.set(file, "file");
      for (const parts = file.split("/"); parts.length > 1;) {
        parts.pop();
        expected.set(parts.join("/"), "directory");
      }
    }
    const inspect = (dir: string, rel = ""): boolean => fs.readdirSync(dir, { withFileTypes: true }).every((e) => {
      const res = rel ? `${rel}/${e.name}` : e.name;
      const kind = expected.get(res);
      return Boolean(kind && !e.isSymbolicLink() && (kind === "directory" ? e.isDirectory() && inspect(path.join(dir, e.name), res) : e.isFile()));
    });
    try {
      if (!inspect(target) || !this.#verifiedSnapshot(id, version, val.files)) return false;
    } catch (e) {
      if (e instanceof SkillError) return false;
      throw e;
    }
    fs.rmSync(target, { recursive: true });
    return true;
  }

  #historyUsage(state: KuloSkillsState | undefined, prot: Set<string>, reserve?: { id: string; bytes: number }) {
    const totals = new Map<string, { versions: number; bytes: number; protectedCount: number }>();
    let totalBytes = reserve?.bytes ?? 0, unprotected = 0;
    for (const [id, sk] of Object.entries(state?.skills ?? {})) {
      const all = { ...sk.retired, ...sk.versions };
      const keys = Object.keys(all);
      const bytes = vals(all).reduce((s, v) => s + verBytes(v), 0);
      const protectedCount = keys.filter((v) => prot.has(vkey(id, v))).length;
      totals.set(id, { versions: keys.length, bytes: bytes + (reserve?.id === id ? reserve.bytes : 0), protectedCount });
      totalBytes += bytes;
      unprotected += keys.length - protectedCount;
    }
    return { totals, totalBytes, unprotected };
  }
  async #collectHistory(reserve?: { id: string; bytes: number }) {
    const initial = await this.#state();
    if (!initial) return;
    const prot = this.#protectedVersions(initial);
    const p = this.#o.retention;
    const maxV = p?.maxVersionsPerSkill ?? 20;
    const maxB = p?.maxBytesPerSkill ?? 64 * 1024 * 1024;
    const maxTot = p?.maxTotalBytes ?? 256 * 1024 * 1024;
    const usage = this.#historyUsage(initial, prot, reserve);
    const cands: Array<{ id: string; version: string; value: SkillVersion }> = [];
    for (const [id, sk] of Object.entries(initial.skills)) {
      for (const v of sk.order) {
        if (!prot.has(vkey(id, v)) && sk.versions[v]) cands.push({ id, version: v, value: sk.versions[v]! });
      }
    }
    const retiring = cands.sort((a, b) => a.value.record.updatedAt - b.value.record.updatedAt).filter((c) => {
      const t = usage.totals.get(c.id)!;
      if (t.versions <= maxV && t.bytes <= maxB && usage.unprotected <= 200 && usage.totalBytes <= maxTot) return false;
      const b = verBytes(c.value);
      t.versions--;
      t.bytes -= b;
      usage.unprotected--;
      usage.totalBytes -= b;
      return true;
    });
    if (retiring.length) {
      await this.#commit((s) => {
        if (s.revision !== initial.revision) revConflict();
        const curProt = this.#protectedVersions(s);
        for (const { id, version, value } of retiring) {
          const sk = s.skills[id]!;
          if (!sk.versions[version] || curProt.has(vkey(id, version))) continue;
          if (!sk.retired) sk.retired = {};
          sk.retired[version] = clone(value);
          delete sk.versions[version];
          sk.order = sk.order.filter((x) => x !== version);
        }
      });
    }
    const state = await this.#state();
    if (!state) return;
    const protNow = this.#protectedVersions(state);
    const removed: Array<{ id: string; version: string }> = [];
    for (const [id, sk] of Object.entries(state.skills)) {
      for (const [v, val] of Object.entries(sk.retired ?? {})) {
        if (removed.length >= 16) break;
        if (!sk.versions[v] && !protNow.has(vkey(id, v)) && this.#removeOwnedSnapshot(id, v, val)) removed.push({ id, version: v });
      }
    }
    if (removed.length) {
      await this.#commit((s) => {
        for (const { id, version } of removed) {
          delete s.skills[id]?.retired?.[version];
        }
      });
    }
    if (reserve) {
      const latest = await this.#state();
      const post = this.#historyUsage(latest, latest ? this.#protectedVersions(latest) : new Set(), reserve);
      const ownStat = post.totals.get(reserve.id) ?? { versions: 0, bytes: reserve.bytes, protectedCount: 0 };
      if (post.totalBytes > maxTot || ownStat.bytes > maxB || post.unprotected > 200 || ownStat.versions - ownStat.protectedCount > Math.max(0, maxV - ownStat.protectedCount)) {
        fail(409, "skill_history_full", "Skill 历史空间不足，当前版本和受保护历史已保留。");
      }
    }
  }
  async #discardPrepared(p: PreparedSkill) {
    if (!p.created) return;
    const s = await this.#state();
    const sk = s?.skills[p.record.id];
    if (sk?.versions[p.record.version] || sk?.retired?.[p.record.version] || (s && this.#protectedVersions(s).has(vkey(p.record.id, p.record.version)))) return;
    this.#removeOwnedSnapshot(p.record.id, p.record.version, p);
  }
  #stageSnapshot(
    work: string, canonical: string, id: string, kind: SkillRecord["source"],
    opts: { scope?: SkillAudience[]; sourceUrl?: string; enabled?: boolean; commit?: string; skipIfConflict?: Readonly<KuloSkillsState> },
  ): StagedResult {
    const dest = path.join(work, "snapshot");
    mkdirPrivateSync(dest);
    const files = scanSkillDirectory(canonical, dest);
    const { manualOnly, ...meta } = skillMetadata(dest, files, opts.scope);
    const hit = opts.skipIfConflict ? this.#findConflict(opts.skipIfConflict, meta.name, id) : undefined;
    if (hit) return { skippedExistingId: hit.record.id };
    const version = fileMapDigest(files);
    const target = this.#dir(id, version);
    walkSyncSegments(this.#root, ["packages", id], { create: true, requireDir: true, onBad: () => invalid("Skill 管理目录不能包含符号链接。") });
    const created = !this.#verifiedSnapshot(id, version, files);
    if (created) fs.renameSync(dest, target);
    const now = Date.now();
    return compact({
      record: compact({ id, ...meta, source: kind, sourceUrl: opts.sourceUrl, version, enabled: opts.enabled ?? true, createdAt: now, updatedAt: now }),
      files, manualOnly, created, commit: opts.commit,
    }) as PreparedSkill;
  }

  async readSystemGuide(id: SystemSkillGuideId, resource = "SKILL.md"): Promise<string> {
    if (!SYSTEM_GUIDES.includes(id)) notFound("系统指引不存在。");
    const root = path.join(this.#builtinRoot(), id);
    if (!isRegularDir(fs.lstatSync(root))) notFound("系统指引目录无效。");
    const loc = walkSyncSegments(root, resourcePath(resource).split("/"), {
      onMissing: () => fail(404, "skill_resource_not_found", "系统指引资源不存在。"),
      onBad: () => resChanged("系统指引位置无效。"),
    })!;
    return decodeSkillText(
      readNoFollow(loc, { maxSize: MAX_TEXT, onBad: () => fail(413, "skill_resource_too_large", "系统指引资源过大。") }),
      "系统指引资源过大。", "系统指引资源不是 UTF-8 文本。",
    );
  }

  async initialize(): Promise<void> {
    await this.#serial(async () => {
      this.#ensureRoot();
      const builtinRoot = this.#builtinRoot();
      const presets = loadSkillPresets(builtinRoot);
      this.#presets.clear();
      for (const p of presets) {
        this.#presets.set(p.id, p);
      }
      const bundled: Array<{ id: string; directory: string; audiences: SkillAudience[]; enabled: boolean; hidden?: boolean }> = [
        ...BUILTINS.map((name) => ({ id: name, directory: name, audiences: (name === "genui-cards" ? ["chat", "settings"] : ["chat", "worker"]) as SkillAudience[], enabled: true })),
        ...presets,
      ];
      const active = new Set(bundled.map((e) => e.id));
      let changed = false;
      for (const entry of bundled) {
        const prepared = await this.#prepare(parseSource(path.join(builtinRoot, entry.directory)), entry.id, "builtin", entry.audiences, own((await this.#state())?.skills, entry.id));
        prepared.record.enabled = entry.enabled;
        await this.#commit((s) => {
          const prev = own(s.skills, entry.id);
          const fixed = entry.hidden ? [...entry.audiences].sort() : undefined;
          if (prev?.record.version === prepared.record.version && !prev.removed && (!fixed || (prev.record.enabled === entry.enabled && JSON.stringify(prev.record.audiences) === JSON.stringify(fixed)))) {
            return;
          }
          this.#put(s, prepared, prev);
          if (entry.hidden) {
            s.skills[entry.id]!.record.enabled = entry.enabled;
            s.skills[entry.id]!.record.audiences = fixed!;
          }
          changed = true;
          s.revision++;
        });
      }
      await this.#commit((s) => {
        let retired = false;
        for (const [id, e] of Object.entries(s.skills)) {
          if (e.record.source !== "builtin" || e.removed || active.has(id)) continue;
          e.removed = true;
          e.record.enabled = false;
          e.record.updatedAt = Date.now();
          retired = true;
        }
        if (retired) {
          changed = true;
          s.revision++;
        }
      });
      if (changed) await this.#collectHistory();
    });
  }

  async snapshot(): Promise<SkillSnapshot> {
    const s = await this.#state();
    return {
      revision: s?.revision ?? 0,
      skills: vals(s?.skills).filter((e) => !e.removed && !this.#isHidden(e.record)).map((e) => clone(e.record)).sort(sortSkills),
    };
  }
  async runtimeRequirements(audience: SkillAudience, id?: string) {
    chkAud(audience);
    const s = await this.#state();
    const entries = id ? [own(s?.skills, id)] : vals(s?.skills);
    const conds = entries.flatMap((e) =>
      !e || e.removed || !e.record.enabled || e.record.source !== "builtin" || !e.record.audiences.includes(audience) || (!id && e.versions[e.record.version]?.manualOnly)
        ? [] : [this.#presets.get(e.record.id)?.condition].filter((c): c is SkillPresetCondition => Boolean(c)),
    );
    const androidDomain = audience === "worker" && entries.some((e) => e && !e.removed && e.record.enabled && e.record.source === "builtin" && COMPUTER_ONLY_SKILLS.has(e.record.id));
    return {
      targetDevice: conds.some((c) => Boolean(c.capability || c.platform)),
      reactWorkspace: conds.some((c) => c.projectFramework === "react"),
      media: conds.some((c) => Boolean(c.mediaKind)),
      android: androidDomain || conds.some((c) => Boolean(c.androidAvailable)),
      customization: conds.some((c) => Boolean(c.customizationEnabled)),
      memoryKnowledge: conds.some((c) => Boolean(c.memoryKnowledgeEnabled)),
    };
  }
  async catalog(audience: SkillAudience, runtime?: SkillRuntimeContext): Promise<SkillRecord[]> {
    chkAud(audience);
    return vals((await this.#state())?.skills)
      .filter((e) => !e.removed && e.record.enabled && e.record.audiences.includes(audience) && !e.versions[e.record.version]?.manualOnly && isSkillApplicable(e.record, this.#presets, runtime))
      .map((e) => clone(e.record)).sort(sortSkills);
  }
  async #version(id: string, audience: SkillAudience, version?: string, runtime?: SkillRuntimeContext) {
    chkAud(audience);
    const stored = own((await this.#state())?.skills, id);
    if (!stored || stored.removed) notFound();
    if (!stored.record.enabled || !stored.record.audiences.includes(audience)) fail(403, "skill_scope_denied", "当前 Agent 不能读取这个 Skill。");
    if (!isSkillApplicable(stored.record, this.#presets, runtime)) fail(403, "skill_context_denied", "该预置 Skill 不适用于当前执行设备或项目。");
    const value = own(stored.versions, version ?? stored.record.version) ?? fail(404, "skill_version_not_found", "Skill 版本不存在。");
    return { record: clone(stored.record), value: clone(value) };
  }
  async resources(id: string, audience: SkillAudience, version?: string, runtime?: SkillRuntimeContext) {
    return Object.entries((await this.#version(id, audience, version, runtime)).value.files).map(([p, info]) => ({ path: p, ...info }));
  }
  async describe(id: string, audience: SkillAudience, version?: string, runtime?: SkillRuntimeContext): Promise<SkillRecord> {
    const { record, value } = await this.#version(id, audience, version, runtime);
    return { ...value.record, enabled: record.enabled, audiences: record.audiences };
  }
  async readBytes(id: string, resource = "SKILL.md", audience: SkillAudience = "chat", version?: string, runtime?: SkillRuntimeContext): Promise<Uint8Array> {
    const release = version ? this.retainVersion(id, version) : undefined;
    try {
      const name = resourcePath(resource);
      const { value } = await this.#version(id, audience, version, runtime);
      const file = own(value.files, name) ?? fail(404, "skill_resource_not_found", "Skill 资源不存在。");
      this.#dir(id, value.record.version);
      const loc = walkSyncSegments(this.#root, ["", "packages", id, value.record.version, ...name.split("/")], {
        onBad: () => resChanged("Skill 资源位置已变化，请重新导入。"),
      })!;
      return readNoFollow(loc, { expectedSize: file.size, maxSize: MAX_FILE, expectedHash: file.hash, onBad: () => resChanged("Skill 资源已变化，请重新导入。") });
    } finally {
      release?.();
    }
  }
  async read(id: string, resource = "SKILL.md", audience: SkillAudience = "chat", version?: string, runtime?: SkillRuntimeContext): Promise<string> {
    return decodeSkillText(await this.readBytes(id, resource, audience, version, runtime), "该资源过大，请通过受控文件资源使用。", "该资源不是 UTF-8 文本。");
  }

  #put(s: KuloSkillsState, p: PreparedSkill, prev?: StoredSkill) {
    const keep = prev && !prev.removed;
    const record = {
      ...p.record, createdAt: prev?.record.createdAt ?? p.record.createdAt,
      enabled: keep ? prev.record.enabled : p.record.enabled,
      audiences: keep ? prev.record.audiences : p.record.audiences,
    };
    s.skills[record.id] = {
      record,
      versions: { ...(prev?.versions ?? {}), [record.version]: compact({ record: p.record, files: p.files, manualOnly: p.manualOnly, commit: p.commit }) },
      order: [...(prev?.order ?? []).filter((v) => v !== record.version), record.version],
      retired: Object.fromEntries(Object.entries(prev?.retired ?? {}).filter(([v]) => v !== record.version)),
    };
  }
  async #commitPrepared<T>(before: Readonly<KuloSkillsState> | undefined, prepared: PreparedSkill | undefined, fn: (s: KuloSkillsState) => T): Promise<T> {
    if (prepared) {
      const sk = before?.skills[prepared.record.id];
      if (!sk?.versions[prepared.record.version] && !sk?.retired?.[prepared.record.version]) {
        try {
          await this.#collectHistory({ id: prepared.record.id, bytes: verBytes(prepared) });
        } catch (e) {
          await this.#discardPrepared(prepared);
          throw e;
        }
      }
    }
    try {
      return await this.#commit(fn);
    } catch (e) {
      if (prepared) await this.#discardPrepared(prepared);
      throw e;
    }
  }

  manage(input: ManageSkillInput): Promise<SkillSnapshot> {
    return this.#serial(async () => {
      const cmd = this.#cmdId(input.commandId);
      if (!ACTIONS.has(input.action)) invalid("Skill 操作无效。");
      if (input.expectedRevision !== undefined && !safeInt(input.expectedRevision)) invalid("Skill revision 无效。");
      const scope = input.audiences === undefined ? undefined : audiences(input.audiences);
      const source = input.source === undefined ? undefined : parseSource(input.source);
      const fp = digest(JSON.stringify({ action: input.action, id: input.id, source: source?.locator, audiences: scope, expectedRevision: input.expectedRevision }));
      const before = await this.#state();
      if (this.#checkCmd(before, cmd, fp)) return this.snapshot();
      if (input.expectedRevision !== undefined && input.expectedRevision !== (before?.revision ?? 0)) revConflict();
      const prev = input.id ? own(before?.skills, input.id) : undefined;
      if (input.action !== "import" && (!prev || prev.removed)) notFound();
      if (prev && this.#isHidden(prev.record)) fail(400, "builtin_skill_managed", "该能力内置指引随对应能力开关自动管理。");
      if (prev?.record.source === "builtin" && ["update", "remove", "rollback"].includes(input.action)) {
        fail(400, "builtin_skill_managed", "内置 Skill 随应用维护。");
      }
      const prepared = input.action === "import"
        ? await this.#prepare(source ?? invalid("请提供 Skill 来源。"), `import-${digest(source!.locator).slice(0, 32)}`, source!.kind, scope)
        : input.action === "update"
          ? await this.#prepare(parseSource(prev?.record.sourceUrl ?? invalid("该 Skill 没有可更新来源。")), prev!.record.id, prev!.record.source, scope ?? prev!.record.audiences)
          : undefined;
      await this.#commitPrepared(before, prepared, (s) => {
        if (this.#checkCmd(s, cmd, fp)) return;
        if (s.revision !== (before?.revision ?? 0)) revConflict();
        if (prepared) {
          this.#put(s, prepared, own(s.skills, prepared.record.id));
          if (scope) s.skills[prepared.record.id]!.record.audiences = scope;
        } else {
          const st = s.skills[input.id!]!;
          if (input.action === "enable" || input.action === "disable") {
            st.record.enabled = input.action === "enable";
            if (scope) st.record.audiences = scope;
          } else if (input.action === "remove") {
            st.removed = true;
            st.record.enabled = false;
          } else if (input.action === "rollback") {
            const ver = [...st.order].reverse().find((x) => x !== st.record.version) ?? fail(409, "skill_no_previous_version", "没有可回退的 Skill 版本。");
            st.record = { ...clone(st.versions[ver]!.record), enabled: st.record.enabled, audiences: st.record.audiences, createdAt: st.record.createdAt };
          }
          st.record.updatedAt = Date.now();
        }
        s.commands[cmd] = { fingerprint: fp };
        s.revision++;
      });
      return this.#afterMutation();
    });
  }

  importLocalSnapshot(input: {
    stagingDirectory: string; sourceLocator: string; commandId: string; enabled?: boolean; audiences?: SkillAudience[];
  }): Promise<{ status: "imported" | "skipped"; record?: SkillRecord; existingId?: string; snapshot: SkillSnapshot }> {
    return this.#serial(async () => {
      const cmd = this.#cmdId(input.commandId);
      const sourceLocator = text(input.sourceLocator, "Skill 来源", 4096);
      const scope = audiences(input.audiences ?? ["worker"]);
      const enabled = input.enabled === true;
      this.#ensureRoot();
      const canonical = this.#resolveLocalRoot(input.stagingDirectory);
      const id = `import-${digest(sourceLocator).slice(0, 32)}`;
      const fp = digest(JSON.stringify({ action: "import-snapshot", id, sourceLocator, audiences: scope, enabled }));
      const before = await this.#state();
      if (this.#checkCmd(before, cmd, fp)) {
        const snap = await this.snapshot();
        const rec = snap.skills.find((e) => e.id === id);
        return { status: rec ? "imported" : "skipped", ...(rec ? { record: rec } : {}), snapshot: snap };
      }
      const staged = await this.#withStaging((work) => this.#stageSnapshot(work, canonical, id, "local", { scope, sourceUrl: sourceLocator, enabled, skipIfConflict: before }));
      if ("skippedExistingId" in staged) return { status: "skipped", existingId: staged.skippedExistingId, snapshot: await this.snapshot() };
      const skippedId = await this.#commitPrepared(before, staged, (s) => {
        if (this.#checkCmd(s, cmd, fp)) return undefined;
        const hit = this.#findConflict(s, staged.record.name, staged.record.id);
        if (hit) return hit.record.id;
        this.#put(s, staged, own(s.skills, staged.record.id));
        s.skills[staged.record.id]!.record.enabled = enabled;
        s.skills[staged.record.id]!.record.audiences = scope;
        s.commands[cmd] = { fingerprint: fp };
        s.revision++;
        return undefined;
      });
      if (skippedId) {
        await this.#discardPrepared(staged);
        return { status: "skipped", existingId: skippedId, snapshot: await this.snapshot() };
      }
      const snapshot = await this.#afterMutation();
      return { status: "imported", record: snapshot.skills.find((e) => e.id === staged.record.id), snapshot };
    });
  }

  async #prepare(source: SkillSourceSpec, id: string, kind: SkillRecord["source"], scope?: SkillAudience[], prev?: StoredSkill): Promise<PreparedSkill> {
    this.#ensureRoot();
    return this.#withStaging(async (work) => {
      let resolved: { directory: string; commit?: string; dispose(): Promise<void> } | undefined;
      try {
        if (source.kind === "local" && !source.locator.startsWith("project://")) {
          const canonical = this.#resolveLocalRoot(source.input);
          if (kind === "builtin" && prev?.record.source === "builtin" && !prev.removed) {
            const files = scanSkillDirectory(canonical);
            const { manualOnly, ...meta } = skillMetadata(canonical, files, scope);
            const version = fileMapDigest(files);
            if (prev.record.version === version && this.#verifiedSnapshot(id, version, files)) {
              const now = Date.now();
              return { record: { id, ...meta, source: kind, version, enabled: true, createdAt: now, updatedAt: now }, files, manualOnly };
            }
          }
        }
        mkdirPrivateSync(path.join(work, "source"));
        resolved = await installSkillSource(source, {
          stagingDir: path.join(work, "source"), resolveLocalSource: this.#o.resolveLocalSource,
          validateDirectory: (dir) => {
            skillMetadata(dir, scanSkillDirectory(dir));
          },
        });
        return this.#stageSnapshot(work, fs.realpathSync(resolved.directory), id, kind, {
          scope, sourceUrl: kind !== "builtin" ? source.locator : undefined, commit: resolved.commit,
        }) as PreparedSkill;
      } catch (e) {
        if (e instanceof SkillError) throw e;
        if (e instanceof SkillSourceError) fail(e.status, e.code, e.message);
        if (isErrCode(e, "ENOENT")) fail(404, "skill_source_not_found", "Skill 来源或资源不存在。");
        throw e;
      } finally {
        if (resolved) await resolved.dispose();
      }
    });
  }
}
