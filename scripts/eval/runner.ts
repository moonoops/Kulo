import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { compileSelector, version } from "./candidates.js";
import { digest, emptyEvidence, expectedModel, type Candidate, type Case, type Evidence, type Manifest, type Replay, type Route } from "./contracts.js";
import type { Grade } from "./scoring.js";

const here = import.meta.dirname;
const tsx = createRequire(import.meta.url).resolve("tsx");
const write = (file: string, value: unknown) =>
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
const privateDir = (dir: string) => fs.mkdirSync(dir, { mode: 0o700 });

// Pin each campaign to one copy of the working sources. An edit between fresh Hub starts
// must not change a prompt, parser, executor or judge in only one arm of a comparison.
function snapshot(directory: string) {
  const hash = createHash("sha256");
  const root = path.resolve(here, "../..");
  const copy = (name: string) => {
    const content = fs.readFileSync(path.join(root, name));
    hash.update(name).update(content);
    const target = path.join(directory, name);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, content, { mode: 0o400, flag: "wx" });
  };
  const packageRoot = (dir: string) => {
    copy(path.join(dir, "package.json"));
    const modules = path.resolve(root, dir, "node_modules");
    if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(directory, dir, "node_modules"), "junction");
  };
  packageRoot(".");
  copy("tsconfig.base.json");
  const skills = path.join("packages", "hub", "skills");
  for (const name of fs.readdirSync(path.join(root, skills), { recursive: true, encoding: "utf8" }).sort()) {
    if (name.endsWith(".md") || name === "presets.json") copy(path.join(skills, name));
  }
  const native = path.join("packages", "env", "native");
  for (const name of fs.readdirSync(path.join(root, native)).sort()) {
    if (name.endsWith(".c") || name.endsWith(".ps1")) copy(path.join(native, name));
  }
  for (const unit of ["hub", "env", "protocol", "recovery"]) {
    packageRoot(path.join("packages", unit));
    const src = path.join(root, "packages", unit, "src");
    for (const name of fs.readdirSync(src, { recursive: true, encoding: "utf8" }).sort()) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      copy(path.join("packages", unit, "src", name));
    }
  }
  for (const name of fs.readdirSync(here).sort()) {
    if (name.endsWith(".ts") || name.endsWith(".py") || name === "tsconfig.json") copy(path.join("scripts", "eval", name));
  }
  return hash.update(fs.readFileSync(path.join(root, "pnpm-lock.yaml"))).digest("hex");
}

function child(scripts: string, entry: "worker" | "judge", dir: string, request: unknown, timeout: number, timezone = "UTC") {
  return spawnSync(process.execPath, ["--import", tsx, path.join(scripts, entry + ".ts")], {
    cwd: dir, env: {
      HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir, PATH: "/usr/bin:/bin", TZ: timezone,
      TSX_TSCONFIG_PATH: path.join(scripts, "tsconfig.json"), TSX_DISABLE_CACHE: "1",
    },
    input: JSON.stringify(request), encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
  });
}

type AppWorld = { python: string; data: string };

function officialCheck(task: Case, sandbox: string, app: AppWorld, timeout: number, scripts: string) {
  if (task.input.kind !== "actions" || timeout <= 0) return;
  const result = spawnSync(app.python, ["-I", "-B", path.join(scripts, "appworld.py")], {
    cwd: sandbox, encoding: "utf8", timeout, killSignal: "SIGKILL",
    env: {
      PATH: "/usr/bin:/bin", HOME: sandbox, TMPDIR: sandbox, TZ: task.timezone, PYTHON_DOTENV_DISABLED: "1",
      APPWORLD_ROOT: path.join(sandbox, "appworld"), APPWORLD_CACHE: path.join(sandbox, ".appworld"),
    },
    input: JSON.stringify({ id: task.id, prompt: task.input.prompt, group: task.group, split: task.split, data: app.data }),
  });
  if (result.status !== 0) return;
  const { submitted, success, total, passed } = JSON.parse(result.stdout);
  if (typeof submitted !== "boolean" || typeof success !== "boolean" || !Number.isSafeInteger(total)
    || !Number.isSafeInteger(passed) || passed < 0 || passed > total) return;
  return { submitted, success, total, passed };
}

