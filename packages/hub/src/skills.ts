import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { BACKGROUND_CONTEXT, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import { getOrThrow, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import type { MediaKind, ProjectRecord, SkillAudience, SkillRecord, SkillSnapshot } from "@kulo/protocol";
import type { EnvManager } from "@kulo/env";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import {
  assertRelPath, cloneDoc as clone, createTempDir, decodeUtf8, ensurePrivateDir, ignoreEnoent, isCommitHex, isContained, isErrCode, isHex64,
  isRegularDir, isRegularFile, isSlug, kset, makePathPolicy, mkdirPrivate, own, PROTO_KEYS, readNoFollowFileSync, readSafeId, readSafeText, rmSafe, safeInt, sha256 as digest, vals, writePrivateFile,
} from "./capability-helpers.js";
import type { KuloProjects } from "./projects.js";
import { installSkillSource, parseSkillSource, SKILL_SENSITIVE, SkillSourceError, walkSkillTree, type SkillSourceSpec } from "./skill-sources.js";

export { SkillSourceError };

const AUDIENCES: SkillAudience[] = ["settings", "chat", "worker"];
const BUILTINS = ["genui-cards", "interactive-html"] as const, SYSTEM_GUIDES = ["capability-setup"] as const;
const COMPUTER_ONLY = kset("interactive-html diagram-design"), ACTIONS = kset("import enable disable update remove rollback");
const COND_KEYS = kset("capability platform projectFramework mediaKind androidAvailable customizationEnabled memoryKnowledgeEnabled");
const COND_ENUMS: Record<string, ReadonlySet<string>> = { capability: kset("agent-browser agent-desktop"), platform: kset("darwin linux win32"), projectFramework: kset("react"), mediaKind: kset("image video") };
const COND_BOOLS = ["androidAvailable", "customizationEnabled", "memoryKnowledgeEnabled"] as const;
export type SystemSkillGuideId = (typeof SYSTEM_GUIDES)[number];
const MAX_FILE = 4 * 1024 * 1024, MAX_TEXT = 256 * 1024;
const queues = new Map<string, SerialQueue>(), leases = new Map<string, number>();

export class SkillError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "SkillError"; }
}
interface SkillPresetCondition { capability?: "agent-browser" | "agent-desktop"; platform?: "darwin" | "linux" | "win32"; projectFramework?: "react"; mediaKind?: MediaKind; androidAvailable?: boolean; customizationEnabled?: boolean; memoryKnowledgeEnabled?: boolean }
interface SkillPreset { id: string; directory: string; audiences: SkillAudience[]; enabled: boolean; hidden?: boolean; condition: SkillPresetCondition; upstream?: { repository: string; ref: string; version?: string; sourcePath: string; license: string } }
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
export interface ManageSkillInput { action: "import" | "enable" | "disable" | "update" | "remove" | "rollback"; id?: string; source?: string; audiences?: SkillAudience[]; expectedRevision?: number; commandId: string }
interface PreparedSkill { record: SkillRecord; files: Record<string, SkillFile>; manualOnly: boolean; commit?: string; created?: boolean }
type StagedResult = PreparedSkill | { skippedExistingId: string };

