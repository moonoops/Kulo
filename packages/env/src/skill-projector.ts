import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type * as P from "@kulo/protocol";
import { isSensitiveCredentialFilename } from "./external-agent-acp.js";
import { CTRL_RE, FORBIDDEN, sha256 } from "./external-agent-rpc.js";
import {
  ensurePrivateDir, isWithinCanonicalDir, removeReadonlyTreeSync, safeChmodSync, trySync,
} from "./platform-fs.js";

export interface SkillBundleSource {
  id: string;
  name: string;
  description: string;
  sourceDir: string;
  digest?: string;
}

export interface ProjectedSkillConfig {
  bundleRoot: string;
  claudePluginDirs: string[];
  agyAddDirs: string[];
  nativeSkillDirs: string[];
  dshPatchYaml?: string;
  indexPrompt: string;
  syncedSkillIds: string[];
}

export interface ProjectKuloSkillsOptions {
  stateDir: string;
  kind: P.ExternalAgentKind;
  posture?: P.MainBrainPosture;
  workspaceDir?: string;
  skills: readonly SkillBundleSource[];
}

const SAFE_SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const IGNORED_NAMES = new Set([".git", "node_modules", ".DS_Store", ".gitignore", ".gitattributes", "__pycache__"]);
const EXTRA_SENSITIVE_RE =
  /^(?:\.env(?:\..+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.ssh|\.aws|\.kube|\.gnupg|\.docker|\.pgpass|\.my\.cnf|kubeconfig|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|(?:credentials?|secrets?|tokens?|api[_-]?keys?|passwords?|passwds?|service[_-]?account)(?:[._-][^.]+)?(?:\.[^.]+)?|auth\.json|.*\.(?:key|pem|p8|p12|pfx|jks|keystore|kdbx|env|db|sqlite3?|cookies))$/i;
const BUNDLE_MARKER = ".kulo-bundle-complete";
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_SKILLS_PER_BUNDLE = 64;
const MAX_SKILL_DEPTH = 24;
const MAX_SKILL_ENTRIES = 4096;
const MAX_FILES_PER_SKILL = 512;
const MAX_TOTAL_BUNDLE_FILES = 2048;
const MAX_SKILL_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SKILL_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_BUNDLE_TOTAL_BYTES = 64 * 1024 * 1024;

interface ScannedFile {
  relPath: string;
  bytes: Buffer;
  executable: boolean;
  fileHash: string;
}

interface ScannedSkill {
  skill: SkillBundleSource;
  canonSource: string;
  files: ScannedFile[];
  treeDigest: string;
}

function assertValidSkillId(id: string): void {
  if (typeof id !== "string" || !SAFE_SKILL_ID_RE.test(id) || id.includes("..") || FORBIDDEN.has(id) || CTRL_RE.test(id)) {
    throw new Error(`Invalid skill id: ${String(id)}`);
  }
}

function isSensitiveEntry(name: string): boolean {
  return !name || isSensitiveCredentialFilename(name) || EXTRA_SENSITIVE_RE.test(name);
}

function assertSafeSourceDir(rawDir: string): string {
  if (typeof rawDir !== "string" || !rawDir.trim() || rawDir.includes("\0") || CTRL_RE.test(rawDir)) {
    throw new Error("Invalid skill source directory");
  }
  if (rawDir.split(/[\\/]/).includes("..")) {
    throw new Error(`Skill source path must not contain '..': ${rawDir}`);
  }
  const resolved = path.resolve(rawDir);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Skill source directory must be a real non-symlink directory: ${rawDir}`);
  }
  return fs.realpathSync(resolved);
}

function readNoFollowBytes(filePath: string, maxBytes: number): Buffer {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`Skill entry is not a regular file: ${filePath}`);
    if (st.nlink > 1) throw new Error(`Skill entry must not be a hardlink: ${filePath}`);
    if (st.size > maxBytes) throw new Error(`Skill file exceeds maximum size limit: ${filePath}`);
    const bytes = fs.readFileSync(fd);
    if (bytes.length > maxBytes) throw new Error(`Skill file exceeds maximum size limit: ${filePath}`);
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function scanSkillSource(skill: SkillBundleSource): ScannedSkill {
  assertValidSkillId(skill.id);
  const canonSource = assertSafeSourceDir(skill.sourceDir);
  const files: ScannedFile[] = [];
  let entriesScanned = 0;
  let skillBytes = 0;

  const walk = (absDir: string, relDir: string, depth: number) => {
    if (depth > MAX_SKILL_DEPTH) {
      throw new Error(`Skill directory depth exceeds limit (${MAX_SKILL_DEPTH}): ${skill.id}`);
    }
    const entries = fs.readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of entries) {
      if (++entriesScanned > MAX_SKILL_ENTRIES) {
        throw new Error(`Skill entry count exceeds limit (${MAX_SKILL_ENTRIES}): ${skill.id}`);
      }
      if (!name || name === ".." || name === "." || IGNORED_NAMES.has(name) || isSensitiveEntry(name)) continue;
      if (name.includes("/") || name.includes("\\") || CTRL_RE.test(name) || FORBIDDEN.has(name)) {
        throw new Error(`Invalid skill entry name: ${name}`);
      }
      const absEntry = path.join(absDir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;
      const st = fs.lstatSync(absEntry);
      if (st.isSymbolicLink()) {
        const target = trySync(() => fs.realpathSync(absEntry));
        if (!target || !isWithinCanonicalDir(target, canonSource)) {
          throw new Error(`Skill symlink escapes source directory: ${relPath}`);
        }
        throw new Error(`Skill source directory must not contain symbolic links: ${relPath}`);
      }
      if (st.isDirectory()) {
        const canonChild = fs.realpathSync(absEntry);
        if (!isWithinCanonicalDir(canonChild, canonSource)) {
          throw new Error(`Skill directory escapes source root: ${relPath}`);
        }
        walk(absEntry, relPath, depth + 1);
      } else if (st.isFile()) {
        if (st.nlink > 1) {
          throw new Error(`Skill entry must not be a hardlink: ${relPath}`);
        }
        if (files.length >= MAX_FILES_PER_SKILL) {
          throw new Error(`Skill exceeds maximum file count (${MAX_FILES_PER_SKILL}): ${skill.id}`);
        }
        if (st.size > MAX_SKILL_FILE_BYTES) {
          throw new Error(`Skill file exceeds maximum size (${MAX_SKILL_FILE_BYTES} bytes): ${relPath}`);
        }
        const bytes = readNoFollowBytes(absEntry, MAX_SKILL_FILE_BYTES);
        skillBytes += bytes.length;
        if (skillBytes > MAX_SKILL_TOTAL_BYTES) {
          throw new Error(`Skill exceeds maximum total size (${MAX_SKILL_TOTAL_BYTES} bytes): ${skill.id}`);
        }
        files.push({
          relPath,
          bytes,
          executable: (st.mode & 0o111) !== 0,
          fileHash: sha256(bytes),
        });
      } else {
        throw new Error(`Skill entry is not a regular file or directory: ${relPath}`);
      }
    }
  };

  walk(canonSource, "", 0);
  if (!files.some((f) => f.relPath === "SKILL.md")) {
    const cleanName = sanitizeSingleLine(typeof skill.name === "string" && skill.name ? skill.name : skill.id, 120);
    const cleanDesc = sanitizeSingleLine(typeof skill.description === "string" && skill.description ? skill.description : cleanName, 400);
    const fallback = Buffer.from(`---\nname: ${yamlDoubleQuote(cleanName)}\ndescription: ${yamlDoubleQuote(cleanDesc)}\n---\n`, "utf8");
    if (files.length >= MAX_FILES_PER_SKILL || skillBytes + fallback.length > MAX_SKILL_TOTAL_BYTES) {
      throw new Error(`Skill exceeds maximum bounds with manifest: ${skill.id}`);
    }
    files.unshift({ relPath: "SKILL.md", bytes: fallback, executable: false, fileHash: sha256(fallback) });
  }

  const treeDigest = sha256(
    JSON.stringify({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      digest: skill.digest ?? null,
      files: files.map((f) => [f.relPath, f.fileHash, f.executable]),
    }),
  );
  return { skill, canonSource, files, treeDigest };
}

function sanitizeSingleLine(value: string, maxLen: number): string {
  return value
    .replace(/[\x00-\x1f\x7f\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function yamlDoubleQuote(value: string): string {
  return JSON.stringify(value)
    .replace(/\u0085/g, "\\u0085")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildDshPatchYaml(skillsDir: string): string {
  const quotedPath = yamlDoubleQuote(skillsDir);
  return [
    "- id: skill-filesystem",
    "  disabled: false",
    "  config:",
    "    includeDefaultRoots: false",
    "    watch: false",
    "    customSkillDirs:",
    `      - ${quotedPath}`,
    "",
  ].join("\n");
}

function buildIndexPrompt(skills: readonly SkillBundleSource[]): string {
  if (!skills.length) return "";
  return [
    "Available Kulo Skills:",
    ...skills.map((s) => `- ${s.id}: ${sanitizeSingleLine(s.description || s.name || s.id, 240)}`),
  ].join("\n");
}

function writeReadonlyFile(filePath: string, content: Buffer | string, executable = false): void {
  ensurePrivateDir(path.dirname(filePath));
  const mode = executable ? 0o500 : 0o400;
  fs.writeFileSync(filePath, content, { flag: "wx", mode });
  safeChmodSync(filePath, mode);
}

function layoutForKind(
  kind: P.ExternalAgentKind,
  bundleDir: string,
): { skillsSubdir: string; claudePluginDirs: string[]; agyAddDirs: string[]; nativeSkillDirs: string[]; dshPatchYaml?: string } {
  if (kind === "claude-code") {
    const skillsSubdir = "skills";
    return {
      skillsSubdir,
      claudePluginDirs: [bundleDir],
      agyAddDirs: [],
      nativeSkillDirs: [path.join(bundleDir, skillsSubdir)],
    };
  }
  const skillsSubdir = path.join(".agents", "skills");
  const nativeDir = path.join(bundleDir, skillsSubdir);
  return {
    skillsSubdir,
    claudePluginDirs: [],
    agyAddDirs: kind === "antigravity" ? [bundleDir] : [],
    nativeSkillDirs: [nativeDir],
    ...(kind === "dsh" ? { dshPatchYaml: buildDshPatchYaml(nativeDir) } : {}),
  };
}

/** Projects verified read-only Kulo skill bundles into per-agent native layouts under stateDir. */
export function projectKuloSkillsForAgent(opts: ProjectKuloSkillsOptions): ProjectedSkillConfig {
  if (typeof opts.stateDir !== "string" || !opts.stateDir.trim() || opts.stateDir.includes("\0") || CTRL_RE.test(opts.stateDir) || opts.stateDir.split(/[\\/]/).includes("..")) {
    throw new Error("Invalid skill bundle stateDir");
  }
  const bundlesRoot = ensurePrivateDir(path.join(path.resolve(opts.stateDir), "skill-bundles"));
  if (!opts.skills.length) {
    return {
      bundleRoot: bundlesRoot,
      claudePluginDirs: [],
      agyAddDirs: [],
      nativeSkillDirs: [],
      indexPrompt: "",
      syncedSkillIds: [],
    };
  }
  if (opts.skills.length > MAX_SKILLS_PER_BUNDLE) {
    throw new Error(`Too many skills in bundle (${opts.skills.length} > ${MAX_SKILLS_PER_BUNDLE})`);
  }

  const seenIds = new Set<string>();
  let totalFiles = 0;
  let totalBytes = 0;
  const scanned = opts.skills.map((s) => {
    const item = scanSkillSource(s);
    const idKey = item.skill.id.toLowerCase();
    if (seenIds.has(idKey)) throw new Error(`Duplicate skill id: ${item.skill.id}`);
    seenIds.add(idKey);
    totalFiles += item.files.length;
    totalBytes += item.files.reduce((sum, f) => sum + f.bytes.length, 0);
    if (totalFiles > MAX_TOTAL_BUNDLE_FILES || totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
      throw new Error("Projected skill bundle exceeds file count or size limit");
    }
    return item;
  }).sort((a, b) => (a.skill.id < b.skill.id ? -1 : a.skill.id > b.skill.id ? 1 : 0));

  const bundleHash = sha256(
    JSON.stringify({
      version: 1,
      kind: opts.kind,
      posture: opts.posture ?? null,
      workspaceDir: opts.workspaceDir ? path.resolve(opts.workspaceDir) : null,
      skills: scanned.map((s) => [s.skill.id, s.treeDigest]),
    }),
  ).slice(0, 32);

  const bundleDir = path.join(bundlesRoot, bundleHash);
  const layout = layoutForKind(opts.kind, bundleDir);
  const markerPath = path.join(bundleDir, BUNDLE_MARKER);
  const syncedSkills = scanned.map((s) => s.skill);
  const syncedSkillIds = syncedSkills.map((s) => s.id);
  const indexPrompt = buildIndexPrompt(syncedSkills);

  const existing = trySync(() => fs.lstatSync(bundleDir));
  const markerOk = Boolean(trySync(() => readNoFollowBytes(markerPath, 128).toString("utf8").trim() === bundleHash));
  if (existing && !existing.isSymbolicLink() && existing.isDirectory() && markerOk) {
    return {
      bundleRoot: bundleDir,
      claudePluginDirs: layout.claudePluginDirs,
      agyAddDirs: layout.agyAddDirs,
      nativeSkillDirs: layout.nativeSkillDirs,
      ...(layout.dshPatchYaml ? { dshPatchYaml: layout.dshPatchYaml } : {}),
      indexPrompt,
      syncedSkillIds,
    };
  }
  if (existing) removeReadonlyTreeSync(bundleDir);

  const stageDir = path.join(bundlesRoot, `.tmp-${bundleHash}-${randomBytes(6).toString("hex")}`);
  ensurePrivateDir(stageDir);
  try {
    const skillsBase = path.join(stageDir, layout.skillsSubdir);
    fs.mkdirSync(skillsBase, { recursive: true, mode: 0o700 });
    for (const item of scanned) {
      const skillDest = path.join(skillsBase, item.skill.id);
      fs.mkdirSync(skillDest, { recursive: true, mode: 0o700 });
      const canonSkillDest = path.resolve(skillDest);
      for (const f of item.files) {
        const destFile = path.resolve(skillDest, f.relPath);
        if (!isWithinCanonicalDir(destFile, canonSkillDest)) {
          throw new Error(`Skill destination escapes bundle directory: ${f.relPath}`);
        }
        writeReadonlyFile(destFile, f.bytes, f.executable);
      }
    }
    if (opts.kind === "claude-code") {
      const manifest = {
        name: "kulo-skills",
        version: "1.0.0",
        description: "Kulo projected skill bundle",
        skills: "./skills",
      };
      writeReadonlyFile(path.join(stageDir, ".claude-plugin", "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    }
    if (layout.dshPatchYaml) {
      writeReadonlyFile(path.join(stageDir, "dsh-patch.yml"), layout.dshPatchYaml);
    }
    writeReadonlyFile(path.join(stageDir, BUNDLE_MARKER), `${bundleHash}\n`);
    try {
      fs.renameSync(stageDir, bundleDir);
    } catch (renameErr) {
      const winner = trySync(() => fs.lstatSync(markerPath));
      if (winner?.isFile() && !winner.isSymbolicLink()) removeReadonlyTreeSync(stageDir);
      else throw renameErr;
    }
  } catch (err) {
    removeReadonlyTreeSync(stageDir);
    throw err;
  }

  return {
    bundleRoot: bundleDir,
    claudePluginDirs: layout.claudePluginDirs,
    agyAddDirs: layout.agyAddDirs,
    nativeSkillDirs: layout.nativeSkillDirs,
    ...(layout.dshPatchYaml ? { dshPatchYaml: layout.dshPatchYaml } : {}),
    indexPrompt,
    syncedSkillIds,
  };
}

export interface AgentSkillLaunchConfig {
  bundleDirs: string[];
  claudePluginDirs: string[];
  agyAddDirs: string[];
  nativeSkillDirs: string[];
  dshPatchPath?: string;
  indexPrompt: string;
  slugs: Set<string>;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const SHA256_DIR_RE = /^[a-f0-9]{64}$/i;

function isRegularNoSymlink(target: string, type: "dir" | "file"): boolean {
  const st = trySync(() => fs.lstatSync(target));
  if (!st || st.isSymbolicLink()) return false;
  return type === "dir" ? st.isDirectory() : st.isFile() && st.nlink <= 1;
}

function readPrefixNoFollowUtf8(filePath: string, maxBytes: number): string | undefined {
  const fd = trySync(() => fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK));
  if (fd === undefined) return undefined;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) return undefined;
    const buf = Buffer.allocUnsafe(Math.min(maxBytes, st.size));
    const bytesRead = buf.length > 0 ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    trySync(() => fs.closeSync(fd));
  }
}

/** Resolves a canonical skill slug from `SKILL.md` YAML frontmatter `name`, or parent dir for SHA-256 package dirs. */
export function resolveSkillSlugFromDir(dir: string): string | undefined {
  const mdPath = path.join(dir, "SKILL.md");
  if (isRegularNoSymlink(mdPath, "file")) {
    const head = readPrefixNoFollowUtf8(mdPath, 4096);
    const fm = head?.match(FRONTMATTER_RE)?.[1];
    const rawName = fm?.match(/^name\s*:\s*(.+)$/m)?.[1]?.trim();
    if (rawName) {
      const unquoted = (
        (rawName.startsWith('"') && rawName.endsWith('"')) || (rawName.startsWith("'") && rawName.endsWith("'"))
          ? rawName.slice(1, -1)
          : rawName
      ).trim();
      if (
        SAFE_SKILL_ID_RE.test(unquoted) &&
        !FORBIDDEN.has(unquoted) &&
        unquoted !== "skills" &&
        unquoted !== ".agents" &&
        unquoted !== "packages"
      ) {
        return unquoted;
      }
    }
  }
  const base = path.basename(dir);
  const candidate = SHA256_DIR_RE.test(base) ? path.basename(path.dirname(dir)) : base;
  if (!SAFE_SKILL_ID_RE.test(candidate) || FORBIDDEN.has(candidate)) return undefined;
  if (candidate === "skills" || candidate === ".agents" || (SHA256_DIR_RE.test(base) && candidate === "packages")) {
    return undefined;
  }
  return candidate;
}

/** Resolves a mix of pre-projected skill bundle paths and raw skill directories into agent-specific launch inputs. */
export function prepareAgentSkillLaunch(opts: {
  stateDir: string;
  kind: P.ExternalAgentKind;
  posture?: P.MainBrainPosture;
  workspaceDir?: string;
  skillBundlePaths?: readonly string[];
}): AgentSkillLaunchConfig {
  const preProjectedDirs: string[] = [];
  const nativeSkillDirs: string[] = [];
  const claudePluginDirs: string[] = [];
  const agyAddDirs: string[] = [];
  const rawSources: SkillBundleSource[] = [];
  const slugs = new Set<string>();
  const seen = new Set<string>();
  let dshPatchPath: string | undefined;

  const collectSlugs = (dir: string): boolean => {
    if (!isRegularNoSymlink(dir, "dir")) return false;
    let found = false;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.name.startsWith(".") && !ent.isSymbolicLink() && ent.isDirectory() && SAFE_SKILL_ID_RE.test(ent.name)) {
        slugs.add(ent.name);
        found = true;
      }
    }
    return found;
  };

  for (const raw of opts.skillBundlePaths ?? []) {
    if (typeof raw !== "string" || !raw || CTRL_RE.test(raw) || !path.isAbsolute(raw) || raw.split(/[\\/]/).includes("..")) continue;
    const norm = path.resolve(raw);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const lst = trySync(() => fs.lstatSync(norm));
    if (!lst) {
      const base = path.basename(norm);
      if (base !== "skills" && base !== ".agents" && SAFE_SKILL_ID_RE.test(base)) slugs.add(base);
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
    const hasSkillMd = isRegularNoSymlink(path.join(norm, "SKILL.md"), "file");
    const hasAgentsSkills = isRegularNoSymlink(path.join(norm, ".agents"), "dir") && isRegularNoSymlink(path.join(norm, ".agents", "skills"), "dir");
    const hasClaudePlugin = isRegularNoSymlink(path.join(norm, ".claude-plugin"), "dir") && isRegularNoSymlink(path.join(norm, ".claude-plugin", "plugin.json"), "file");
    const hasSkillsDir = isRegularNoSymlink(path.join(norm, "skills"), "dir");
    if (hasSkillMd && !hasAgentsSkills && !hasClaudePlugin) {
      const id = resolveSkillSlugFromDir(norm);
      if (!id || !SAFE_SKILL_ID_RE.test(id)) continue;
      rawSources.push({ id, name: id, description: id, sourceDir: norm });
      slugs.add(id);
      continue;
    }
    preProjectedDirs.push(norm);
    if (hasClaudePlugin) claudePluginDirs.push(norm);
    if (opts.kind === "antigravity") agyAddDirs.push(norm);
    const maybeDsh = path.join(norm, "dsh-patch.yml");
    if (!dshPatchPath && isRegularNoSymlink(maybeDsh, "file")) dshPatchPath = maybeDsh;
    let nested = false;
    if (hasAgentsSkills) {
      const d = path.join(norm, ".agents", "skills");
      nativeSkillDirs.push(d);
      if (collectSlugs(d)) nested = true;
    }
    if (hasSkillsDir) {
      const d = path.join(norm, "skills");
      nativeSkillDirs.push(d);
      if (collectSlugs(d)) nested = true;
    }
    if (!nested && (path.basename(norm) === "skills" || path.basename(norm) === ".agents")) {
      nativeSkillDirs.push(norm);
      collectSlugs(norm);
    }
  }

  let indexPrompt = "";
  if (rawSources.length) {
    const projected = projectKuloSkillsForAgent({
      stateDir: opts.stateDir, kind: opts.kind, posture: opts.posture,
      workspaceDir: opts.workspaceDir, skills: rawSources,
    });
    preProjectedDirs.push(projected.bundleRoot);
    claudePluginDirs.push(...projected.claudePluginDirs);
    agyAddDirs.push(...projected.agyAddDirs);
    nativeSkillDirs.push(...projected.nativeSkillDirs);
    if (!dshPatchPath && projected.dshPatchYaml) dshPatchPath = path.join(projected.bundleRoot, "dsh-patch.yml");
    const rawLinesById = new Map<string, string>();
    for (const line of projected.indexPrompt ? projected.indexPrompt.split("\n").slice(1) : []) {
      const m = /^- ([^:\s]+)/.exec(line);
      if (m) rawLinesById.set(m[1]!, line);
    }
    for (const id of projected.syncedSkillIds) slugs.add(id);
    if (slugs.size) {
      indexPrompt = `Available Kulo Skills:\n${[...slugs].map((s) => rawLinesById.get(s) ?? `- ${s}`).join("\n")}`;
    }
  } else if (slugs.size) {
    indexPrompt = `Available Kulo Skills:\n${[...slugs].map((s) => `- ${s}`).join("\n")}`;
  }

  return {
    bundleDirs: [...new Set(preProjectedDirs)],
    claudePluginDirs: [...new Set(claudePluginDirs)],
    agyAddDirs: [...new Set(agyAddDirs)],
    nativeSkillDirs: [...new Set(nativeSkillDirs)],
    ...(dshPatchPath ? { dshPatchPath } : {}),
    indexPrompt,
    slugs,
  };
}

export function workerExtraArgsForSkillLaunch(
  kind: P.ExternalAgentKind,
  skillCfg: AgentSkillLaunchConfig | undefined,
): string[] | undefined {
  if (!skillCfg) return undefined;
  if (kind === "claude-code") return skillCfg.claudePluginDirs.flatMap((d) => ["--plugin-dir", d]);
  if (kind === "antigravity") return skillCfg.agyAddDirs.flatMap((d) => ["--add-dir", d]);
  if (kind === "dsh" && skillCfg.dshPatchPath) return ["--patch", skillCfg.dshPatchPath];
  if (kind === "pi" && skillCfg.nativeSkillDirs.length) return skillCfg.nativeSkillDirs.flatMap((d) => ["--skill", d]);
  return undefined;
}
