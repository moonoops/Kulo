import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import * as officialSkills from "skills";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  buildCleanEnv, isCommitHex, isContained, isRegularDir, killProcessTree,
  kset, PROTO_KEYS, readSafeText, safeInt,
} from "./capability-helpers.js";

export interface SkillSourceSpec {
  kind: "git" | "local"; locator: string; input: string;
  ref?: string; subpath?: string; skill?: string;
}
export class SkillSourceError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "SkillSourceError"; }
}
export interface InstallSkillSourceOptions {
  stagingDir: string;
  resolveLocalSource?: (source: string) => Promise<{ directory: string; dispose(): Promise<void> }>;
  validateDirectory?: (directory: string) => void | Promise<void>;
  signal?: AbortSignal; timeoutMs?: number;
  localApi?: Pick<typeof officialSkills, "resolveSource" | "installSkills">;
}

export const SKILL_IGNORED = kset(".git node_modules .DS_Store .gitignore .gitattributes .ignore .fdignore");
export const SKILL_SENSITIVE = /^(?:credentials?(?:\.[^.]+)?|auth\.json|secrets?(?:\.[^.]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:key|p12|pfx))$/i;
const BAD_API = kset("SKILLS_NO_VALID_SKILLS SKILLS_NO_MATCHING_SKILLS SKILLS_AMBIGUOUS_SKILL_SELECTOR SKILLS_DUPLICATE_SKILL_NAME SKILLS_SKILL_CONTAINS_SYMLINKS SKILLS_INVALID_OPTION_VALUE");
function invalid(msg: string): never { throw new SkillSourceError(400, "invalid_skill", msg); }
const fail = (status: number, code: string, msg: string) => new SkillSourceError(status, code, msg);

function sourcePath(v: string): string {
  if (!v || v.length > 1024 || v.includes("\\") || path.posix.isAbsolute(v) || /[\x00-\x1f\x7f]/.test(v)
    || v.split("/").some((p) => !p || p === "." || p === ".." || p.startsWith(".") || PROTO_KEYS.has(p))) invalid("Skill 来源路径无效。");
  return v;
}
function safeRef(v: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(v) || v.includes("..")) invalid("Git 版本引用无效。");
  return v;
}
function decodeVal(v: string, msg = "Skill 来源参数编码无效。"): string {
  try { return decodeURIComponent(v); } catch { invalid(msg); }
}