function fail(status: number, code: string, msg: string): never { throw new SkillError(status, code, msg); }
function invalid(msg: string): never { fail(400, "invalid_skill", msg); }
function notFound(msg = "Skill 不存在。"): never { fail(404, "skill_not_found", msg); }
function revConflict(): never { fail(409, "skill_revision_conflict", "Skill 目录已更新，请重新读取。"); }
function resChanged(msg: string): never { fail(409, "skill_resource_changed", msg); }
const chkAud = (a: SkillAudience) => { if (!AUDIENCES.includes(a)) invalid("Skill 使用范围无效。"); };
const decodeSkillText = (bytes: Uint8Array, largeMsg: string, binMsg: string) => {
  if (bytes.byteLength > MAX_TEXT) fail(413, "skill_resource_too_large", largeMsg);
  return decodeUtf8(bytes, () => fail(400, "skill_resource_binary", binMsg));
};
const parseYamlObj = (src: string, onSyntax?: () => never, onAlias?: () => never): Record<string, unknown> | undefined => {
  const doc = parseDocument(src, { uniqueKeys: true });
  if (doc.errors.length) { onSyntax?.(); return undefined; }
  try { const v = doc.toJS({ maxAliasCount: 20 }); return isRecord(v) ? v : undefined; }
  catch { onAlias?.(); return undefined; }
};
const text = (v: unknown, label: string, max: number) => readSafeText(v, max, () => invalid(`${label}无效。`));
const verBytes = (v: SkillVersion) => vals(v.files).reduce((s, f) => s + f.size, 0);
const verDigest = (files: Record<string, SkillFile>) => digest(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))));
const sortSkills = (a: SkillRecord, b: SkillRecord) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
const mkDir700 = (d: string, rec = false) => fs.mkdirSync(d, rec ? { recursive: true, mode: 0o700 } : { mode: 0o700 });
const vkey = (id: string, v: string) => `${id}:${v}`;
const readNoFollow = (filePath: string, opts: Parameters<typeof readNoFollowFileSync>[1]) => readNoFollowFileSync(filePath, { onChanged: () => resChanged("Skill 资源在读取期间发生变化。"), ...opts });
const resourcePath = (v: string) => assertRelPath(v, () => invalid("Skill 资源路径无效。"), { sensitive: SKILL_SENSITIVE, onPartFail: () => invalid("Skill 资源必须位于受管目录内，不能包含隐藏或凭证文件。") });
function audiences(v: unknown, fb: SkillAudience[] = ["chat", "worker"]): SkillAudience[] {
  if (v === undefined) return [...fb];
  if (!Array.isArray(v) || !v.length || v.some((x) => !AUDIENCES.includes(x))) invalid("Skill 使用范围无效。");
  return [...new Set(v as SkillAudience[])].sort();
}
function walkSegments(root: string, parts: readonly string[], opts: { create?: boolean; requireDir?: boolean; allowMissing?: boolean; onMissing?: () => never; onBad: () => never }): string | undefined {
  let loc = root;
  for (const part of parts) {
    if (part) loc = path.join(loc, part);
    if (!fs.existsSync(loc)) { if (opts.create) mkDir700(loc); else if (opts.allowMissing) return undefined; else (opts.onMissing ?? opts.onBad)(); }
    const st = fs.lstatSync(loc);
    if (st.isSymbolicLink() || (opts.requireDir && !st.isDirectory())) opts.onBad();
  }
  return loc;
}
function parseSource(input: string): SkillSourceSpec { try { return parseSkillSource(input); } catch (e) { if (e instanceof SkillSourceError) fail(e.status, e.code, e.message); throw e; } }
function loadSkillPresets(dir: string): SkillPreset[] {
  const file = path.join(dir, "presets.json"), info = fs.lstatSync(file);
  if (!isRegularFile(info) || info.size > 64 * 1024) throw new Error("Invalid bundled Skill preset manifest");
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as { schemaVersion?: number; presets?: SkillPreset[] };
  if (data.schemaVersion !== 1 || !Array.isArray(data.presets) || data.presets.length > 32) throw new Error("Invalid bundled Skill preset manifest");
  const ids = new Set<string>();
  for (const p of data.presets) {
    const c = p?.condition as Record<string, unknown> | undefined;
    if (!p || !isSlug(p.id) || p.directory !== p.id || ids.has(p.id) || !Array.isArray(p.audiences) || !p.audiences.length || p.audiences.some((a) => !AUDIENCES.includes(a))
      || typeof p.enabled !== "boolean" || (p.hidden !== undefined && typeof p.hidden !== "boolean") || !isRecord(c) || Object.keys(c).some((k) => !COND_KEYS.has(k))
      || Object.entries(COND_ENUMS).some(([k, set]) => c[k] !== undefined && !set.has(String(c[k]))) || COND_BOOLS.some((k) => c[k] !== undefined && typeof c[k] !== "boolean")) throw new Error("Invalid bundled Skill preset");
    if (p.upstream !== undefined && (!isRecord(p.upstream) || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(String(p.upstream.repository ?? "")) || !isCommitHex(p.upstream.ref) || typeof p.upstream.sourcePath !== "string" || typeof p.upstream.license !== "string")) throw new Error("Invalid bundled Skill preset upstream");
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
  return (!c.capability || rt.capabilities.includes(c.capability)) && (!c.platform || rt.platform === c.platform) && (!c.projectFramework || Boolean(rt.reactWorkspace))
    && (!c.mediaKind || Boolean(rt.mediaKinds?.includes(c.mediaKind))) && COND_BOOLS.every((k) => !c[k] || Boolean(rt[k]));
}
function parseSkill(content: string, fallbackAudiences?: SkillAudience[]) {
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!fm) invalid("Skill 需要带有 name 和 description 的 YAML 头部。");
  const val = parseYamlObj(fm[1]!, () => invalid("Skill YAML 头部无效。"), () => invalid("Skill YAML 引用无效或过多。")) ?? invalid("Skill YAML 头部必须为对象。");
  const name = text(val.name, "Skill 名称", 64);
  if (!isSlug(name, 64)) invalid("Skill 名称只能使用小写字母、数字和单个连字符。");
  if (typeof val.description !== "string" || !val.description.trim() || val.description.length > 1024) invalid("Skill 描述无效。");
  if (val.metadata !== undefined && (!isRecord(val.metadata) || vals(val.metadata).some((v) => typeof v !== "string"))) invalid("Skill metadata 需要使用字符串键值。");
  const meta = (val.metadata ?? {}) as Record<string, string>, deps = meta["kulo-dependencies"]?.split(/[\s,]+/).filter(Boolean) ?? [];
  if (deps.length > 32 || deps.some((d) => !/^[A-Za-z0-9._+-]{1,64}$/.test(d))) invalid("Skill 依赖需要使用程序名称列表。");
  if (val["disable-model-invocation"] !== undefined && typeof val["disable-model-invocation"] !== "boolean") invalid("Skill 自动调用设置无效。");
  return { name, description: val.description.trim(), audiences: audiences(fallbackAudiences ?? meta["kulo-audiences"]?.split(/[\s,]+/).filter(Boolean)), dependencies: [...new Set(deps)], diagnostics: [] as string[], manualOnly: val["disable-model-invocation"] === true };
}
function scanSkillDirectory(srcDir: string, dest?: string): Record<string, SkillFile> {
  const files: Record<string, SkillFile> = {};
  walkSkillTree(srcDir, {
    sort: true, onError: fail, onTooManyEntries: () => fail(413, "skill_package_too_large", "Skill 超过目录条目上限。"), checkRel: resourcePath,
    onDir: (res) => { if (dest) mkDir700(path.join(dest, res)); },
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
  return parseSkill(decodeUtf8(readNoFollow(path.join(dir, "SKILL.md"), { expectedSize: header.size, expectedHash: header.hash, onBad: () => invalid("Skill 来源在导入期间发生变化。") }), () => invalid("SKILL.md 必须是 UTF-8 文本。")), scope);
}

export class KuloSkills {
  readonly #o: KuloSkillsOptions;
  readonly #root: string;
  readonly #presets = new Map<string, SkillPreset>();
  #rootId: { dev: number; ino: number } | undefined;

  constructor(options: KuloSkillsOptions) {
    this.#o = options; this.#root = path.resolve(options.stateDir, "skills");
    const r = options.retention;
    if ((r?.maxVersionsPerSkill !== undefined && !safeInt(r.maxVersionsPerSkill, 3)) || [r?.maxBytesPerSkill, r?.maxTotalBytes].some((v) => v !== undefined && !safeInt(v, 1))) throw new Error("Invalid Skill history retention limits");
  }

  #state = () => this.#o.harness.snapshot(KuloSkillsDoc, BACKGROUND_CONTEXT);
  #commit = <T>(fn: (s: KuloSkillsState) => T | Promise<T>) => this.#o.harness.commit(async (tx) => fn(await tx.doc(KuloSkillsDoc)), BACKGROUND_CONTEXT);
  #serial<T>(work: () => Promise<T>): Promise<T> { let q = queues.get(this.#root); if (!q) { q = new SerialQueue(); queues.set(this.#root, q); } return q.run(work); }
  retainVersion(id: string, version: string): () => void {
    this.#dir(id, version);
    const key = `${this.#root}\0${vkey(id, version)}`;
    leases.set(key, (leases.get(key) ?? 0) + 1);
    let released = false;
    return () => { if (!released) { released = true; const left = (leases.get(key) ?? 1) - 1; if (left) leases.set(key, left); else leases.delete(key); } };
  }
  #dir(id: string, version: string): string { if (!/^[a-z0-9-]{1,80}$/.test(id) || !isHex64(version)) invalid("Skill 版本引用无效。"); return path.join(this.#root, "packages", id, version); }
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
  #findConflict = (s: Readonly<KuloSkillsState> | undefined, name: string, id: string) => vals(s?.skills).find((e) => !e.removed && (e.record.name === name || e.record.id === id));
  #builtinRoot() { const adj = fileURLToPath(new URL("./skills/", import.meta.url)); return fs.existsSync(adj) ? adj : fileURLToPath(new URL("../skills/", import.meta.url)); }
  #isHidden = (rec: Pick<SkillRecord, "id" | "source">) => rec.source === "builtin" && Boolean(this.#presets.get(rec.id)?.hidden);
  async #withStaging<T>(fn: (work: string) => T | Promise<T>): Promise<T> { const w = fs.mkdtempSync(path.join(this.#root, ".staging-")); try { return await fn(w); } finally { fs.rmSync(w, { recursive: true, force: true }); } }

  #protectedVersions(s: KuloSkillsState): Set<string> {
    const set = new Set<string>(), prefix = `${this.#root}\0`;
    for (const [id, sk] of Object.entries(s.skills)) { set.add(vkey(id, sk.record.version)); for (const v of [...sk.order].reverse().filter((x) => x !== sk.record.version).slice(0, 2)) set.add(vkey(id, v)); }
    for (const k of leases.keys()) if (k.startsWith(prefix)) set.add(k.slice(prefix.length));
    for (const ref of this.#o.retention?.protectedVersions?.() ?? []) { this.#dir(ref.id, ref.version); set.add(vkey(ref.id, ref.version)); }
    return set;
  }
  #verifiedSnapshot(id: string, version: string, files: Record<string, SkillFile>): boolean {
    this.#dir(id, version);
    const target = walkSegments(this.#root, ["packages", id, version], { requireDir: true, allowMissing: true, onBad: () => invalid("Skill 快照目录无效。") });
    if (!target) return false;
    const chg = (): never => fail(409, "skill_snapshot_changed", "已有 Skill 快照发生变化，请移除损坏快照后重试。");
    for (const [res, file] of Object.entries(files)) readNoFollow(walkSegments(target, res.split("/"), { onBad: chg })!, { expectedSize: file.size, expectedHash: file.hash, onBad: chg });
    return true;
  }
  #cmdId = (v: unknown) => readSafeId(v, 256, () => invalid("操作编号无效。"));
  async #afterMutation() { await this.#collectHistory(); await this.#o.onChanged?.(); return this.snapshot(); }
  #removeOwnedSnapshot(id: string, version: string, val: SkillVersion): boolean {
    const root = fs.lstatSync(this.#root), target = this.#dir(id, version);
    if (!isRegularDir(root) || !this.#rootId || root.dev !== this.#rootId.dev || root.ino !== this.#rootId.ino) return false;
    if (!fs.existsSync(target)) { try { fs.lstatSync(target); return false; } catch (e) { if (isErrCode(e, "ENOENT")) return true; throw e; } }
    try { walkSegments(this.#root, ["packages", id, version], { requireDir: true, onBad: () => invalid("bad") }); } catch { return false; }
    const expected = new Map<string, "file" | "directory">();
    for (const file of Object.keys(val.files)) { expected.set(file, "file"); for (const parts = file.split("/"); parts.length > 1;) { parts.pop(); expected.set(parts.join("/"), "directory"); } }
    const inspect = (dir: string, rel = ""): boolean => fs.readdirSync(dir, { withFileTypes: true }).every((e) => {
      const res = rel ? `${rel}/${e.name}` : e.name, kind = expected.get(res);
      return Boolean(kind && !e.isSymbolicLink() && (kind === "directory" ? e.isDirectory() && inspect(path.join(dir, e.name), res) : e.isFile()));
    });
    try { if (!inspect(target) || !this.#verifiedSnapshot(id, version, val.files)) return false; } catch (e) { if (e instanceof SkillError) return false; throw e; }
    fs.rmSync(target, { recursive: true }); return true;
  }

  #historyUsage(state: KuloSkillsState | undefined, prot: Set<string>, reserve?: { id: string; bytes: number }) {
    const totals = new Map<string, { versions: number; bytes: number; protectedCount: number }>();
    let totalBytes = reserve?.bytes ?? 0, unprotected = 0;
    for (const [id, sk] of Object.entries(state?.skills ?? {})) {
      const all = { ...sk.retired, ...sk.versions }, keys = Object.keys(all);
      const bytes = vals(all).reduce((s, v) => s + verBytes(v), 0), protectedCount = keys.filter((v) => prot.has(vkey(id, v))).length;
      totals.set(id, { versions: keys.length, bytes: bytes + (reserve?.id === id ? reserve.bytes : 0), protectedCount });
      totalBytes += bytes; unprotected += keys.length - protectedCount;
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
    const retiring = cands.sort((a, b) => a.value.record.updatedAt - b.value.record.updatedAt).filter((c) => {
      const t = usage.totals.get(c.id)!;
      if (t.versions <= maxV && t.bytes <= maxB && usage.unprotected <= 200 && usage.totalBytes <= maxTot) return false;
      const b = verBytes(c.value); t.versions--; t.bytes -= b; usage.unprotected--; usage.totalBytes -= b; return true;
    });
    if (retiring.length) {
      await this.#commit((s) => {
        if (s.revision !== initial.revision) revConflict();
        const curProt = this.#protectedVersions(s);
        for (const { id, version, value } of retiring) {
          const sk = s.skills[id]!;
          if (!sk.versions[version] || curProt.has(vkey(id, version))) continue;
          sk.retired ??= {}; sk.retired[version] = clone(value); delete sk.versions[version]; sk.order = sk.order.filter((x) => x !== version);
        }
      });
    }
    const state = await this.#state();
    if (!state) return;
    const protNow = this.#protectedVersions(state), removed: Array<{ id: string; version: string }> = [];
    for (const [id, sk] of Object.entries(state.skills)) for (const [v, val] of Object.entries(sk.retired ?? {})) {
      if (removed.length >= 16) break;
      if (!sk.versions[v] && !protNow.has(vkey(id, v)) && this.#removeOwnedSnapshot(id, v, val)) removed.push({ id, version: v });
    }
    if (removed.length) await this.#commit((s) => { for (const { id, version } of removed) delete s.skills[id]?.retired?.[version]; });
    if (reserve) {
      const latest = await this.#state(), post = this.#historyUsage(latest, latest ? this.#protectedVersions(latest) : new Set(), reserve), ownStat = post.totals.get(reserve.id) ?? { versions: 0, bytes: reserve.bytes, protectedCount: 0 };
      if (post.totalBytes > maxTot || ownStat.bytes > maxB || post.unprotected > 200 || ownStat.versions - ownStat.protectedCount > Math.max(0, maxV - ownStat.protectedCount)) fail(409, "skill_history_full", "Skill 历史空间不足，当前版本和受保护历史已保留。");
    }
  }
  async #discardPrepared(p: PreparedSkill) {
    if (!p.created) return;
    const s = await this.#state(), sk = s?.skills[p.record.id];
    if (sk?.versions[p.record.version] || sk?.retired?.[p.record.version] || (s && this.#protectedVersions(s).has(vkey(p.record.id, p.record.version)))) return;
    this.#removeOwnedSnapshot(p.record.id, p.record.version, p);
  }
  #stageSnapshot(work: string, canonical: string, id: string, kind: SkillRecord["source"], opts: { scope?: SkillAudience[]; sourceUrl?: string; enabled?: boolean; commit?: string; skipIfConflict?: Readonly<KuloSkillsState> }): StagedResult {
    const dest = path.join(work, "snapshot"); mkDir700(dest);
    const files = scanSkillDirectory(canonical, dest), { manualOnly, ...meta } = skillMetadata(dest, files, opts.scope);
    const hit = opts.skipIfConflict ? this.#findConflict(opts.skipIfConflict, meta.name, id) : undefined;
    if (hit) return { skippedExistingId: hit.record.id };
    const version = verDigest(files), target = this.#dir(id, version);
    walkSegments(this.#root, ["packages", id], { create: true, requireDir: true, onBad: () => invalid("Skill 管理目录不能包含符号链接。") });
    const created = !this.#verifiedSnapshot(id, version, files);
    if (created) fs.renameSync(dest, target);
    const now = Date.now();
    return compact({ record: compact({ id, ...meta, source: kind, sourceUrl: opts.sourceUrl, version, enabled: opts.enabled ?? true, createdAt: now, updatedAt: now }), files, manualOnly, created, commit: opts.commit }) as PreparedSkill;
  }

  async readSystemGuide(id: SystemSkillGuideId, resource = "SKILL.md"): Promise<string> {
    if (!SYSTEM_GUIDES.includes(id)) notFound("系统指引不存在。");
    const root = path.join(this.#builtinRoot(), id);
    if (!isRegularDir(fs.lstatSync(root))) notFound("系统指引目录无效。");
    const loc = walkSegments(root, resourcePath(resource).split("/"), { onMissing: () => fail(404, "skill_resource_not_found", "系统指引资源不存在。"), onBad: () => resChanged("系统指引位置无效。") })!;
    return decodeSkillText(readNoFollow(loc, { maxSize: MAX_TEXT, onBad: () => fail(413, "skill_resource_too_large", "系统指引资源过大。") }), "系统指引资源过大。", "系统指引资源不是 UTF-8 文本。");
  }

  async initialize(): Promise<void> {
    await this.#serial(async () => {
      this.#ensureRoot();
      const builtinRoot = this.#builtinRoot(), presets = loadSkillPresets(builtinRoot);
      this.#presets.clear(); for (const p of presets) this.#presets.set(p.id, p);
      const bundled: Array<{ id: string; directory: string; audiences: SkillAudience[]; enabled: boolean; hidden?: boolean }> = [
        ...BUILTINS.map((name) => ({ id: name, directory: name, audiences: (name === "genui-cards" ? ["chat", "settings"] : ["chat", "worker"]) as SkillAudience[], enabled: true })), ...presets,
      ];
      const active = new Set(bundled.map((e) => e.id));
      let changed = false;
      for (const entry of bundled) {
        const prepared = await this.#prepare(parseSource(path.join(builtinRoot, entry.directory)), entry.id, "builtin", entry.audiences, own((await this.#state())?.skills, entry.id));
        prepared.record.enabled = entry.enabled;
        await this.#commit((s) => {
          const prev = own(s.skills, entry.id), fixed = entry.hidden ? [...entry.audiences].sort() : undefined;
          if (prev?.record.version === prepared.record.version && !prev.removed && (!fixed || (prev.record.enabled === entry.enabled && JSON.stringify(prev.record.audiences) === JSON.stringify(fixed)))) return;
          this.#put(s, prepared, prev);
          if (entry.hidden) { s.skills[entry.id]!.record.enabled = entry.enabled; s.skills[entry.id]!.record.audiences = fixed!; }
          changed = true; s.revision++;
        });
      }
      await this.#commit((s) => {
        let retired = false;
        for (const [id, e] of Object.entries(s.skills)) if (e.record.source === "builtin" && !e.removed && !active.has(id)) { e.removed = true; e.record.enabled = false; e.record.updatedAt = Date.now(); retired = true; }
        if (retired) { changed = true; s.revision++; }
      });
      if (changed) await this.#collectHistory();
    });
  }

  async snapshot(): Promise<SkillSnapshot> {
    const s = await this.#state();
    return { revision: s?.revision ?? 0, skills: vals(s?.skills).filter((e) => !e.removed && !this.#isHidden(e.record)).map((e) => clone(e.record)).sort(sortSkills) };
  }
  async runtimeRequirements(audience: SkillAudience, id?: string) {
    chkAud(audience);
    const s = await this.#state(), entries = id ? [own(s?.skills, id)] : vals(s?.skills);
    const conds = entries.flatMap((e) => !e || e.removed || !e.record.enabled || e.record.source !== "builtin" || !e.record.audiences.includes(audience) || (!id && e.versions[e.record.version]?.manualOnly) ? [] : [this.#presets.get(e.record.id)?.condition].filter((c): c is SkillPresetCondition => Boolean(c)));
    const androidDomain = audience === "worker" && entries.some((e) => e && !e.removed && e.record.enabled && e.record.source === "builtin" && COMPUTER_ONLY.has(e.record.id));
    return { targetDevice: conds.some((c) => Boolean(c.capability || c.platform)), reactWorkspace: conds.some((c) => c.projectFramework === "react"), media: conds.some((c) => Boolean(c.mediaKind)), android: androidDomain || conds.some((c) => Boolean(c.androidAvailable)), customization: conds.some((c) => Boolean(c.customizationEnabled)), memoryKnowledge: conds.some((c) => Boolean(c.memoryKnowledgeEnabled)) };
  }
  async catalog(audience: SkillAudience, runtime?: SkillRuntimeContext): Promise<SkillRecord[]> {
    chkAud(audience);
    return vals((await this.#state())?.skills).filter((e) => !e.removed && e.record.enabled && e.record.audiences.includes(audience) && !e.versions[e.record.version]?.manualOnly && isSkillApplicable(e.record, this.#presets, runtime)).map((e) => clone(e.record)).sort(sortSkills);
  }
  async #version(id: string, audience: SkillAudience, version?: string, runtime?: SkillRuntimeContext) {
    chkAud(audience);
    const stored = own((await this.#state())?.skills, id);
    if (!stored || stored.removed) notFound();
    if (!stored.record.enabled || !stored.record.audiences.includes(audience)) fail(403, "skill_scope_denied", "当前 Agent 不能读取这个 Skill。");
    if (!isSkillApplicable(stored.record, this.#presets, runtime)) fail(403, "skill_context_denied", "该预置 Skill 不适用于当前执行设备或项目。");
    return { record: clone(stored.record), value: clone(own(stored.versions, version ?? stored.record.version) ?? fail(404, "skill_version_not_found", "Skill 版本不存在。")) };
  }
  async resources(id: string, audience: SkillAudience, version?: string, runtime?: SkillRuntimeContext) { return Object.entries((await this.#version(id, audience, version, runtime)).value.files).map(([p, info]) => ({ path: p, ...info })); }
  async describe(id: string, audience: SkillAudience, version?: string, runtime?: SkillRuntimeContext): Promise<SkillRecord> { const { record, value } = await this.#version(id, audience, version, runtime); return { ...value.record, enabled: record.enabled, audiences: record.audiences }; }
  async readBytes(id: string, resource = "SKILL.md", audience: SkillAudience = "chat", version?: string, runtime?: SkillRuntimeContext): Promise<Uint8Array> {
    const release = version ? this.retainVersion(id, version) : undefined;
    try {
      const name = resourcePath(resource), { value } = await this.#version(id, audience, version, runtime), file = own(value.files, name) ?? fail(404, "skill_resource_not_found", "Skill 资源不存在。");
      this.#dir(id, value.record.version);
      const loc = walkSegments(this.#root, ["", "packages", id, value.record.version, ...name.split("/")], { onBad: () => resChanged("Skill 资源位置已变化，请重新导入。") })!;
      return readNoFollow(loc, { expectedSize: file.size, maxSize: MAX_FILE, expectedHash: file.hash, onBad: () => resChanged("Skill 资源已变化，请重新导入。") });
    } finally { release?.(); }
  }
  async read(id: string, resource = "SKILL.md", audience: SkillAudience = "chat", version?: string, runtime?: SkillRuntimeContext): Promise<string> {
    return decodeSkillText(await this.readBytes(id, resource, audience, version, runtime), "该资源过大，请通过受控文件资源使用。", "该资源不是 UTF-8 文本。");
  }

  #put(s: KuloSkillsState, p: PreparedSkill, prev?: StoredSkill) {
    const keep = prev && !prev.removed, record = { ...p.record, createdAt: prev?.record.createdAt ?? p.record.createdAt, enabled: keep ? prev.record.enabled : p.record.enabled, audiences: keep ? prev.record.audiences : p.record.audiences };
    s.skills[record.id] = {
      record, versions: { ...(prev?.versions ?? {}), [record.version]: compact({ record: p.record, files: p.files, manualOnly: p.manualOnly, commit: p.commit }) },
      order: [...(prev?.order ?? []).filter((v) => v !== record.version), record.version],
      retired: Object.fromEntries(Object.entries(prev?.retired ?? {}).filter(([v]) => v !== record.version)),
    };
  }
  async #commitPrepared<T>(before: Readonly<KuloSkillsState> | undefined, prepared: PreparedSkill | undefined, fn: (s: KuloSkillsState) => T): Promise<T> {
    if (prepared) {
      const sk = before?.skills[prepared.record.id];
      if (!sk?.versions[prepared.record.version] && !sk?.retired?.[prepared.record.version]) {
        try { await this.#collectHistory({ id: prepared.record.id, bytes: verBytes(prepared) }); } catch (e) { await this.#discardPrepared(prepared); throw e; }
      }
    }
    try { return await this.#commit(fn); } catch (e) { if (prepared) await this.#discardPrepared(prepared); throw e; }
  }

  manage(input: ManageSkillInput): Promise<SkillSnapshot> {
    return this.#serial(async () => {
      const cmd = this.#cmdId(input.commandId);
      if (!ACTIONS.has(input.action)) invalid("Skill 操作无效。");
      if (input.expectedRevision !== undefined && !safeInt(input.expectedRevision)) invalid("Skill revision 无效。");
      const scope = input.audiences === undefined ? undefined : audiences(input.audiences), source = input.source === undefined ? undefined : parseSource(input.source);
      const fp = digest(JSON.stringify({ action: input.action, id: input.id, source: source?.locator, audiences: scope, expectedRevision: input.expectedRevision })), before = await this.#state();
      if (this.#checkCmd(before, cmd, fp)) return this.snapshot();
      if (input.expectedRevision !== undefined && input.expectedRevision !== (before?.revision ?? 0)) revConflict();
      const prev = input.id ? own(before?.skills, input.id) : undefined;
      if (input.action !== "import" && (!prev || prev.removed)) notFound();
      if (prev && this.#isHidden(prev.record)) fail(400, "builtin_skill_managed", "该能力内置指引随对应能力开关自动管理。");
      if (prev?.record.source === "builtin" && ["update", "remove", "rollback"].includes(input.action)) fail(400, "builtin_skill_managed", "内置 Skill 随应用维护。");
      const prepared = input.action === "import" ? await this.#prepare(source ?? invalid("请提供 Skill 来源。"), `import-${digest(source!.locator).slice(0, 32)}`, source!.kind, scope)
        : input.action === "update" ? await this.#prepare(parseSource(prev?.record.sourceUrl ?? invalid("该 Skill 没有可更新来源。")), prev!.record.id, prev!.record.source, scope ?? prev!.record.audiences) : undefined;
      await this.#commitPrepared(before, prepared, (s) => {
        if (this.#checkCmd(s, cmd, fp)) return;
        if (s.revision !== (before?.revision ?? 0)) revConflict();
        if (prepared) { this.#put(s, prepared, own(s.skills, prepared.record.id)); if (scope) s.skills[prepared.record.id]!.record.audiences = scope; }
        else {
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
      return this.#afterMutation();
    });
  }

  importLocalSnapshot(input: { stagingDirectory: string; sourceLocator: string; commandId: string; enabled?: boolean; audiences?: SkillAudience[] }): Promise<{ status: "imported" | "skipped"; record?: SkillRecord; existingId?: string; snapshot: SkillSnapshot }> {
    return this.#serial(async () => {
      const cmd = this.#cmdId(input.commandId), sourceLocator = text(input.sourceLocator, "Skill 来源", 4096);
      const scope = audiences(input.audiences ?? ["worker"]), enabled = input.enabled === true;
      this.#ensureRoot();
      const canonical = this.#resolveLocalRoot(input.stagingDirectory), id = `import-${digest(sourceLocator).slice(0, 32)}`;
      const fp = digest(JSON.stringify({ action: "import-snapshot", id, sourceLocator, audiences: scope, enabled })), before = await this.#state();
      if (this.#checkCmd(before, cmd, fp)) { const snap = await this.snapshot(), rec = snap.skills.find((e) => e.id === id); return { status: rec ? "imported" : "skipped", ...(rec ? { record: rec } : {}), snapshot: snap }; }
      const staged = await this.#withStaging((work) => this.#stageSnapshot(work, canonical, id, "local", { scope, sourceUrl: sourceLocator, enabled, skipIfConflict: before }));
      if ("skippedExistingId" in staged) return { status: "skipped", existingId: staged.skippedExistingId, snapshot: await this.snapshot() };
      const skippedId = await this.#commitPrepared(before, staged, (s) => {
        if (this.#checkCmd(s, cmd, fp)) return undefined;
        const hit = this.#findConflict(s, staged.record.name, staged.record.id);
        if (hit) return hit.record.id;
        this.#put(s, staged, own(s.skills, staged.record.id)); s.skills[staged.record.id]!.record.enabled = enabled; s.skills[staged.record.id]!.record.audiences = scope;
        s.commands[cmd] = { fingerprint: fp }; s.revision++; return undefined;
      });
      if (skippedId) { await this.#discardPrepared(staged); return { status: "skipped", existingId: skippedId, snapshot: await this.snapshot() }; }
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
            const files = scanSkillDirectory(canonical), { manualOnly, ...meta } = skillMetadata(canonical, files, scope), version = verDigest(files);
            if (prev.record.version === version && this.#verifiedSnapshot(id, version, files)) { const now = Date.now(); return { record: { id, ...meta, source: kind, version, enabled: true, createdAt: now, updatedAt: now }, files, manualOnly }; }
          }
        }
        mkDir700(path.join(work, "source"));
        resolved = await installSkillSource(source, { stagingDir: path.join(work, "source"), resolveLocalSource: this.#o.resolveLocalSource, validateDirectory: (dir) => { skillMetadata(dir, scanSkillDirectory(dir)); } });
        return this.#stageSnapshot(work, fs.realpathSync(resolved.directory), id, kind, { scope, sourceUrl: kind !== "builtin" ? source.locator : undefined, commit: resolved.commit }) as PreparedSkill;
      } catch (e) {
        if (e instanceof SkillError) throw e;
        if (e instanceof SkillSourceError) fail(e.status, e.code, e.message);
        if (isErrCode(e, "ENOENT")) fail(404, "skill_source_not_found", "Skill 来源或资源不存在。");
        throw e;
      } finally { if (resolved) await resolved.dispose(); }
    });
  }
}

export interface SkillRuntimeContext {
  platform?: string; capabilities: readonly string[]; reactWorkspace?: boolean; executionDomain?: "computer" | "android";
  mediaKinds?: readonly MediaKind[]; androidAvailable?: boolean; customizationEnabled?: boolean; memoryKnowledgeEnabled?: boolean; diagnostics?: readonly string[];
}
export class SkillRuntimeError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "SkillRuntimeError"; }
}
export interface StageProjectSkillOptions { stateDir: string; projects: KuloProjects; envManager: EnvManager }
type DirReader = ReturnType<ExecutionEnv["openDirReader"]> extends Promise<infer R> ? R extends { ok: true; value: infer V } ? V : never : never;
type DirEntry = DirReader extends { next(...a: never[]): Promise<infer R> } ? R extends { ok: true; value: { entries: (infer E)[] } } ? E : never : never;
const DEP_KEYS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const ENV_SENSITIVE = /^(?:credentials?(?:\..+)?|auth(?:\..+)?|secrets?(?:\..+)?|tokens?(?:\..+)?|cookies?(?:\..+)?|api[-_]?keys?(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:key|pem|p12|pfx))$/i;
const safeName = (v: string) => Boolean(v && v.length <= 255 && !v.startsWith(".") && v !== "node_modules" && !/[\x00-\x1f\x7f/\\:]/.test(v));
export const sameFileInfo = (a: FileInfo, b: FileInfo): boolean => a.kind === b.kind && a.size === b.size && a.mtimeMs === b.mtimeMs;

export async function readEnvBinaryFile(
  env: ExecutionEnv, openPath: string, before: FileInfo, ctx: Context,
  opts: { chunkSize: number; onOpened?: (opened: FileInfo) => void; onChangedBefore: () => never; onReadFailed: () => never; verifyAfter: (after: FileInfo) => Promise<void> | void },
): Promise<Buffer> {
  const reader = getOrThrow(await env.openBinaryReader(openPath, { noFollow: true }, ctx));
  try {
    const opened = getOrThrow(await reader.info(ctx)); opts.onOpened?.(opened);
    if (!sameFileInfo(before, opened)) opts.onChangedBefore();
    const chunks: Uint8Array[] = [];
    for (let off = 0; off < before.size;) {
      ctx.abortSignal?.throwIfAborted();
      const size = Math.min(opts.chunkSize, before.size - off), chunk = getOrThrow(await reader.read(off, size, ctx));
      if (!chunk.length || chunk.length > size) opts.onReadFailed();
      chunks.push(Buffer.from(chunk)); off += chunk.length;
    }
    await opts.verifyAfter(getOrThrow(await reader.info(ctx)));
    return Buffer.concat(chunks);
  } finally { await reader.close(withoutAbortSignal(ctx)); }
}
export async function readEnvDirPages(
  env: ExecutionEnv, target: string, ctx: Context,
  opts: { pageSize: () => number; onInvalidPage: (emptyProgress: boolean) => never; onEntry: (entry: DirEntry) => Promise<void> | void },
): Promise<void> {
  const reader = getOrThrow(await env.openDirReader(target, ctx));
  try {
    for (;;) {
      ctx.abortSignal?.throwIfAborted();
      const limit = opts.pageSize(); if (limit <= 0) break;
      const page = getOrThrow(await reader.next(limit, ctx));
      if (page.entries.length > limit || (!page.done && !page.entries.length)) opts.onInvalidPage(!page.entries.length);
      for (const entry of page.entries) await opts.onEntry(entry);
      if (page.done) break;
    }
  } finally { await reader.close(withoutAbortSignal(ctx)); }
}
async function openEnvRoot(env: ExecutionEnv, basePath: string, ctx: Context, win?: boolean) {
  const root = getOrThrow(await env.absolutePath(basePath, ctx)), policy = makePathPolicy(win ?? /^[a-z]:[\\/]|^\\\\/i.test(root));
  const join = (parts: string[]) => env.joinPath(parts, ctx).then(getOrThrow);
  const maybeInfo = async (t: string): Promise<FileInfo | undefined> => {
    ctx.abortSignal?.throwIfAborted();
    const res = await env.fileInfo(t, ctx);
    if (res.ok) return res.value;
    if (isRecord(res.error) && res.error.code === "not_found") return undefined;
    throw res.error;
  };
  return { root, join, maybeInfo, ...policy };
}
const segMatch = (pat: string, name: string) => new RegExp(`^${pat.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);
const hasReact = (pkg: Record<string, unknown>) => DEP_KEYS.some((k) => isRecord(pkg[k]) && typeof pkg[k].react === "string" && pkg[k].react.trim().length > 0);
const parseJsonRec = (s: string): Record<string, unknown> | undefined => { try { const p: unknown = JSON.parse(s); return isRecord(p) ? p : undefined; } catch { return undefined; } };
function matches(pat: string[], parts: string[], i = 0, pos = 0): boolean {
  if (i === pat.length) return pos === parts.length;
  if (pat[i] === "**") return matches(pat, parts, i + 1, pos) || (pos < parts.length && matches(pat, parts, i, pos + 1));
  return pos < parts.length && segMatch(pat[i]!, parts[pos]!) && matches(pat, parts, i + 1, pos + 1);
}
export async function detectReactWorkspace(maybeEnv: ExecutionEnv | undefined, ctx: Context): Promise<boolean> {
  if (!maybeEnv) return false;
  const env = maybeEnv; ctx.abortSignal?.throwIfAborted();
  const { root, join, maybeInfo: info, norm, eq } = await openEnvRoot(env, ".", ctx);
  if ((await info(root))?.kind !== "directory") return false;
  const canonRoot = getOrThrow(await env.canonicalPath(root, ctx));
  if (!norm(canonRoot) || /^[a-z]:$/i.test(norm(canonRoot))) return false;
  let totalBytes = 0, dirCount = 0, entryCount = 0;
  const dirs = new Map<string, boolean>([["", true]]), listings = new Map<string, string[]>();
  function rtErr(code: string, msg: string): never { throw new SkillRuntimeError(code, msg); }
  async function isDir(parts: string[]): Promise<boolean> {
    const key = parts.join("/"), cached = dirs.get(key);
    if (cached !== undefined) return cached;
    if (parts.length > 4 || dirCount >= 64 || (parts.length && !await isDir(parts.slice(0, -1)))) return false;
    dirCount++;
    const target = await join([root, ...parts]), valid = (await info(target))?.kind === "directory" && eq(getOrThrow(await env.canonicalPath(target, ctx)), await join([canonRoot, ...parts]));
    dirs.set(key, valid); return valid;
  }
  async function read(parts: string[]): Promise<{ state: "read"; value: string } | { state: "missing" | "unusable" }> {
    if (!await isDir(parts.slice(0, -1))) return { state: "unusable" };
    const target = await join([root, ...parts]), before = await info(target);
    if (!before) return { state: "missing" };
    if (before.kind !== "file" || !safeInt(before.size, 0, MAX_TEXT) || totalBytes + before.size > 1024 * 1024 || !Number.isFinite(before.mtimeMs)) return { state: "unusable" };
    const expected = await join([canonRoot, ...parts]);
    if (!eq(getOrThrow(await env.canonicalPath(target, ctx)), expected)) return { state: "unusable" };
    totalBytes += before.size;
    const bytes = await readEnvBinaryFile(env, target, before, ctx, {
      chunkSize: 32 * 1024, onChangedBefore: () => rtErr("skill_workspace_changed", "项目清单在读取前发生变化。"),
      onReadFailed: () => rtErr("skill_workspace_read_failed", "执行设备未返回完整的项目清单。"),
      verifyAfter: async (afterHandle) => { const after = await info(target); if (!after || !sameFileInfo(before, after) || !sameFileInfo(before, afterHandle) || !eq(getOrThrow(await env.canonicalPath(target, ctx)), expected)) rtErr("skill_workspace_changed", "项目清单在读取期间发生变化。"); },
    });
    try { return { state: "read", value: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; } catch { return { state: "unusable" }; }
  }
  const manifest = await read(["package.json"]);
  if (manifest.state === "unusable") return false;
  const pkgJson = manifest.state === "read" ? parseJsonRec(manifest.value) : undefined;
  if (manifest.state === "read" && (!pkgJson || hasReact(pkgJson))) return Boolean(pkgJson);
  const ws = pkgJson?.workspaces, patterns: unknown[] = Array.isArray(ws) ? [...ws] : isRecord(ws) && Array.isArray(ws.packages) ? [...ws.packages] : [];
  const pnpm = await read(["pnpm-workspace.yaml"]);
  const pnpmObj = pnpm.state === "read" ? parseYamlObj(pnpm.value) : undefined;
  if (pnpmObj && Array.isArray(pnpmObj.packages)) patterns.push(...pnpmObj.packages);
  if (patterns.length > 64) return false;
  const parsed = patterns.flatMap((v) => {
    if (typeof v !== "string" || !v || v.length > 512 || /[\\\x00-\x1f\x7f:?#[\]{}]/.test(v)) return [];
    const negative = v.startsWith("!"), parts = (negative ? v.slice(1) : v).replace(/\/+$/, "").split("/");
    return parts.length && parts.length <= 4 && !parts.some((p) => !safeName(p) || (p.includes("**") && p !== "**") || p.includes("!")) ? [{ negative, parts }] : [];
  });
  const neg = parsed.filter((v) => v.negative).map((v) => v.parts), candidates = new Map<string, string[]>();
  const excluded = (parts: string[]) => neg.some((p) => parts.some((_, i) => matches(p, parts.slice(0, i + 1))) || matches(p, []));
  async function children(parts: string[]): Promise<string[]> {
    const key = parts.join("/"), prev = listings.get(key);
    if (prev) return prev;
    if (entryCount >= 512 || !await isDir(parts)) return [];
    const target = await join([root, ...parts]), names = new Set<string>(), res: string[] = [];
    await readEnvDirPages(env, target, ctx, {
      pageSize: () => Math.min(64, 512 - entryCount), onInvalidPage: () => rtErr("skill_workspace_listing_invalid", "执行设备返回的项目目录列表无效。"),
      onEntry: async (entry) => {
        if (names.has(entry.name)) rtErr("skill_workspace_listing_invalid", "执行设备返回了重复的项目目录。");
        entryCount++; names.add(entry.name);
        if (!safeName(entry.name) || entry.kind !== "directory") return;
        const childParts = [...parts, entry.name];
        if (!eq(entry.path, await join([target, entry.name]))) rtErr("skill_workspace_listing_invalid", "执行设备返回了越界的项目目录。");
        if (!excluded(childParts) && await isDir(childParts)) res.push(entry.name);
      },
    });
    listings.set(key, res); return res;
  }
  async function expand(pat: string[], parts: string[], idx: number): Promise<void> {
    if (parts.length > 4 || candidates.size >= 64 || excluded(parts)) return;
    if (idx === pat.length) { if (parts.length && await isDir(parts)) candidates.set(parts.join("/"), parts); return; }
    const seg = pat[idx]!;
    if (seg === "**") { await expand(pat, parts, idx + 1); if (parts.length < 4) for (const ch of await children(parts)) await expand(pat, [...parts, ch], idx); }
    else if (seg.includes("*")) { if (parts.length < 4) for (const ch of await children(parts)) if (segMatch(seg, ch)) await expand(pat, [...parts, ch], idx + 1); }
    else if (await isDir([...parts, seg])) await expand(pat, [...parts, seg], idx + 1);
  }
  for (const p of parsed) if (!p.negative) await expand(p.parts, [], 0);
  for (const parts of candidates.values()) { const c = await read([...parts, "package.json"]); if (c.state === "read" && hasReact(parseJsonRec(c.value) ?? {})) return true; }
  return false;
}

function refuse(msg: string, code = "skill_source_denied", status = 403): never { throw new SkillSourceError(status, code, msg); }
function srcChanged(msg: string): never { refuse(msg, "skill_source_changed", 409); }
function tooLarge(msg: string): never { refuse(msg, "skill_source_too_large", 413); }
function badList(msg: string): never { refuse(msg, "skill_source_listing_invalid", 502); }
function portableName(v: string, allowHidden = false): string {
  if (!v || v.length > 255 || /[\x00-\x1f\x7f\\/:?#%]/.test(v) || v === "." || v === ".." || (!allowHidden && v.startsWith(".")) || ENV_SENSITIVE.test(v) || PROTO_KEYS.has(v)) refuse("Skill 来源包含不允许的文件或目录名称。");
  return v;
}
const sameBinding = (a: ProjectRecord, b: ProjectRecord) => a.id === b.id && a.deviceId === b.deviceId && a.workspaceDir === b.workspaceDir && a.directoryId === b.directoryId && a.revision === b.revision && a.grantRevision === b.grantRevision && a.scratchRoot === b.scratchRoot;

export async function stageProjectSkillSource(options: StageProjectSkillOptions, source: string): Promise<{ directory: string; dispose(): Promise<void> }> {
  if (typeof source !== "string" || source.length > 4096 || /[\x00-\x1f\x7f\\?#]/.test(source)) refuse("项目 Skill 来源地址无效。", "invalid_skill_source", 400);
  const m = /^project:\/\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/(.+)$/.exec(source);
  if (!m) refuse("请使用 project://项目ID/相对Skill目录。", "invalid_skill_source", 400);
  const parts = m[2]!.replace(/\/+$/, "").split("/").map((p) => { try { return decodeURIComponent(p); } catch { refuse("项目 Skill 来源编码无效。", "invalid_skill_source", 400); } });
  const std = (parts[0] === ".agents" || parts[0] === ".pi") && parts[1] === "skills";
  parts.forEach((p, i) => portableName(p, std && i === 0));
  if (std && parts.length < 3) refuse("请指定一个 Skill 目录。", "invalid_skill_source", 400);
  const projectId = m[1]!, ctx = BACKGROUND_CONTEXT, project = await options.projects.ensureAuthorized(projectId, ctx), desc = options.envManager.getEnvDescriptor(project.deviceId);
  if (!desc?.online) refuse("项目所在设备离线。", "skill_source_offline", 409);
  const isWin = (project.platform ?? desc.platform) === "win32", { paths, eq, within } = makePathPolicy(isWin), scratchRoot = project.scratchRoot;
  if (!scratchRoot || !paths.isAbsolute(scratchRoot) || !paths.isAbsolute(project.workspaceDir) || within(scratchRoot, project.workspaceDir) || within(project.workspaceDir, scratchRoot)) refuse("项目尚未提供独立的受管暂存目录。", "skill_source_scratch_unavailable", 409);
  const scratchDir = paths.join(scratchRoot, `skill-import-${randomUUID()}`);
  if (!within(scratchDir, scratchRoot) || eq(scratchDir, scratchRoot)) refuse("项目暂存授权无效。");
  const env: ExecutionEnv = options.envManager.createWorkerExecutionEnv(project.deviceId, project.workspaceDir, { projectId: project.id, grantRevision: project.grantRevision, scratchDir, readOnly: true });
  let directory: string | undefined, ok = false, fileCount = 0, entryCount = 0, totalBytes = 0;
  const observed: Array<{ path: string; canonical: string; info: FileInfo }> = [];
  const checkFile = (info: FileInfo) => {
    if (info.kind !== "file") refuse("Skill 只能包含普通文件和目录。");
    if (!safeInt(info.size, 0, MAX_FILE)) tooLarge("Skill 单个文件最大支持 4 MiB。");
    if (!Number.isFinite(info.mtimeMs)) refuse("Skill 文件元信息无效。");
  };
  try {
    await mkdirPrivate(options.stateDir);
    const stagingRoot = path.join(await fsp.realpath(options.stateDir), "skill-source-staging");
    if (await ensurePrivateDir(stagingRoot, () => refuse("Skill 暂存目录不可用。")) !== stagingRoot) refuse("Skill 暂存目录不可用。");
    await fsp.chmod(stagingRoot, 0o700); directory = await createTempDir(stagingRoot, "project-");
    const { root, join, norm } = await openEnvRoot(env, project.workspaceDir, ctx, isWin), canonRoot = getOrThrow(await env.canonicalPath(root, ctx));
    if (!paths.isAbsolute(canonRoot) || !norm(canonRoot) || /^[A-Za-z]:$/.test(norm(canonRoot))) refuse("项目目录边界无效。");
    if (getOrThrow(await env.fileInfo(root, ctx)).kind !== "directory") refuse("项目目录不可用。");
    const inspect = async (target: string, expected: string, expectedKind?: "directory" | "file") => {
      if (!within(target, root)) refuse("Skill 来源超出项目目录。");
      const info = getOrThrow(await env.fileInfo(target, ctx));
      if (info.kind !== "directory" && info.kind !== "file") refuse("Skill 不能包含符号链接或特殊文件。");
      if (expectedKind && info.kind !== expectedKind) srcChanged("Skill 来源文件类型发生变化。");
      const canonical = getOrThrow(await env.canonicalPath(target, ctx));
      if (!within(canonical, canonRoot) || !eq(canonical, expected)) srcChanged("Skill 来源实际位置已变化。");
      return info;
    };
    const assertBinding = async () => { if (!sameBinding(project, await options.projects.get(projectId, ctx))) srcChanged("项目或授权已变化，请重新导入 Skill。"); };
    let pkgRoot = root, canonPkg = canonRoot;
    for (let i = 0; i < parts.length; i++) { pkgRoot = await join([root, ...parts.slice(0, i + 1)]); canonPkg = await join([canonRoot, ...parts.slice(0, i + 1)]); await inspect(pkgRoot, canonPkg, "directory"); }
    await assertBinding();
    const walk = async (target: string, canonical: string, rel: string[], depth: number) => {
      if (depth > 16) tooLarge("Skill 目录层级过深。");
      const before = await inspect(target, canonical, "directory"), names = new Set<string>();
      await readEnvDirPages(env, target, ctx, {
        pageSize: () => 64, onInvalidPage: (e) => badList(e ? "设备返回的 Skill 文件列表未前进。" : "设备返回的 Skill 文件列表无效。"),
        onEntry: async (entry) => {
          if (++entryCount > 1024) tooLarge("Skill 文件和目录数量过多。");
          const name = portableName(entry.name);
          if (names.has(name)) badList("Skill 目录出现重复文件名。");
          names.add(name);
          const child = await join([target, name]), expected = await join([canonical, name]);
          if (!eq(entry.path, child)) badList("设备返回的 Skill 文件路径无效。");
          const info = await inspect(child, expected);
          if (entry.kind !== info.kind) srcChanged("Skill 文件类型在列出后发生变化。");
          if (info.kind === "directory") await walk(child, expected, [...rel, name], depth + 1);
          else {
            checkFile(info);
            if (++fileCount > 512 || (totalBytes += info.size) > 16 * 1024 * 1024) tooLarge("Skill 最多包含 512 个文件，总计不超过 16 MiB。");
            const bytes = await readEnvBinaryFile(env, expected, info, ctx, {
              chunkSize: MAX_TEXT, onOpened: checkFile, onChangedBefore: () => srcChanged("Skill 文件在读取前发生变化。"),
              onReadFailed: () => refuse("Skill 文件读取中断。", "skill_source_read_failed", 502),
              verifyAfter: async (after) => { if (!sameFileInfo(info, after) || !sameFileInfo(info, await inspect(child, expected, "file"))) srcChanged("Skill 文件在读取期间发生变化。"); },
            });
            const dest = path.join(directory!, ...rel, name);
            await mkdirPrivate(path.dirname(dest)); await writePrivateFile(dest, bytes, true);
            observed.push({ path: child, canonical: expected, info });
          }
        },
      });
      if (!sameFileInfo(before, await inspect(target, canonical, "directory"))) srcChanged("Skill 目录在导入期间发生变化。");
      observed.push({ path: target, canonical, info: before });
    };
    await walk(pkgRoot, canonPkg, [], 0);
    if (!(await ignoreEnoent(fsp.stat(path.join(directory, "SKILL.md"))))?.isFile()) refuse("来源目录中没有 SKILL.md。", "invalid_skill_source", 400);
    for (const item of observed) if (!sameFileInfo(item.info, await inspect(item.path, item.canonical, item.info.kind === "directory" ? "directory" : "file"))) srcChanged("Skill 来源在导入期间发生变化。");
    await assertBinding();
    if (!options.envManager.getEnvDescriptor(project.deviceId)?.online) refuse("项目所在设备已离线。", "skill_source_offline", 409);
    ok = true;
    const staged = directory;
    return { directory: staged, dispose: () => rmSafe(staged) };
  } finally {
    try {
      if ((await options.envManager.releaseWorkerExecutionEnv(project.deviceId, project.workspaceDir, { scratchDir })).cleanupPending) refuse("项目读取环境尚未完成清理，请稍后重试。", "skill_source_cleanup_pending", 409);
      if (ok && !sameBinding(project, await options.projects.get(projectId, ctx))) srcChanged("项目或授权已变化，请重新导入 Skill。");
    } catch (err) { ok = false; throw err; } finally { if (!ok && directory) await rmSafe(directory); }
  }
}
