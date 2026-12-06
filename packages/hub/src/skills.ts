import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type { MediaKind, SkillAudience, SkillRecord, SkillSnapshot } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import {
  cloneDoc as clone, decodeUtf8, isCommitHex, isContained, isErrCode, isHex64,
  isRegularDir, isRegularFile, isSlug, kset, own, PROTO_KEYS, readSafeId,
  readSafeText, safeInt, sha256 as digest, vals,
} from "./capability-helpers.js";
import {
  installSkillSource, parseSkillSource, SKILL_SENSITIVE, SkillSourceError,
  walkSkillTree, type SkillSourceSpec,
} from "./skill-sources.js";
import type { SkillRuntimeContext } from "./skill-runtime.js";

const AUDIENCES: SkillAudience[] = ["settings", "chat", "worker"];
const BUILTINS = ["genui-cards", "interactive-html"] as const, SYSTEM_GUIDES = ["capability-setup"] as const;
const COMPUTER_ONLY = kset("interactive-html diagram-design");
const COND_KEYS = kset("capability platform projectFramework mediaKind androidAvailable customizationEnabled memoryKnowledgeEnabled");
const COND_CAPS = kset("agent-browser agent-desktop"), COND_PLATS = kset("darwin linux win32"), COND_MEDIA = kset("image video");
const COND_BOOLS = ["androidAvailable", "customizationEnabled", "memoryKnowledgeEnabled"] as const;
const ACTIONS = kset("import enable disable update remove rollback");
export type SystemSkillGuideId = (typeof SYSTEM_GUIDES)[number];

const MAX_FILE = 4 * 1024 * 1024, MAX_TEXT = 256 * 1024;
const queues = new Map<string, SerialQueue>(), leases = new Map<string, number>();

export class SkillError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "SkillError"; }
}
interface SkillPresetCondition {
  capability?: "agent-browser" | "agent-desktop"; platform?: "darwin" | "linux" | "win32";
  projectFramework?: "react"; mediaKind?: MediaKind;
  androidAvailable?: boolean; customizationEnabled?: boolean; memoryKnowledgeEnabled?: boolean;
}
interface SkillPreset {
  id: string; directory: string; audiences: SkillAudience[]; enabled: boolean; hidden?: boolean;
  condition: SkillPresetCondition;
  upstream?: { repository: string; ref: string; version?: string; sourcePath: string; license: string };
}
interface SkillFile { size: number; hash: string; executable: boolean }
interface SkillVersion { record: SkillRecord; files: Record<string, SkillFile>; manualOnly?: boolean; commit?: string }
interface StoredSkill { record: SkillRecord; versions: Record<string, SkillVersion>; order: string[]; retired?: Record<string, SkillVersion>; removed?: boolean }
export interface KuloSkillsState { revision: number; skills: Record<string, StoredSkill>; commands: Record<string, { fingerprint: string }> }
export const KuloSkillsDoc = defineDoc<KuloSkillsState & JsonObject>({
  kind: "kulo.skills", version: 1, scope: "session",
  initial: () => ({ revision: 0, skills: {}, commands: {} }) as KuloSkillsState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
export interface KuloSkillsOptions {
  harness: Harness; stateDir: string; onChanged?: () => void | Promise<void>;
  resolveLocalSource?: (source: string) => Promise<{ directory: string; dispose(): Promise<void> }>;
  retention?: { maxVersionsPerSkill?: number; maxBytesPerSkill?: number; maxTotalBytes?: number; protectedVersions?: () => readonly { id: string; version: string }[] };
}
export interface ManageSkillInput {
  action: "import" | "enable" | "disable" | "update" | "remove" | "rollback";
  id?: string; source?: string; audiences?: SkillAudience[]; expectedRevision?: number; commandId: string;
}
interface PreparedSkill { record: SkillRecord; files: Record<string, SkillFile>; manualOnly: boolean; commit?: string; created?: boolean }
type StagedResult = PreparedSkill | { skippedExistingId: string };

function fail(status: number, code: string, msg: string): never { throw new SkillError(status, code, msg); }
function invalid(msg: string): never { fail(400, "invalid_skill", msg); }
const text = (v: unknown, label: string, max: number) => readSafeText(v, max, () => invalid(`${label}无效。`));
const verBytes = (v: SkillVersion) => vals(v.files).reduce((s, f) => s + f.size, 0);
const verDigest = (files: Record<string, SkillFile>) => digest(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))));
const sortSkills = (a: SkillRecord, b: SkillRecord) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
const mkDir700 = (d: string, rec = false) => fs.mkdirSync(d, rec ? { recursive: true, mode: 0o700 } : { mode: 0o700 });
const vkey = (id: string, v: string) => `${id}:${v}`;

function audiences(v: unknown, fb: SkillAudience[] = ["chat", "worker"]): SkillAudience[] {
  if (v === undefined) return [...fb];
  if (!Array.isArray(v) || !v.length || v.some((x) => !AUDIENCES.includes(x))) invalid("Skill 使用范围无效。");
  return [...new Set(v as SkillAudience[])].sort();
}