/** Kulo retains its existing locator format; parsing and discovery are performed by skills. */
export function parseSkillSource(input: string): SkillSourceSpec {
  const value = readSafeText(input, 4096, () => invalid("Skill 来源无效。"));
  const raw = value.startsWith("git:") ? value.slice(4) : value;
  if (raw.startsWith("project://")) {
    const m = /^project:\/\/([^/?#]+)(\/[^?#]*)?$/.exec(raw);
    if (!m) invalid("项目 Skill 来源无效。");
    const rel = decodeVal((m[2] ?? "").replace(/^\//, ""), "项目 Skill 来源无效。");
    if (rel) { const std = /^(?:\.agents|\.pi)\/skills\/(.+)$/.exec(rel); sourcePath(std ? `skills/${std[1]}` : rel); }
    const url = new URL(raw);
    if (!url.hostname || url.username || url.password || url.search || url.hash) invalid("项目 Skill 来源无效。");
    return { kind: "local", locator: url.toString(), input: url.toString() };
  }
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw);
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith(".") || fs.existsSync(raw)
    || (!hasScheme && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:[/@#].*)?$/.test(raw))) {
    const locator = path.resolve(raw);
    return { kind: "local", locator, input: locator };
  }
  if (!hasScheme) {
    const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@([^#]+))?(?:#([^@]+)?(?:@(.+))?)?$/.exec(raw);
    if (!m || PROTO_KEYS.has(m[1]!) || PROTO_KEYS.has(m[2]!)) invalid("Skill 仓库简称无效。");
    const sel = m[5] ?? m[3];
    return compact({
      kind: "git" as const, locator: raw, input: raw,
      ref: m[4] ? safeRef(decodeVal(m[4])) : undefined,
      skill: sel ? sourcePath(decodeVal(sel)) : undefined,
    });
  }
  let url: URL;
  try { url = new URL(raw); } catch { invalid("Skill 来源地址无效。"); }
  const rawPath = raw.split("#")[0]!.replace(/^https:\/\/[^/]+/i, "");
  if (raw.includes("\\") || /%(?:2e|2f|5c)/i.test(rawPath) || rawPath.split("/").some((p) => p === "." || p === "..")) {
    invalid("Skill 来源路径无效。");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || /%(?:2e|2f|5c)/i.test(url.pathname)) {
    invalid("Git Skill 来源需要不含凭证的 HTTPS 仓库地址。");
  }
  if (url.pathname.split("/").some((p) => p === ".." || PROTO_KEYS.has(p))) invalid("Skill 来源路径无效。");
  const frag = url.hash.slice(1);
  let ref: string | undefined, subpath: string | undefined, skill: string | undefined;
  if (frag.startsWith("ref=") || frag.startsWith("path=")) {
    const params = new URLSearchParams(frag);
    if ([...params.keys()].some((k) => k !== "ref" && k !== "path")
      || params.getAll("ref").length > 1 || params.getAll("path").length > 1) invalid("Skill 来源参数无效。");
    ref = params.get("ref") || undefined; subpath = params.get("path") || undefined;
  } else if (frag) {
    const at = frag.indexOf("@");
    ref = decodeVal(at < 0 ? frag : frag.slice(0, at), "Skill 来源参数无效。") || undefined;
    skill = at < 0 ? undefined : decodeVal(frag.slice(at + 1), "Skill 来源参数无效。");
  }
  if (url.hostname === "github.com") {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2) invalid("Skill 仓库地址无效。");
    if (parts[2] === "tree" && parts.length >= 4) {
      ref ??= parts[3]; subpath ??= parts.slice(4).join("/") || undefined; url.pathname = `/${parts[0]}/${parts[1]}`;
    } else if (parts.length > 2) invalid("Skill 来源需要仓库地址或 tree 目录地址。");
  }
  if (ref) safeRef(ref);
  if (subpath) sourcePath(subpath);
  if (skill) sourcePath(skill);
  url.hash = "";
  const repo = url.toString().replace(/\/$/, ""), suffix = new URLSearchParams();
  if (ref) suffix.set("ref", ref);
  if (subpath) suffix.set("path", subpath);
  const locator = skill ? `${repo}#${ref ? encodeURIComponent(ref) : ""}@${encodeURIComponent(skill)}`
    : `${repo}${suffix.size ? `#${suffix}` : ""}`;
  return compact({ kind: "git" as const, locator, input: repo, ref, subpath, skill });
}

export function walkSkillTree(dir: string, opts: {
  checkRoot?: boolean; sort?: boolean;
  onError: (status: number, code: string, msg: string) => never;
  onTooManyEntries?: () => never; checkRel?: (rel: string, name: string) => string;
  onDir?: (res: string) => void; onFile?: (abs: string, res: string, info: fs.Stats) => void;
}) {
  if (opts.checkRoot && !isRegularDir(fs.lstatSync(dir))) opts.onError(400, "invalid_skill", "Skill 来源需要是普通目录。");
  let files = 0, bytes = 0, entries = 0;
  const visit = (cur: string, rel: string, depth: number) => {
    if (depth > 24) opts.onError(400, "invalid_skill", "Skill 目录层级过深。");
    const list = fs.readdirSync(cur, { withFileTypes: true });
    if (opts.sort) list.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of list) {
      if (SKILL_IGNORED.has(e.name)) continue;
      if (++entries > 1024) (opts.onTooManyEntries ?? (() => opts.onError(400, "invalid_skill", "Skill 资源不能包含隐藏、凭证或不安全文件。")))();
      const rawRel = rel ? `${rel}/${e.name}` : e.name;
      const res = opts.checkRel ? opts.checkRel(rawRel, e.name) : (() => {
        if (e.name.startsWith(".") || SKILL_SENSITIVE.test(e.name) || PROTO_KEYS.has(e.name)) {
          opts.onError(400, "invalid_skill", "Skill 资源不能包含隐藏、凭证或不安全文件。");
        }
        return rawRel;
      })();
      const abs = path.join(cur, e.name), info = fs.lstatSync(abs);
      if (info.isSymbolicLink()) opts.onError(400, "invalid_skill", "Skill 来源不能包含符号链接。");
      if (info.isDirectory()) { opts.onDir?.(res); visit(abs, res, depth + 1); }
      else if (!info.isFile()) opts.onError(400, "invalid_skill", "Skill 不能包含特殊文件。");
      else if (++files > 512 || info.size > 4 * 1024 * 1024 || (bytes += info.size) > 16 * 1024 * 1024) {
        opts.onError(413, "skill_package_too_large", "Skill 超过文件数量或体积上限。");
      } else opts.onFile?.(abs, res, info);
    }
  };
  visit(dir, "", 0);
}

const verifyDirectory = (dir: string) => walkSkillTree(dir, { checkRoot: true, onError: (s, c, m) => { throw fail(s, c, m); } });

type StageResult = { directory: string; commit?: string };
type SourceApi = Pick<typeof officialSkills, "resolveSource" | "installSkills">;
interface StageModules { fs: typeof import("node:fs"); path: typeof import("node:path"); childProcess: Pick<typeof import("node:child_process"), "execFileSync"> }

// Self-contained (no inner named functions!) so installRemote can serialize it under tsx.
async function installWithApi(
  api: SourceApi, spec: SkillSourceSpec, work: string, validate: (dir: string) => Promise<void>, modules: StageModules,
): Promise<StageResult> {
  const { fs, path, childProcess } = modules;
  const settings = { scope: "project" as const, mode: "copy" as const, lockfile: false, telemetry: false, duplicates: "error" as const, symlinks: "reject" as const };
  const handle = await api.resolveSource(spec.input, {
    cwd: work, fullDepth: spec.kind === "git", includeInternal: true, ...(spec.ref ? { ref: spec.ref } : {}), config: settings,
  });
  try {
    const selectedPath = spec.subpath ?? handle.source.subpath;
    let choices = [...handle.skills];
    if (selectedPath) choices = choices.filter((s) => s.path === selectedPath);
    if (spec.skill && (spec.ref || handle.source.ref !== spec.skill)) choices = choices.filter((s) => s.name === spec.skill);
    if (choices.length !== 1) throw Object.assign(new Error(choices.length ? "请选择仓库内一个明确的 Skill。" : "没有找到所选 Skill。"), { status: 400, code: choices.length ? "skill_selection_required" : "invalid_skill" });
    const sel = choices[0]!;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(sel.name) || sel.duplicates?.length) throw Object.assign(new Error("Skill 名称无效或在来源中重复。"), { status: 400, code: "invalid_skill" });
    const rel = sel.path ?? ".";
    if (rel !== "." && (path.posix.isAbsolute(rel) || rel.includes("\\") || rel.split("/").some((p) => !p || p === ".." || p === "."))) {
      throw Object.assign(new Error("Skill 来源路径无效。"), { status: 400, code: "invalid_skill" });
    }
    let rawRoot = handle.source.url;
    if (spec.kind === "git") {
      if (!/^[a-f0-9]{40,64}$/i.test(handle.source.commit ?? "")) throw Object.assign(new Error("Skill 来源未返回可验证的 Git 版本。"), { status: 502, code: "skill_source_unavailable" });
      const tmp = path.join(work, "tmp");
      const cands = fs.readdirSync(tmp, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink() && fs.existsSync(path.join(tmp, e.name, ".git")));
      if (cands.length !== 1) throw Object.assign(new Error("无法验证 Skill 来源目录。"), { status: 502, code: "skill_source_unavailable" });
      rawRoot = path.join(tmp, cands[0]!.name);
      const out = childProcess.execFileSync("git", ["-C", rawRoot, "ls-files", "--stage", "-z"], { encoding: "utf8", env: process.env, maxBuffer: 8 * 1024 * 1024, timeout: 10_000 });
      const prefix = rel === "." ? "" : rel + "/";
      if (out.split("\0").some((e) => e.startsWith("160000 ") && (prefix === "" || e.slice(e.indexOf("\t") + 1).startsWith(prefix)))) {
        throw Object.assign(new Error("Skill 包含未安装的 Git 子模块，请使用完整的普通目录资源。"), { status: 400, code: "invalid_skill" });
      }
    }
    let cur = rawRoot;
    for (const part of rel === "." ? [] : rel.split("/")) {
      cur = path.join(cur, part);
      const info = fs.lstatSync(cur);
      if (!info.isDirectory() || info.isSymbolicLink()) throw Object.assign(new Error("Skill 来源不能经过符号链接。"), { status: 400, code: "invalid_skill" });
    }
    await validate(cur);
    const result = await api.installSkills(handle, { ...settings, cwd: work, skills: [sel.name], agents: ["universal"], config: settings });
    if (result.failed.length || result.skipped.length || result.installed.length !== 1) throw Object.assign(new Error("官方 Skill 安装未完整完成。"), { status: 502, code: "skill_install_failed" });
    const inst = result.installed[0]!, expected = path.join(work, ".agents", "skills", sel.name);
    if (inst.agent !== "universal" || inst.scope !== "project" || inst.mode !== "copy" || path.resolve(inst.path) !== expected) {
      throw Object.assign(new Error("官方 Skill 安装位置无效。"), { status: 502, code: "skill_install_failed" });
    }
    return { directory: expected, ...(handle.source.commit ? { commit: handle.source.commit } : {}) };
  } finally { await handle.dispose(); }
}

function sourceError(err: unknown, remote: boolean): SkillSourceError {
  if (err instanceof SkillSourceError) return err;
  const code = (err as { code?: unknown })?.code;
  if (typeof code === "string" && (code.startsWith("skill_") || code === "invalid_skill")) {
    return fail(Number((err as { status?: unknown }).status) || 400, code, (err as Error).message);
  }
  if (code === "SKILLS_LOCAL_PATH_NOT_FOUND" || code === "ENOENT") {
    return fail(404, "skill_source_not_found", "Skill 来源或资源不存在。");
  }
  if (typeof code === "string" && BAD_API.has(code)) return fail(400, "invalid_skill", "Skill 来源、名称或资源无效。");
  return fail(502, remote ? "skill_source_unavailable" : "skill_install_failed",
    remote ? "无法获取 Git Skill 来源，请检查地址、版本和网络。" : "官方 Skill 安装未完成。");
}

function remoteEnv(work: string): NodeJS.ProcessEnv {
  for (const d of ["tmp", "home", "hooks", "templates", "xdg-config", "xdg-cache", "xdg-state"]) {
    fs.mkdirSync(path.join(work, d), { mode: 0o700 });
  }
  const cfgPath = path.join(work, "gitconfig"), home = path.join(work, "home"), tmp = path.join(work, "tmp");
  fs.writeFileSync(cfgPath, "", { mode: 0o600, flag: "wx" });
  const env = buildCleanEnv(process.env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_CONFIG_HOME: path.join(work, "xdg-config"), XDG_CACHE_HOME: path.join(work, "xdg-cache"),
    XDG_STATE_HOME: path.join(work, "xdg-state"), GIT_CONFIG_GLOBAL: cfgPath,
    GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1",
  });
  const gitCfg = [
    ["core.hooksPath", path.join(work, "hooks")], ["submodule.active", `kulo-${randomBytes(20).toString("hex")}`],
    ["protocol.file.allow", "never"], ["protocol.ext.allow", "never"],
    ["init.templateDir", path.join(work, "templates")], ["core.fsmonitor", "false"],
  ];
  env.GIT_CONFIG_COUNT = String(gitCfg.length);
  gitCfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}

async function installRemote(
  spec: SkillSourceSpec, work: string, validate: (dir: string) => Promise<void>, opts: InstallSkillSourceOptions,
): Promise<StageResult> {
  const apiUrl = pathToFileURL(createRequire(import.meta.url).resolve("skills")).href;
  const nonce = randomBytes(24).toString("hex");
  const script = `import * as fs from 'node:fs'; import * as path from 'node:path'; import * as childProcess from 'node:child_process';
const owned=process.cwd();
const die=()=>{try{fs.rmSync(owned,{recursive:true,force:true});}finally{
try{if(process.platform==='win32'){const r=process.env.SystemRoot??process.env.WINDIR??process.env.windir;
childProcess.execFileSync(r?path.join(r,'System32','taskkill.exe'):'taskkill.exe',['/PID',String(process.pid),'/T','/F'],{stdio:'ignore',windowsHide:true,timeout:5000});}
else process.kill(-process.pid,'SIGKILL');}finally{process.exit(1);}}};
process.once('disconnect',die);if(!process.connected)die();
let t='';for await(const c of process.stdin){t+=c;if(t.length>32768)throw new Error('Invalid input');}
const p=JSON.parse(t);if(fs.realpathSync(p.work)!==owned)throw new Error('Invalid working directory');
const report=m=>{if(!process.connected)return die();process.send(m,e=>{if(e||!process.connected)return die();process.removeListener('disconnect',die);process.disconnect();});};
const api=await import(p.apiUrl);
const validate=async dir=>{const ok=new Promise((res,rej)=>process.once('message',m=>m?.nonce===p.nonce&&m?.type==='approved'?res():rej(new Error('Validation refused'))));
process.send({type:'validate',nonce:p.nonce,directory:dir},e=>{if(e)die();});await ok;};
try{report({type:'done',nonce:p.nonce,result:await(${installWithApi.toString()})(api,p.spec,p.work,validate,{fs,path,childProcess})});}
catch(e){report({type:'error',nonce:p.nonce,code:typeof e?.code==='string'?e.code:'',status:typeof e?.status==='number'?e.status:502});}`;

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: work, env: remoteEnv(work), shell: false, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    let settled = false, result: StageResult | undefined, failure: unknown, diagBytes = 0;
    const finish = () => {
      if (settled) return;
      settled = true; clearTimeout(timer); opts.signal?.removeEventListener("abort", abort);
      if (failure) reject(failure); else if (result) resolve(result);
      else reject(fail(502, "skill_source_unavailable", "官方 Skill 来源进程未返回有效结果。"));
    };
    const stop = (err: unknown) => {
      if (settled || failure) return;
      failure = err; if (child.pid) void killProcessTree(child.pid).catch(() => child.kill("SIGKILL"));
    };
    const abort = () => stop(fail(409, "skill_source_cancelled", "Skill 来源处理已取消。"));
    const timer = setTimeout(() => stop(fail(504, "skill_source_timeout", "Skill 来源处理超时。")), opts.timeoutMs ?? 60_000);
    timer.unref(); opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) abort();
    for (const s of [child.stdout!, child.stderr!]) {
      s.on("data", (d: Buffer) => { if ((diagBytes += d.length) > 1024 * 1024) stop(fail(502, "skill_source_unavailable", "Skill 来源进程输出超过上限。")); });
    }
    child.stdin!.on("error", () => {});
    child.on("error", () => { failure = fail(502, "skill_source_unavailable", "无法启动官方 Skill 来源处理进程。"); finish(); });
    child.on("message", (msg: unknown) => {
      const m = msg && typeof msg === "object"
        ? msg as { nonce?: unknown; type?: unknown; directory?: unknown; result?: StageResult; code?: string; status?: number } : undefined;
      if (!m || m.nonce !== nonce || settled || failure) return stop(fail(502, "skill_source_unavailable", "Skill 来源进程返回无效消息。"));
      if (m.type === "validate" && typeof m.directory === "string") {
        const tmpRoot = path.join(work, "tmp");
        if (m.directory === tmpRoot || !isContained(tmpRoot, m.directory)) return stop(fail(400, "invalid_skill", "Skill 来源目录越界。"));
        void validate(m.directory).then(() => { if (!failure && child.connected) child.send({ type: "approved", nonce }); }, stop);
      } else if (m.type === "done" && m.result && typeof m.result.directory === "string" && isCommitHex(m.result.commit)) result = m.result;
      else if (m.type === "error") failure = sourceError(Object.assign(new Error("官方 Skill 来源处理失败。"), { code: m.code, status: m.status }), true);
      else stop(fail(502, "skill_source_unavailable", "Skill 来源进程返回无效结果。"));
    });
    child.once("close", finish);
    child.stdin!.end(JSON.stringify({ apiUrl, nonce, spec, work }));
  });
}

