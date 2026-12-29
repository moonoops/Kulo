import { constants, promises as fs } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { isHex64, isRegularDir, isRegularFile, sha256, walkRegularTree } from "./capability-helpers.js";
import { asRecord } from "./core/validation.js";

const packages = new Set(["cli", "desktop", "env", "hub", "protocol", "recovery", "web"]);
const rootFiles = new Set(["package.json", "pnpm-workspace.yaml", "tsconfig.base.json"]);
const lock = "pnpm-lock.yaml";
const fail = (): never => { throw new Error("无法核实 Kulo 构建输入。"); };

// Same versioned selection at packaging and inspection. No git, ignored-file
// rules, project discovery, user repositories, credentials or generated files.
function selected(rel: string, dir = false) {
  if (rel.split("/").some(s => s.startsWith(".") || ["node_modules", "dist", "coverage", "output", "tests", "__tests__"].includes(s))) return false;
  if (!rel.includes("/")) return dir ? rel === "packages" : rootFiles.has(rel);
  const [base, pkg, area, ...rest] = rel.split("/");
  if (base !== "packages" || !pkg || !packages.has(pkg)) return false;
  if (!area) return dir;
  if (!dir && !rest.length) return area === "package.json" || area === "tsconfig.json"
    || (pkg === "web" && (area === "vite.config.ts" || area === "index.html"));
  if (area === "src") return dir || (/\.(?:[cm]?[jt]sx?|css|html)$/.test(rel) && !/\.(?:spec|test)\.[^.]+$/.test(rel));
  if (pkg === "desktop" && area === "scripts") return dir || rel.endsWith(".mjs");
  if ((pkg === "env" || pkg === "hub") && area === "native") return dir ? !rest.length : rest.length === 1 && /\.(?:c|h|swift|ps1)$/.test(rel);
  if (pkg === "hub" && area === "skills") return dir || ["SKILL.md", "presets.json"].includes(rest.at(-1)!);
  return false;
}

export function buildInputDigests(files: Readonly<Record<string, string>>) {
  for (const key of ["package.json", "packages/hub/package.json", "packages/hub/src/index.ts", lock]) {
    if (!isHex64(files[key])) fail();
  }
  const keys = Object.keys(files).filter(k => selected(k)).sort();
  return { formatVersion: 1, sourceInputsHash: sha256(JSON.stringify(keys.map(k => [k, files[k]]))),
    dependencyLockHash: files[lock]!, fileCount: keys.length };
}

export async function checkedBytes(root: string, rel: string, limit: number) {
  const file = join(root, rel);
  if (await fs.realpath(file) !== file) fail();
  const st = await fs.lstat(file);
  if (!isRegularFile(st) || st.nlink !== 1 || st.size > limit) fail();
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await handle.stat();
    if (!isRegularFile(current) || current.dev !== st.dev || current.ino !== st.ino || current.size !== st.size || current.nlink !== 1) fail();
    const bytes = await handle.readFile();
    if (bytes.length !== st.size || (await handle.stat()).mtimeMs !== st.mtimeMs) fail();
    return bytes;
  } finally { await handle.close(); }
}

// Only a host-supplied Kulo source grant is accepted. Validate the two package
// identities before considering any source, even in another valid monorepo.
export async function sampleBuildInputs(directory: string) {
  const root = resolve(directory);
  if (!isAbsolute(directory) || root === parse(root).root || await fs.realpath(directory) !== root || !isRegularDir(await fs.lstat(root))) fail();
  const files: Record<string, string> = {};
  for (const [rel, expected] of [["package.json", "kulo-monorepo"], ["packages/hub/package.json", "@kulo/hub"]] as const) {
    const bytes = await checkedBytes(root, rel, 512 * 1024);
    if (asRecord(JSON.parse(bytes.toString("utf8")))?.name !== expected) fail();
    files[rel] = sha256(bytes);
  }
  await walkRegularTree(root, {
    maxFiles: 20_000, maxBytes: 128 * 1024 ** 2, maxFileBytes: 16 * 1024 ** 2,
    skip: (_, rel, _prefix, dir) => rel !== lock && !selected(rel, dir) && !selected(rel, true),
    onLimit: fail, onBad: fail,
    onDir: async rel => {
      const path = join(root, rel);
      if (await fs.realpath(path) !== path) fail();
    },
    onFile: async (_abs, rel) => {
      if (rel !== lock && !selected(rel)) return;
      const hash = sha256(await checkedBytes(root, rel, 16 * 1024 ** 2));
      if (files[rel] !== undefined && hash !== files[rel]) fail();
      files[rel] = hash;
    },
  });
  return buildInputDigests(files);
}

export function runtimeInputId(source: string, lockHash: string, count: number) {
  return sha256(JSON.stringify(["runtime-inputs-v1", source, lockHash, count]));
}

// Project both variants from a single controller snapshot. This identifies
// build inputs, not a release, an installation permit or a successful fix.
export function trialBuildInputs(inventory: Readonly<Record<string, string>>,
  edits: readonly { path: string; original: string; proposed: string }[]) {
  const files = { ...inventory };
  const identify = () => {
    const inputs = buildInputDigests(files);
    return runtimeInputId(inputs.sourceInputsHash, inputs.dependencyLockHash, inputs.fileCount);
  };
  const baseline = identify();
  for (const edit of edits) {
    if (!selected(edit.path) || files[edit.path] !== sha256(edit.original)) fail();
    files[edit.path] = sha256(edit.proposed);
  }
  const candidate = identify();
  if (baseline === candidate) fail();
  return { baseline, candidate };
}