function resourcePath(v: string): string {
  if (typeof v !== "string" || !v || v.length > 1024 || v.includes("\\") || /[\x00-\x1f\x7f]/.test(v) || path.posix.isAbsolute(v)) invalid("Skill 资源路径无效。");
  const parts = v.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith(".") || SKILL_SENSITIVE.test(p) || PROTO_KEYS.has(p))) {
    invalid("Skill 资源必须位于受管目录内，不能包含隐藏或凭证文件。");
  }
  return parts.join("/");
}

function walkSegments(
  root: string, parts: readonly string[],
  opts: { create?: boolean; requireDir?: boolean; allowMissing?: boolean; onMissing?: () => never; onBad: () => never },
): string | undefined {
  let loc = root;
  for (const part of parts) {
    if (part) loc = path.join(loc, part);
    if (!fs.existsSync(loc)) {
      if (opts.create) mkDir700(loc);
      else if (opts.allowMissing) return undefined;
      else (opts.onMissing ?? opts.onBad)();
    }
    const st = fs.lstatSync(loc);
    if (st.isSymbolicLink() || (opts.requireDir && !st.isDirectory())) opts.onBad();
  }
  return loc;
}

function parseSource(input: string): SkillSourceSpec {
  try { return parseSkillSource(input); } catch (e) { if (e instanceof SkillSourceError) fail(e.status, e.code, e.message); throw e; }
}

function loadSkillPresets(dir: string): SkillPreset[] {
  const file = path.join(dir, "presets.json"), info = fs.lstatSync(file);
  if (!isRegularFile(info) || info.size > 64 * 1024) throw new Error("Invalid bundled Skill preset manifest");
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as { schemaVersion?: number; presets?: SkillPreset[] };
  if (data.schemaVersion !== 1 || !Array.isArray(data.presets) || data.presets.length > 32) throw new Error("Invalid bundled Skill preset manifest");
  const ids = new Set<string>();
  for (const p of data.presets) {
    const c = p?.condition as Record<string, unknown> | undefined;
    if (!p || !isSlug(p.id) || p.directory !== p.id || ids.has(p.id)
      || !Array.isArray(p.audiences) || !p.audiences.length || p.audiences.some((a) => !AUDIENCES.includes(a))
      || typeof p.enabled !== "boolean" || (p.hidden !== undefined && typeof p.hidden !== "boolean")
      || !isRecord(c) || Object.keys(c).some((k) => !COND_KEYS.has(k))
      || (c.capability !== undefined && !COND_CAPS.has(String(c.capability)))
      || (c.platform !== undefined && !COND_PLATS.has(String(c.platform)))
      || (c.projectFramework !== undefined && c.projectFramework !== "react")
      || (c.mediaKind !== undefined && !COND_MEDIA.has(String(c.mediaKind)))
      || COND_BOOLS.some((k) => c[k] !== undefined && typeof c[k] !== "boolean")) throw new Error("Invalid bundled Skill preset");
    if (p.upstream !== undefined) {
      const u = p.upstream;
      if (!isRecord(u) || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(String(u.repository ?? ""))
        || !isCommitHex(u.ref) || typeof u.sourcePath !== "string" || typeof u.license !== "string") throw new Error("Invalid bundled Skill preset upstream");
    }
    ids.add(p.id);
  }
  return data.presets;
}

function isSkillApplicable(rec: Pick<SkillRecord, "id" | "source">, presets: ReadonlyMap<string, SkillPreset>, rt?: SkillRuntimeContext): boolean {
  if (rec.source === "builtin" && COMPUTER_ONLY.has(rec.id) && rt?.executionDomain === "android") return false;
  const preset = rec.source === "builtin" ? presets.get(rec.id) : undefined;
  if (!preset) return true;
  if (!rt) return false;
  const c = preset.condition;
  return (!c.capability || rt.capabilities.includes(c.capability)) && (!c.platform || rt.platform === c.platform)
    && (!c.projectFramework || Boolean(rt.reactWorkspace)) && (!c.mediaKind || Boolean(rt.mediaKinds?.includes(c.mediaKind)))
    && (!c.androidAvailable || Boolean(rt.androidAvailable)) && (!c.customizationEnabled || Boolean(rt.customizationEnabled))
    && (!c.memoryKnowledgeEnabled || Boolean(rt.memoryKnowledgeEnabled));
}

function parseSkill(content: string, fallbackAudiences?: SkillAudience[]) {
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!fm) invalid("Skill 需要带有 name 和 description 的 YAML 头部。");
  const doc = parseDocument(fm[1]!, { uniqueKeys: true });
  if (doc.errors.length) invalid("Skill YAML 头部无效。");
  let val: unknown;
  try { val = doc.toJS({ maxAliasCount: 20 }); } catch { invalid("Skill YAML 引用无效或过多。"); }
  if (!isRecord(val)) invalid("Skill YAML 头部必须为对象。");
  const name = text(val.name, "Skill 名称", 64);
  if (!isSlug(name, 64)) invalid("Skill 名称只能使用小写字母、数字和单个连字符。");
  if (typeof val.description !== "string" || !val.description.trim() || val.description.length > 1024) invalid("Skill 描述无效。");
  if (val.metadata !== undefined && (!isRecord(val.metadata) || vals(val.metadata).some((v) => typeof v !== "string"))) invalid("Skill metadata 需要使用字符串键值。");
  const meta = (val.metadata ?? {}) as Record<string, string>, deps = meta["kulo-dependencies"]?.split(/[\s,]+/).filter(Boolean) ?? [];
  if (deps.length > 32 || deps.some((d) => !/^[A-Za-z0-9._+-]{1,64}$/.test(d))) invalid("Skill 依赖需要使用程序名称列表。");
  if (val["disable-model-invocation"] !== undefined && typeof val["disable-model-invocation"] !== "boolean") invalid("Skill 自动调用设置无效。");
  return {
    name, description: val.description.trim(),
    audiences: audiences(fallbackAudiences ?? meta["kulo-audiences"]?.split(/[\s,]+/).filter(Boolean)),
    dependencies: [...new Set(deps)], diagnostics: [] as string[], manualOnly: val["disable-model-invocation"] === true,
  };
}