/** Prepare one skill through Vercel's public API; Kulo remains the owner of the resulting snapshot. */
export async function installSkillSource(
  spec: SkillSourceSpec, opts: InstallSkillSourceOptions,
): Promise<StageResult & { dispose(): Promise<void> }> {
  opts.signal?.throwIfAborted();
  const timeout = opts.timeoutMs ?? 60_000;
  if (!safeInt(timeout, 1, 300_000)) invalid("Skill 来源超时设置无效。");
  const work = fs.mkdtempSync(path.join(opts.stagingDir, "official-"));
  fs.chmodSync(work, 0o700);
  let project: Awaited<ReturnType<NonNullable<InstallSkillSourceOptions["resolveLocalSource"]>>> | undefined, disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try { if (project) await project.dispose(); } finally { fs.rmSync(work, { recursive: true, force: true }); }
  };
  try {
    let resolved = spec;
    if (spec.kind === "local" && spec.locator.startsWith("project://")) {
      if (!opts.resolveLocalSource) throw fail(400, "skill_project_source_unavailable", "当前没有可用的项目 Skill 导入通道。");
      project = await opts.resolveLocalSource(spec.locator);
      resolved = { ...spec, input: project.directory };
    }
    if (resolved.kind === "local") verifyDirectory(resolved.input);
    const validate = async (dir: string) => { verifyDirectory(dir); await opts.validateDirectory?.(dir); };
    const result = resolved.kind === "local"
      ? await installWithApi(opts.localApi ?? officialSkills, resolved, work, validate, { fs, path, childProcess: { execFileSync } })
      : await installRemote(resolved, work, validate, opts);
    const rel = path.relative(path.join(work, ".agents", "skills"), result.directory);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) throw fail(502, "skill_install_failed", "官方 Skill 安装位置越界。");
    await validate(result.directory);
    return { ...result, dispose };
  } catch (err) {
    await dispose();
    const code = (err as { code?: unknown })?.code;
    if (typeof code !== "string" || !(code.startsWith("SKILLS_") || code.startsWith("skill_") || code === "invalid_skill")) throw err;
    throw sourceError(err, spec.kind === "git");
  }
}
