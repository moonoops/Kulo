// Controller-side preparation only. Staging writes a private copy, never
// imports a candidate, starts a process, or grants permission to do so.
import fs from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { planSourceCandidate } from "./source-candidate.mjs";
import { runEngineeringTrial } from "./engineering-trial.mjs";

const sameDirectory = (path, original) => {
  const now = fs.lstatSync(path);
  return now.isDirectory() && now.dev === original.dev && now.ino === original.ino && fs.realpathSync(path) === path;
};

// The trusted controller provides a closed inventory and an independent
// allowlist. The model supplies only literal replacements in changes.
export function prepareSourceCopies({ files, allowed, changes, dependencies = new Map() }) {
  const { original, candidate, bindings, review } = planSourceCandidate({ files, allowed, changes });
  const links = new Map(dependencies);
  const expected = new Set(original.keys()), dirs = new Set([""]);
  for (const [rel, target] of links) {
    if (!/^(?:packages\/[A-Za-z0-9_.-]+\/)?node_modules$/.test(rel) || normalize(rel) !== rel ||
        expected.has(rel) || fs.realpathSync(target) !== target || !fs.lstatSync(target).isDirectory()) {
      throw new Error("无法确认试验依赖目录。");
    }
    expected.add(rel);
  }
  for (const rel of expected) {
    for (let dir = dirname(rel); dir !== "."; dir = dirname(dir)) {
      if (expected.has(dir)) throw new Error("试验文件与目录冲突。");
      dirs.add(dir);
    }
  }

  function stage(root, arm) {
    if (arm !== "A" && arm !== "B") throw new Error("试验分组无效。");
    if (!isAbsolute(root) || normalize(root) !== root || fs.realpathSync(dirname(root)) !== dirname(root))
      throw new Error("无法确认副本所在目录。");
    const selected = arm === "A" ? original : candidate;
    // Never clean up a caller's pre-existing directory, even if it is empty.
    fs.mkdirSync(root, { mode: 0o700 });
    const identity = fs.lstatSync(root);

    function verify() {
      if (!sameDirectory(root, identity)) throw new Error("试验目录已更换。");
      // Enumerate only approved directories, never descend into dependency links.
      for (const rel of dirs) {
        const dir = join(root, rel);
        if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) throw new Error("试验目录已变化。");
        for (const name of fs.readdirSync(dir)) {
          const path = join(rel, name);
          if (!expected.has(path) && !dirs.has(path)) throw new Error("试验目录出现未批准的文件。");
        }
      }
      for (const [rel, target] of links) {
        const file = join(root, rel);
        if (!fs.lstatSync(file).isSymbolicLink() || fs.realpathSync(file) !== target)
          throw new Error("试验依赖已变化。");
      }
      for (const [rel, bytes] of selected) {
        const file = join(root, rel), st = fs.lstatSync(file);
        if (!st.isFile() || st.nlink !== 1 || st.size !== bytes.length || !fs.readFileSync(file).equals(bytes))
          throw new Error("试验副本与批准的内容不同。");
      }
    }

    try {
      for (const rel of dirs) if (rel) fs.mkdirSync(join(root, rel), { recursive: true, mode: 0o700 });
      for (const [rel, bytes] of selected) fs.writeFileSync(join(root, rel), bytes, { flag: "wx", mode: 0o400 });
      // The worker sandbox separately enforces read-only access to these paths.
      for (const [rel, target] of links) fs.symlinkSync(target, join(root, rel), "dir");
      return verify;
    } catch (error) {
      try {
        if (!sameDirectory(root, identity)) throw new Error("未清理归属不明的试验目录。");
        fs.rmSync(root, { recursive: true, force: true });
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "试验副本未能完整清理。");
      }
      throw error;
    }
  }
  return Object.freeze({ bindings, review, stage });
}

/**
 * The controller owns the volume, independent judge and isolated probe.
 * Rebuild the plan against the current allowlist after each foreground wait.
 * @typedef {ReturnType<typeof prepareSourceCopies> & {bindings: {judgeHash: string, isolationHash: string}}} PreparedTrial
 * @param {{plan: object, executor: import("@kulo/recovery").CandidatePermitExecutor, volume: string,
 *   prepare: (signal: AbortSignal) => PreparedTrial | Promise<PreparedTrial>,
 *   probe: (step: {root: string, arm: "A" | "B", caseId: number, signal: AbortSignal}) => unknown,
 *   waitForCapacity?: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal}} options
 */
export function runSourceTrial({ plan, executor, volume, prepare, probe, waitForCapacity, signal }) {
  const staged = new Map();
  let stage;
  return runEngineeringTrial({
    plan, executor, waitForCapacity, signal,
    async current(active) {
      for (const verify of staged.values()) verify();
      const fresh = await prepare(active);
      active.throwIfAborted();
      const { sourceHash, parentHash, candidateHash, judgeHash, isolationHash } = fresh.bindings;
      stage = fresh.stage;
      return { ...plan, sourceHash, parentHash, candidateHash, judgeHash, isolationHash };
    },
    async execute(step) {
      step.signal.throwIfAborted();
      const root = join(volume, step.arm);
      if (!staged.has(step.arm)) staged.set(step.arm, stage(root, step.arm));
      staged.get(step.arm)();
      step.signal.throwIfAborted();
      return probe({ ...step, root });
    },
  });
}