function readNoFollowFile(
  filePath: string, opts: { expectedSize?: number; maxSize?: number; expectedHash?: string; onBad: () => never; onTooLarge?: () => never },
): Buffer {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) opts.onBad();
    if (opts.maxSize !== undefined && info.size > opts.maxSize) (opts.onTooLarge ?? opts.onBad)();
    if (opts.expectedSize !== undefined && info.size !== opts.expectedSize) opts.onBad();
    const buf = Buffer.alloc(info.size);
    for (let off = 0; off < info.size;) {
      const n = fs.readSync(fd, buf, off, info.size - off, off);
      if (!n) fail(409, "skill_resource_changed", "Skill 资源在读取期间发生变化。");
      off += n;
    }
    if (fs.fstatSync(fd).size !== info.size) fail(409, "skill_resource_changed", "Skill 资源在读取期间发生变化。");
    if (opts.expectedHash !== undefined && digest(buf) !== opts.expectedHash) opts.onBad();
    return buf;
  } finally { fs.closeSync(fd); }
}

function scanSkillDirectory(srcDir: string, dest?: string): Record<string, SkillFile> {
  const files: Record<string, SkillFile> = {};
  walkSkillTree(srcDir, {
    sort: true, onError: fail,
    onTooManyEntries: () => fail(413, "skill_package_too_large", "Skill 超过目录条目上限。"),
    checkRel: (rel) => resourcePath(rel),
    onDir: (res) => { if (dest) mkDir700(path.join(dest, res)); },
    onFile: (abs, res, info) => {
      const content = readNoFollowFile(abs, { expectedSize: info.size, onBad: () => invalid("Skill 来源在导入期间发生变化。") });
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
  const bytes = readNoFollowFile(path.join(dir, "SKILL.md"), { expectedSize: header.size, expectedHash: header.hash, onBad: () => invalid("Skill 来源在导入期间发生变化。") });
  return parseSkill(decodeUtf8(bytes, () => invalid("SKILL.md 必须是 UTF-8 文本。")), scope);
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
    if ((r?.maxVersionsPerSkill !== undefined && !safeInt(r.maxVersionsPerSkill, 3))
      || [r?.maxBytesPerSkill, r?.maxTotalBytes].some((v) => v !== undefined && !safeInt(v, 1))) throw new Error("Invalid Skill history retention limits");
  }

  #state = () => this.#o.harness.snapshot(KuloSkillsDoc, BACKGROUND_CONTEXT);
  #commit = <T>(fn: (s: KuloSkillsState) => T | Promise<T>) => this.#o.harness.commit(async (tx) => fn(await tx.doc(KuloSkillsDoc)), BACKGROUND_CONTEXT);
  #serial<T>(work: () => Promise<T>): Promise<T> {
    let q = queues.get(this.#root);
    if (!q) { q = new SerialQueue(); queues.set(this.#root, q); }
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
      if (left) leases.set(key, left); else leases.delete(key);
    };
  }

  #dir(id: string, version: string): string {
    if (!/^[a-z0-9-]{1,80}$/.test(id) || !isHex64(version)) invalid("Skill 版本引用无效。");
    return path.join(this.#root, "packages", id, version);
  }
  #ensureRoot() {
    mkDir700(this.#root, true);
    const st = fs.lstatSync(this.#root);
    if (!isRegularDir(st) || (this.#rootId && (st.dev !== this.#rootId.dev || st.ino !== this.#rootId.ino))) invalid("Skill 管理目录不能为符号链接或被替换。");
    this.#rootId ??= { dev: st.dev, ino: st.ino };
  }
  #resolveLocalRoot(dir: string): string {
    if (!isRegularDir(fs.lstatSync(dir))) invalid("Skill 来源需要是普通目录。");
    const canonical = fs.realpathSync(dir);
    if (isContained(this.#root, canonical) || isContained(canonical, this.#root)) invalid("Skill 来源不能包含管理目录或位于其中。");
    return canonical;
  }
  #checkCmd(s: Readonly<KuloSkillsState> | undefined, cmd: string, fp: string): boolean {
    const prior = own(s?.commands, cmd);
    if (!prior) return false;
    if (prior.fingerprint !== fp) fail(409, "skill_command_conflict", "同一操作编号不能用于不同的 Skill 请求。");
    return true;
  }
  #findConflict(s: Readonly<KuloSkillsState> | undefined, name: string, id: string) {
    return vals(s?.skills).find((e) => !e.removed && (e.record.name === name || e.record.id === id));
  }

  #protectedVersions(s: KuloSkillsState): Set<string> {
    const set = new Set<string>(), prefix = `${this.#root}\0`;
    for (const [id, sk] of Object.entries(s.skills)) {
      set.add(vkey(id, sk.record.version));
      for (const v of [...sk.order].reverse().filter((x) => x !== sk.record.version).slice(0, 2)) set.add(vkey(id, v));
    }
    for (const k of leases.keys()) if (k.startsWith(prefix)) set.add(k.slice(prefix.length));
    for (const ref of this.#o.retention?.protectedVersions?.() ?? []) { this.#dir(ref.id, ref.version); set.add(vkey(ref.id, ref.version)); }
    return set;
  }

  #verifiedSnapshot(id: string, version: string, files: Record<string, SkillFile>): boolean {
    this.#dir(id, version);
    const target = walkSegments(this.#root, ["packages", id, version], { requireDir: true, allowMissing: true, onBad: () => invalid("Skill 快照目录无效。") });
    if (!target) return false;
    const changed = (): never => fail(409, "skill_snapshot_changed", "已有 Skill 快照发生变化，请移除损坏快照后重试。");
    for (const [res, file] of Object.entries(files)) {
      readNoFollowFile(walkSegments(target, res.split("/"), { onBad: changed })!, { expectedSize: file.size, expectedHash: file.hash, onBad: changed });
    }
    return true;
  }

  #removeOwnedSnapshot(id: string, version: string, val: SkillVersion): boolean {
    const root = fs.lstatSync(this.#root);
    if (!isRegularDir(root) || !this.#rootId || root.dev !== this.#rootId.dev || root.ino !== this.#rootId.ino) return false;
    const target = this.#dir(id, version);
    if (!fs.existsSync(target)) {
      try { fs.lstatSync(target); return false; } catch (e) { if (isErrCode(e, "ENOENT")) return true; throw e; }
    }
    try { walkSegments(this.#root, ["packages", id, version], { requireDir: true, onBad: () => invalid("bad") }); } catch { return false; }
    const expected = new Map<string, "file" | "directory">();
    for (const file of Object.keys(val.files)) {
      expected.set(file, "file");
      const parts = file.split("/");
      while (parts.length > 1) { parts.pop(); expected.set(parts.join("/"), "directory"); }
    }
    const inspect = (dir: string, rel = ""): boolean => fs.readdirSync(dir, { withFileTypes: true }).every((e) => {
      const res = rel ? `${rel}/${e.name}` : e.name, kind = expected.get(res);
      return Boolean(kind && !e.isSymbolicLink() && (kind === "directory" ? e.isDirectory() && inspect(path.join(dir, e.name), res) : e.isFile()));
    });
    try { if (!inspect(target) || !this.#verifiedSnapshot(id, version, val.files)) return false; }
    catch (e) { if (e instanceof SkillError) return false; throw e; }
    fs.rmSync(target, { recursive: true });
    return true;
  }

  #historyUsage(state: KuloSkillsState | undefined, prot: Set<string>, reserve?: { id: string; bytes: number }) {
    const totals = new Map<string, { versions: number; bytes: number; protectedCount: number }>();
    let totalBytes = reserve?.bytes ?? 0, unprotected = 0;
    for (const [id, sk] of Object.entries(state?.skills ?? {})) {
      const all = { ...sk.retired, ...sk.versions }, keys = Object.keys(all);
      const bytes = vals(all).reduce((s, v) => s + verBytes(v), 0), protCount = keys.filter((v) => prot.has(vkey(id, v))).length;
      totals.set(id, { versions: keys.length, bytes: bytes + (reserve?.id === id ? reserve.bytes : 0), protectedCount: protCount });
      totalBytes += bytes; unprotected += keys.length - protCount;
    }
    return { totals, totalBytes, unprotected };
  }

  async #collectHistory(reserve?: { id: string; bytes: number }) {
    const initial = await this.#state();
    if (!initial) return;
    const prot = this.#protectedVersions(initial), p = this.#o.retention;
    const maxV = p?.maxVersionsPerSkill ?? 20, maxB = p?.maxBytesPerSkill ?? 64 * 1024 * 1024, maxTot = p?.maxTotalBytes ?? 256 * 1024 * 1024;
    const usage = this.#historyUsage(initial, prot, reserve), cands: Array<{ id: string; version: string; value: SkillVersion }> = [];
    for (const [id, sk] of Object.entries(initial.skills)) for (const v of sk.order) if (!prot.has(vkey(id, v)) && sk.versions[v]) cands.push({ id, version: v, value: sk.versions[v]! });
    cands.sort((a, b) => a.value.record.updatedAt - b.value.record.updatedAt);
    const retiring: typeof cands = [];
    for (const c of cands) {
      const t = usage.totals.get(c.id)!;
      if (t.versions <= maxV && t.bytes <= maxB && usage.unprotected <= 200 && usage.totalBytes <= maxTot) continue;
      retiring.push(c);
      const b = verBytes(c.value); t.versions--; t.bytes -= b; usage.unprotected--; usage.totalBytes -= b;
    }
    if (retiring.length) {
      await this.#commit((s) => {
        if (s.revision !== initial.revision) fail(409, "skill_revision_conflict", "Skill 目录已更新，请重新读取。");
        const curProt = this.#protectedVersions(s);
        for (const { id, version, value } of retiring) {
          const sk = s.skills[id]!;
          if (!sk.versions[version] || curProt.has(vkey(id, version))) continue;
          sk.retired ??= {}; sk.retired[version] = clone(value); delete sk.versions[version];
          sk.order = sk.order.filter((x) => x !== version);
        }
      });
    }
    const state = await this.#state();
    if (!state) return;
    const protNow = this.#protectedVersions(state), removed: Array<{ id: string; version: string }> = [];
    for (const [id, sk] of Object.entries(state.skills)) {
      for (const [v, val] of Object.entries(sk.retired ?? {})) {
        if (removed.length >= 16) break;
        if (!sk.versions[v] && !protNow.has(vkey(id, v)) && this.#removeOwnedSnapshot(id, v, val)) removed.push({ id, version: v });
      }
    }
    if (removed.length) await this.#commit((s) => { for (const { id, version } of removed) delete s.skills[id]?.retired?.[version]; });
    if (reserve) {
      const latest = await this.#state(), post = this.#historyUsage(latest, latest ? this.#protectedVersions(latest) : new Set(), reserve);
      const ownStat = post.totals.get(reserve.id) ?? { versions: 0, bytes: reserve.bytes, protectedCount: 0 };
      if (post.totalBytes > maxTot || ownStat.bytes > maxB || post.unprotected > 200
        || ownStat.versions - ownStat.protectedCount > Math.max(0, maxV - ownStat.protectedCount)) {
        fail(409, "skill_history_full", "Skill 历史空间不足，当前版本和受保护历史已保留。");
      }
    }
  }

  async #reserveSpace(before: Readonly<KuloSkillsState> | undefined, p: PreparedSkill) {
    const sk = before?.skills[p.record.id];
    if (sk?.versions[p.record.version] || sk?.retired?.[p.record.version]) return;
    try { await this.#collectHistory({ id: p.record.id, bytes: verBytes(p) }); } catch (e) { await this.#discardPrepared(p); throw e; }
  }
  async #discardPrepared(p: PreparedSkill) {
    if (!p.created) return;
    const s = await this.#state(), sk = s?.skills[p.record.id];
    if (sk?.versions[p.record.version] || sk?.retired?.[p.record.version] || (s && this.#protectedVersions(s).has(vkey(p.record.id, p.record.version)))) return;
    this.#removeOwnedSnapshot(p.record.id, p.record.version, p);
  }

  #stageSnapshot(
    work: string, canonical: string, id: string, kind: SkillRecord["source"],
    opts: { scope?: SkillAudience[]; sourceUrl?: string; enabled?: boolean; commit?: string; skipIfConflict?: Readonly<KuloSkillsState> },
  ): StagedResult {
    const dest = path.join(work, "snapshot");
    mkDir700(dest);
    const files = scanSkillDirectory(canonical, dest), { manualOnly, ...meta } = skillMetadata(dest, files, opts.scope);
    const hit = opts.skipIfConflict ? this.#findConflict(opts.skipIfConflict, meta.name, id) : undefined;
    if (hit) return { skippedExistingId: hit.record.id };
    const version = verDigest(files), target = this.#dir(id, version);
    walkSegments(this.#root, ["packages", id], { create: true, requireDir: true, onBad: () => invalid("Skill 管理目录不能包含符号链接。") });
    const created = !this.#verifiedSnapshot(id, version, files);
    if (created) fs.renameSync(dest, target);
    const now = Date.now();
    return compact({
      record: compact({ id, ...meta, source: kind, sourceUrl: opts.sourceUrl, version, enabled: opts.enabled ?? true, createdAt: now, updatedAt: now }),
      files, manualOnly, created, commit: opts.commit,
    }) as PreparedSkill;
  }

  #builtinRoot() {
    const adjacent = fileURLToPath(new URL("./skills/", import.meta.url));
    return fs.existsSync(adjacent) ? adjacent : fileURLToPath(new URL("../skills/", import.meta.url));
  }
  #isHidden(rec: Pick<SkillRecord, "id" | "source">) { return rec.source === "builtin" && Boolean(this.#presets.get(rec.id)?.hidden); }

  async readSystemGuide(id: SystemSkillGuideId, resource = "SKILL.md"): Promise<string> {
    if (!SYSTEM_GUIDES.includes(id)) fail(404, "skill_not_found", "系统指引不存在。");
    const root = path.join(this.#builtinRoot(), id);
    if (!isRegularDir(fs.lstatSync(root))) fail(404, "skill_not_found", "系统指引目录无效。");
    const loc = walkSegments(root, resourcePath(resource).split("/"), {
      onMissing: () => fail(404, "skill_resource_not_found", "系统指引资源不存在。"),
      onBad: () => fail(409, "skill_resource_changed", "系统指引位置无效。"),
    })!;
    const bytes = readNoFollowFile(loc, { maxSize: MAX_TEXT, onBad: () => fail(413, "skill_resource_too_large", "系统指引资源过大。") });
    return decodeUtf8(bytes, () => fail(400, "skill_resource_binary", "系统指引资源不是 UTF-8 文本。"));
  }

  async initialize(): Promise<void> {
    await this.#serial(async () => {
      this.#ensureRoot();
      const builtinRoot = this.#builtinRoot(), presets = loadSkillPresets(builtinRoot);
      this.#presets.clear();
      for (const p of presets) this.#presets.set(p.id, p);
      const bundled: Array<{ id: string; directory: string; audiences: SkillAudience[]; enabled: boolean; hidden?: boolean }> = [
        ...BUILTINS.map((name) => ({ id: name, directory: name, audiences: (name === "genui-cards" ? ["chat", "settings"] : ["chat", "worker"]) as SkillAudience[], enabled: true })),
        ...presets,
      ];
      const active = new Set(bundled.map((e) => e.id));
      let changed = false;
      for (const entry of bundled) {
        const state = await this.#state();
        const prepared = await this.#prepare(parseSource(path.join(builtinRoot, entry.directory)), entry.id, "builtin", entry.audiences, own(state?.skills, entry.id));
        prepared.record.enabled = entry.enabled;
        await this.#commit((s) => {
          const prev = own(s.skills, entry.id), fixed = entry.hidden ? [...entry.audiences].sort() : undefined;
          if (prev?.record.version === prepared.record.version && !prev.removed
            && (!fixed || (prev.record.enabled === entry.enabled && JSON.stringify(prev.record.audiences) === JSON.stringify(fixed)))) return;
          this.#put(s, prepared, prev);
          if (entry.hidden) { s.skills[entry.id]!.record.enabled = entry.enabled; s.skills[entry.id]!.record.audiences = fixed!; }
          changed = true; s.revision++;
        });
      }
      await this.#commit((s) => {
        let retired = false;
        for (const [id, e] of Object.entries(s.skills)) {
          if (e.record.source === "builtin" && !e.removed && !active.has(id)) { e.removed = true; e.record.enabled = false; e.record.updatedAt = Date.now(); retired = true; }
        }
        if (retired) { changed = true; s.revision++; }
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
    if (!AUDIENCES.includes(audience)) invalid("Skill 使用范围无效。");
    const s = await this.#state(), entries = id ? [own(s?.skills, id)] : vals(s?.skills);
    const conds = entries.flatMap((e) => {
      if (!e || e.removed || !e.record.enabled || e.record.source !== "builtin" || !e.record.audiences.includes(audience)
        || (!id && e.versions[e.record.version]?.manualOnly)) return [];
      const p = this.#presets.get(e.record.id);
      return p ? [p.condition] : [];
    });
    const androidDomain = audience === "worker" && entries.some((e) => e && !e.removed && e.record.enabled && e.record.source === "builtin" && COMPUTER_ONLY.has(e.record.id));
    return {
      targetDevice: conds.some((c) => Boolean(c.capability || c.platform)), reactWorkspace: conds.some((c) => c.projectFramework === "react"),
      media: conds.some((c) => Boolean(c.mediaKind)), android: androidDomain || conds.some((c) => Boolean(c.androidAvailable)),
      customization: conds.some((c) => Boolean(c.customizationEnabled)), memoryKnowledge: conds.some((c) => Boolean(c.memoryKnowledgeEnabled)),
    };
  }

  async catalog(audience: SkillAudience, runtime?: SkillRuntimeContext): Promise<SkillRecord[]> {
    if (!AUDIENCES.includes(audience)) invalid("Skill 使用范围无效。");
    return vals((await this.#state())?.skills)
      .filter((e) => !e.removed && e.record.enabled && e.record.audiences.includes(audience)
        && !e.versions[e.record.version]?.manualOnly && isSkillApplicable(e.record, this.#presets, runtime))
      .map((e) => clone(e.record)).sort(sortSkills);
  }

  async #version(id: string, audience: SkillAudience, version?: string, runtime?: SkillRuntimeContext) {
    if (!AUDIENCES.includes(audience)) invalid("Skill 使用范围无效。");
    const stored = own((await this.#state())?.skills, id);
    if (!stored || stored.removed) fail(404, "skill_not_found", "Skill 不存在。");
    if (!stored.record.enabled || !stored.record.audiences.includes(audience)) fail(403, "skill_scope_denied", "当前 Agent 不能读取这个 Skill。");
    if (!isSkillApplicable(stored.record, this.#presets, runtime)) fail(403, "skill_context_denied", "该预置 Skill 不适用于当前执行设备或项目。");
    const value = own(stored.versions, version ?? stored.record.version) ?? fail(404, "skill_version_not_found", "Skill 版本不存在。");
    return { record: clone(stored.record), value: clone(value) };
  }

  async resources(id: string, audience: SkillAudience, version?: string, runtime?: SkillRuntimeContext): Promise<Array<{ path: string } & SkillFile>> {
    return Object.entries((await this.#version(id, audience, version, runtime)).value.files).map(([p, info]) => ({ path: p, ...info }));
  }
  async describe(id: string, audience: SkillAudience, version?: string, runtime?: SkillRuntimeContext): Promise<SkillRecord> {
    const { record, value } = await this.#version(id, audience, version, runtime);
    return { ...value.record, enabled: record.enabled, audiences: record.audiences };
  }

  async readBytes(id: string, resource = "SKILL.md", audience: SkillAudience = "chat", version?: string, runtime?: SkillRuntimeContext): Promise<Uint8Array> {
    const release = version ? this.retainVersion(id, version) : undefined;
    try {
      const name = resourcePath(resource), { value } = await this.#version(id, audience, version, runtime);
      const file = own(value.files, name) ?? fail(404, "skill_resource_not_found", "Skill 资源不存在。");
      this.#dir(id, value.record.version);
      const loc = walkSegments(this.#root, ["", "packages", id, value.record.version, ...name.split("/")], {
        onBad: () => fail(409, "skill_resource_changed", "Skill 资源位置已变化，请重新导入。"),
      })!;
      return readNoFollowFile(loc, { expectedSize: file.size, maxSize: MAX_FILE, expectedHash: file.hash, onBad: () => fail(409, "skill_resource_changed", "Skill 资源已变化，请重新导入。") });
    } finally { release?.(); }
  }

  async read(id: string, resource = "SKILL.md", audience: SkillAudience = "chat", version?: string, runtime?: SkillRuntimeContext): Promise<string> {
    const bytes = await this.readBytes(id, resource, audience, version, runtime);
    if (bytes.byteLength > MAX_TEXT) fail(413, "skill_resource_too_large", "该资源过大，请通过受控文件资源使用。");
    return decodeUtf8(bytes, () => fail(400, "skill_resource_binary", "该资源不是 UTF-8 文本。"));
  }

  #put(s: KuloSkillsState, p: PreparedSkill, prev?: StoredSkill) {
    const keep = prev && !prev.removed;
    const record = { ...p.record, createdAt: prev?.record.createdAt ?? p.record.createdAt, enabled: keep ? prev.record.enabled : p.record.enabled, audiences: keep ? prev.record.audiences : p.record.audiences };
    s.skills[record.id] = {
      record,
      versions: { ...(prev?.versions ?? {}), [record.version]: compact({ record: p.record, files: p.files, manualOnly: p.manualOnly, commit: p.commit }) },
      order: [...(prev?.order ?? []).filter((v) => v !== record.version), record.version],
      retired: Object.fromEntries(Object.entries(prev?.retired ?? {}).filter(([v]) => v !== record.version)),
    };
  }

  async manage(input: ManageSkillInput): Promise<SkillSnapshot> {
    return this.#serial(async () => {
      const cmd = readSafeId(input.commandId, 256, () => invalid("操作编号无效。"));
      if (!ACTIONS.has(input.action)) invalid("Skill 操作无效。");
      if (input.expectedRevision !== undefined && !safeInt(input.expectedRevision)) invalid("Skill revision 无效。");
      const scope = input.audiences === undefined ? undefined : audiences(input.audiences);
      const source = input.source === undefined ? undefined : parseSource(input.source);
      const fp = digest(JSON.stringify({ action: input.action, id: input.id, source: source?.locator, audiences: scope, expectedRevision: input.expectedRevision }));
      const before = await this.#state();
      if (this.#checkCmd(before, cmd, fp)) return this.snapshot();
      if (input.expectedRevision !== undefined && input.expectedRevision !== (before?.revision ?? 0)) fail(409, "skill_revision_conflict", "Skill 目录已更新，请重新读取。");
      const prev = input.id ? own(before?.skills, input.id) : undefined;
      if (input.action !== "import" && (!prev || prev.removed)) fail(404, "skill_not_found", "Skill 不存在。");
      if (prev && this.#isHidden(prev.record)) fail(400, "builtin_skill_managed", "该能力内置指引随对应能力开关自动管理。");
      if (prev?.record.source === "builtin" && ["update", "remove", "rollback"].includes(input.action)) fail(400, "builtin_skill_managed", "内置 Skill 随应用维护。");
      let prepared: PreparedSkill | undefined;
      if (input.action === "import") {
        if (!source) invalid("请提供 Skill 来源。");
        prepared = await this.#prepare(source, `import-${digest(source.locator).slice(0, 32)}`, source.kind, scope);
      } else if (input.action === "update") {
        if (!prev?.record.sourceUrl) invalid("该 Skill 没有可更新来源。");
        prepared = await this.#prepare(parseSource(prev.record.sourceUrl), prev.record.id, prev.record.source, scope ?? prev.record.audiences);
      }
      if (prepared) await this.#reserveSpace(before, prepared);
      try {
        await this.#commit((s) => {
          if (this.#checkCmd(s, cmd, fp)) return;
          if (s.revision !== (before?.revision ?? 0)) fail(409, "skill_revision_conflict", "Skill 目录已更新，请重新读取。");
          if (prepared) {
            this.#put(s, prepared, own(s.skills, prepared.record.id));
            if (scope) s.skills[prepared.record.id]!.record.audiences = scope;
          } else {
            const st = s.skills[input.id!]!;
            if (input.action === "enable" || input.action === "disable") { st.record.enabled = input.action === "enable"; if (scope) st.record.audiences = scope; }
            else if (input.action === "remove") { st.removed = true; st.record.enabled = false; }
            else if (input.action === "rollback") {
              const ver = [...st.order].reverse().find((x) => x !== st.record.version) ?? fail(409, "skill_no_previous_version", "没有可回退的 Skill 版本。");
              st.record = { ...clone(st.versions[ver]!.record), enabled: st.record.enabled, audiences: st.record.audiences, createdAt: st.record.createdAt };
            }
            st.record.updatedAt = Date.now();
          }
          s.commands[cmd] = { fingerprint: fp }; s.revision++;
        });
      } catch (e) { if (prepared) await this.#discardPrepared(prepared); throw e; }
      await this.#collectHistory(); await this.#o.onChanged?.();
      return this.snapshot();
    });
  }

  async importLocalSnapshot(input: {
    stagingDirectory: string; sourceLocator: string; commandId: string; enabled?: boolean; audiences?: SkillAudience[];
  }): Promise<{ status: "imported" | "skipped"; record?: SkillRecord; existingId?: string; snapshot: SkillSnapshot }> {
    return this.#serial(async () => {
      const cmd = readSafeId(input.commandId, 256, () => invalid("操作编号无效。")), sourceLocator = text(input.sourceLocator, "Skill 来源", 4096);
      const scope = audiences(input.audiences ?? ["worker"]), enabled = input.enabled === true;
      this.#ensureRoot();
      const canonical = this.#resolveLocalRoot(input.stagingDirectory), id = `import-${digest(sourceLocator).slice(0, 32)}`;
      const fp = digest(JSON.stringify({ action: "import-snapshot", id, sourceLocator, audiences: scope, enabled })), before = await this.#state();
      if (this.#checkCmd(before, cmd, fp)) {
        const snap = await this.snapshot(), rec = snap.skills.find((e) => e.id === id);
        return { status: rec ? "imported" : "skipped", ...(rec ? { record: rec } : {}), snapshot: snap };
      }
      const staged = await this.#withStaging((work) => this.#stageSnapshot(work, canonical, id, "local", { scope, sourceUrl: sourceLocator, enabled, skipIfConflict: before }));
      if ("skippedExistingId" in staged) return { status: "skipped", existingId: staged.skippedExistingId, snapshot: await this.snapshot() };
      await this.#reserveSpace(before, staged);
      let skippedId: string | undefined;
      try {
        await this.#commit((s) => {
          if (this.#checkCmd(s, cmd, fp)) return;
          const hit = this.#findConflict(s, staged.record.name, staged.record.id);
          if (hit) { skippedId = hit.record.id; return; }
          this.#put(s, staged, own(s.skills, staged.record.id));
          s.skills[staged.record.id]!.record.enabled = enabled; s.skills[staged.record.id]!.record.audiences = scope;
          s.commands[cmd] = { fingerprint: fp }; s.revision++;
        });
      } catch (e) { await this.#discardPrepared(staged); throw e; }
      if (skippedId) { await this.#discardPrepared(staged); return { status: "skipped", existingId: skippedId, snapshot: await this.snapshot() }; }
      await this.#collectHistory(); await this.#o.onChanged?.();
      const snapshot = await this.snapshot();
      return { status: "imported", record: snapshot.skills.find((e) => e.id === staged.record.id), snapshot };
    });
  }

  async #withStaging<T>(fn: (work: string) => T | Promise<T>): Promise<T> {
    const work = fs.mkdtempSync(path.join(this.#root, ".staging-"));
    try { return await fn(work); } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }

  async #prepare(source: SkillSourceSpec, id: string, kind: SkillRecord["source"], scope?: SkillAudience[], prev?: StoredSkill): Promise<PreparedSkill> {
    this.#ensureRoot();
    return this.#withStaging(async (work) => {
      let resolved: { directory: string; commit?: string; dispose(): Promise<void> } | undefined;
      try {
        if (source.kind === "local" && !source.locator.startsWith("project://")) {
          const canonical = this.#resolveLocalRoot(source.input);
          if (kind === "builtin" && prev?.record.source === "builtin" && !prev.removed) {
            const files = scanSkillDirectory(canonical), { manualOnly, ...meta } = skillMetadata(canonical, files, scope), version = verDigest(files);
            if (prev.record.version === version && this.#verifiedSnapshot(id, version, files)) {
              const now = Date.now();
              return { record: { id, ...meta, source: kind, version, enabled: true, createdAt: now, updatedAt: now }, files, manualOnly };
            }
          }
        }
        mkDir700(path.join(work, "source"));
        resolved = await installSkillSource(source, {
          stagingDir: path.join(work, "source"), resolveLocalSource: this.#o.resolveLocalSource,
          validateDirectory: (dir) => { skillMetadata(dir, scanSkillDirectory(dir)); },
        });
        return this.#stageSnapshot(work, fs.realpathSync(resolved.directory), id, kind, {
          scope, sourceUrl: kind !== "builtin" ? source.locator : undefined, commit: resolved.commit,
        }) as PreparedSkill;
      } catch (e) {
        if (e instanceof SkillError) throw e;
        if (e instanceof SkillSourceError) fail(e.status, e.code, e.message);
        if (isErrCode(e, "ENOENT")) fail(404, "skill_source_not_found", "Skill 来源或资源不存在。");
        throw e;
      } finally { if (resolved) await resolved.dispose(); }
    });
  }
}