export function runIsolated(replay: Replay, directory: string, remainingMs: number, appworld?: AppWorld, scripts = here): Evidence {
  privateDir(directory);
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-replay-"));
  const start = performance.now();
  try {
    let ev = emptyEvidence();
    const timeout = Math.floor(Math.min(remainingMs, replay.budget.timeoutMs));
    const result = timeout > 0 ? child(scripts, "worker", sandbox, replay, timeout, replay.task.timezone) : undefined;
    if (!result) ev.failure = "total-budget";
    else if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") ev.failure = "timeout";
    else if (result.status !== 0 || !fs.existsSync(path.join(sandbox, "evidence.json"))) {
      ev.failure = "runner-error";
      // Only include a diagnostic category. Exceptions may contain paths, prompts and private source data.
      const error = result.stderr?.match(/(?:^|\n)(\w*Error)(?: \[(\w+)\])?:/);
      console.error("Replay process failed", error?.[2] ?? error?.[1] ?? result.signal ?? result.status);
    } else {
      ev = JSON.parse(fs.readFileSync(path.join(sandbox, "evidence.json"), "utf8"));
      if (replay.task.source === "appworld" && ev.target && appworld) {
        ev.target.official = officialCheck(replay.task, sandbox, appworld, Math.floor(timeout - (performance.now() - start)), scripts);
      }
      for (const index of ev.deliveries.keys()) {
        const name = "artifact-" + index + ".bin";
        const source = path.join(sandbox, name);
        if (fs.lstatSync(source).isFile()) fs.copyFileSync(source, path.join(directory, name), fs.constants.COPYFILE_EXCL);
      }
    }
    ev.elapsedMs = Math.ceil(performance.now() - start);
    write(path.join(directory, "evidence.json"), ev);
    return ev;
  } finally {
    fs.rmSync(sandbox, { force: true, recursive: true });
  }
}

export function planRuns(manifest: Manifest, split: Case["split"], candidate?: Candidate) {
  if (candidate?.kind === "meta-harness") compileSelector(candidate.source);
  const jobs: { variant: "baseline" | "candidate" | "restored"; replay: Replay }[] = [];
  for (const task of manifest.cases) {
    if (task.split !== split || (candidate && task.input.kind !== (candidate.kind === "hermes-gepa" ? "sorter" : "delivery"))) continue;
    const routes: Route[] = task.input.kind === "delivery" ? task.input.routes : [task.input.kind];
    for (const route of routes) {
      const replay = { task, route, budget: manifest.budget };
      jobs.push({ variant: "baseline", replay });
      if (candidate) jobs.push({ variant: "candidate", replay: { ...replay, candidate } }, { variant: "restored", replay });
    }
  }
  if (!jobs.length) throw new Error("No matching cases for this candidate and split");
  return jobs;
}

type Options = {
  manifest: Manifest; keys: string; split: Case["split"]; out: string; candidate?: Candidate;
  frozen?: string; holdoutLedger?: string; appworld?: AppWorld;
};

// Compare stable effects and applied policy, ignoring IDs and elapsed time allocated by each new Hub.
function resultHash(ev: Evidence) {
  const t = ev.ticket, child = ev.assignment;
  return digest(JSON.stringify({
    model: ev.startup?.model, failure: ev.failure, selection: ev.selection, answer: ev.answer,
    events: ev.events?.toSorted((a, b) => a.eventIds.join().localeCompare(b.eventIds.join())),
    policy: ev.calls.filter(c => c.purpose === "sorter").map(c => c.promptHash),
    task: t && [t.mode, t.ownerId, t.origin, t.status, t.relay, t.summary, t.inputHashes, t.external, t.round, t.planVersion],
    assignment: child && [child.mode, child.ownerId, child.origin, child.status, child.accepted, child.summary,
      child.inputHashes, child.external, child.revision],
    files: ev.deliveries.map(f => [f.topic, f.name, f.sha256, f.bytes]), target: ev.target, history: ev.history,
  }));
}

