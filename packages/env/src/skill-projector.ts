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
  /^(?:\.env(?:\..+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.ssh|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials?(?:\.[^.]+)?|secrets?(?:\.[^.]+)?|tokens?(?:\.[^.]+)?|auth\.json|.*\.(?:key|pem|p12|pfx|env|db|sqlite3?|cookies))$/i;
const BUNDLE_MARKER = ".kulo-bundle-complete";
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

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

function readNoFollowBytes(filePath: string): Buffer {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`Skill entry is not a regular file: ${filePath}`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function scanSkillSource(skill: SkillBundleSource): ScannedSkill {
  assertValidSkillId(skill.id);
  const canonSource = assertSafeSourceDir(skill.sourceDir);
  const files: ScannedFile[] = [];

  const walk = (absDir: string, relDir: string) => {
    const entries = fs.readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of entries) {
      if (name === ".." || name === "." || IGNORED_NAMES.has(name) || isSensitiveEntry(name)) continue;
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
        walk(absEntry, relPath);
      } else if (st.isFile()) {
        const bytes = readNoFollowBytes(absEntry);
        files.push({
          relPath,
          bytes,
          executable: (st.mode & 0o111) !== 0,
          fileHash: sha256(bytes),
        });
      }
    }
  };

  walk(canonSource, "");
  if (!files.some((f) => f.relPath === "SKILL.md")) {
    const cleanName = sanitizeSingleLine(skill.name || skill.id, 120);
    const cleanDesc = sanitizeSingleLine(skill.description || cleanName, 400);
    const fallback = Buffer.from(`---\nname: ${JSON.stringify(cleanName)}\ndescription: ${JSON.stringify(cleanDesc)}\n---\n`, "utf8");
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
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function buildDshPatchYaml(skillsDir: string): string {
  const quotedPath = JSON.stringify(skillsDir);
  return [
    "skill-filesystem:",
    "  enabled: true",
    '  plugin: "@deepseek-ai/dsh-skill-filesystem"',
    "  paths:",
    `    - ${quotedPath}`,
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

  const seenIds = new Set<string>();
  const scanned = opts.skills.map((s) => {
    const item = scanSkillSource(s);
    if (seenIds.has(item.skill.id)) throw new Error(`Duplicate skill id: ${item.skill.id}`);
    seenIds.add(item.skill.id);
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
  const markerOk = Boolean(trySync(() => {
    const mst = fs.lstatSync(markerPath);
    return mst.isFile() && !mst.isSymbolicLink();
  }));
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
      for (const f of item.files) {
        writeReadonlyFile(path.join(skillDest, f.relPath), f.bytes, f.executable);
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
    if (!fs.existsSync(dir)) return false;
    let found = false;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.name.startsWith(".") && ent.isDirectory() && SAFE_SKILL_ID_RE.test(ent.name)) {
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
    if (!fs.existsSync(norm)) {
      const base = path.basename(norm);
      if (base !== "skills" && base !== ".agents" && SAFE_SKILL_ID_RE.test(base)) slugs.add(base);
      continue;
    }
    const lst = trySync(() => fs.lstatSync(norm));
    if (!lst || lst.isSymbolicLink() || !fs.statSync(norm).isDirectory()) continue;
    const hasSkillMd = fs.existsSync(path.join(norm, "SKILL.md"));
    const hasAgentsSkills = fs.existsSync(path.join(norm, ".agents", "skills"));
    const hasClaudePlugin = fs.existsSync(path.join(norm, ".claude-plugin", "plugin.json"));
    const hasSkillsDir = fs.existsSync(path.join(norm, "skills"));
    if (hasSkillMd && !hasAgentsSkills && !hasClaudePlugin) {
      const id = path.basename(norm);
      if (!SAFE_SKILL_ID_RE.test(id)) continue;
      rawSources.push({ id, name: id, description: id, sourceDir: norm });
      slugs.add(id);
      continue;
    }
    preProjectedDirs.push(norm);
    if (hasClaudePlugin) claudePluginDirs.push(norm);
    if (opts.kind === "antigravity") agyAddDirs.push(norm);
    const maybeDsh = path.join(norm, "dsh-patch.yml");
    if (!dshPatchPath && fs.existsSync(maybeDsh)) dshPatchPath = maybeDsh;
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
    indexPrompt = projected.indexPrompt;
    for (const id of projected.syncedSkillIds) slugs.add(id);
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