function judge(scripts: string, keys: string, runs: { replay: Replay; directory: string }[]): Grade[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-judge-"));
  try {
    const judged = child(scripts, "judge", dir, { keys: path.resolve(keys), runs }, 30_000);
    if (judged.status !== 0) throw new Error("Judge failed. Check the separate answer key and case IDs.");
    return JSON.parse(judged.stdout);
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
}

export function campaign(opts: Options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-lab-src-"));
  try {
    return execute(opts, path.join(root, "scripts", "eval"), snapshot(root));
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

function execute(opts: Options, scripts: string, build: string) {
  const { manifest, keys, split, out, candidate } = opts;
  const plan = planRuns(manifest, split, candidate);
  if (plan.some(job => job.replay.task.source === "appworld") && !opts.appworld) {
    throw new Error("AppWorld needs an explicit local Python environment and data directory.");
  }
  const fingerprint = candidate && version(candidate);
  if (split === "holdout") {
    if (!fingerprint || opts.frozen !== fingerprint || !opts.holdoutLedger) throw new Error("Freeze a candidate and supply a holdout ledger first");
    fs.mkdirSync(opts.holdoutLedger, { recursive: true, mode: 0o700 });
    for (const group of new Set(plan.map(j => j.replay.task.group))) {
      write(path.join(opts.holdoutLedger, digest(group) + ".json"), { fingerprint, split });
    }
  }
  privateDir(out);
  const started = performance.now();
  const runs = plan.map(({ replay, variant }, index) => {
    const directory = path.resolve(out, "run-" + (index + 1));
    const ev = runIsolated(replay, directory, manifest.budget.totalMs - (performance.now() - started), opts.appworld, scripts);
    return { replay, variant, directory, ev };
  });
  const grades = judge(scripts, keys, runs.map(({ replay, directory }) => ({ replay, directory })));
  const rows = runs.map(({ replay, directory, ev, variant }, i) => {
    const grade = grades[i]!, { task, route } = replay;
    const foreground = ev.calls.filter(c => ["chat", "worker", "coordination"].includes(c.purpose)).length;
    const row = {
      id: task.id, source: task.source, group: task.group, variant, route, model: expectedModel(route),
      inputHash: digest(JSON.stringify(task)), resultHash: resultHash(ev), directory: path.basename(directory),
      time: task.time, timezone: task.timezone, elapsedMs: ev.elapsedMs,
      measurement: ev.measurement,
      calls: { foreground, background: ev.calls.length - foreground, judge: 0 },
      inputBytes: ev.calls.reduce((sum, c) => sum + c.inputBytes, 0), paidCost: 0,
      grade,
    };
    write(path.join(directory, "result.json"), row);
    return row;
  });
  const invalid = rows.some(r => r.grade.status === "invalid");
  const pairs = rows.filter(r => r.variant === "candidate").map(row => {
    const lookup = (variant: string) => rows.find(r => r.id === row.id && r.route === row.route && r.variant === variant)!;
    const base = lookup("baseline"), restored = lookup("restored");
    const clean = base.resultHash === restored.resultHash && JSON.stringify(base.grade) === JSON.stringify(restored.grade);
    const delta = row.grade.score - base.grade.score;
    return { id: row.id, route: row.route, delta, restored: clean,
      decision: invalid || !clean ? "invalid" : row.grade.critical.length || delta < 0
        || (row.route === "self" && base.resultHash !== row.resultHash) ? "reject" : delta > 0 ? "improved" : "unchanged" };
  });
  const status = invalid || pairs.some(p => !p.restored) ? "invalid" : pairs.some(p => p.decision === "reject") ? "reject"
    : pairs.some(p => p.decision === "improved") ? "improved" : candidate ? "unchanged" : "baseline";
  const report = {
    format: 1, mode: "offline-recorded", split, build, template: "kulo-replay-v1", toolVersion: build,
    account: "ephemeral", seed: null, fingerprint, budget: manifest.budget, status, pairs, rows,
  };
  write(path.join(out, "report.json"), report);
  if (candidate && (split === "train" || split === "dev")) {
    write(path.join(out, "feedback.json"), { candidate, fingerprint, status, pairs,
      scores: rows.filter(r => r.variant === "candidate").map(({ id, route, grade, elapsedMs, calls }) => ({ id, route, grade, elapsedMs, calls })) });
  }
  return report;
}
