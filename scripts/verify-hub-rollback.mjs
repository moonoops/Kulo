// Source-level rehearsal for two trusted local revisions that use the same
// installed dependencies. Does not install packages or run desktop installers.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const revision = process.argv[2];
if (!revision || !/^[0-9a-f]{7,40}$/.test(revision)) {
  throw new Error("Usage: node scripts/verify-hub-rollback.mjs <trusted local base commit hash>");
}
const base = execFileSync("git", ["rev-parse", "--verify", revision + "^{commit}"], { cwd: repo, encoding: "utf8" }).trim();
const packages = ["hub", "env", "recovery", "protocol", "edge-core"].map(name => "packages/" + name);
const sources = ["vitest.config.ts", "package.json", "tsconfig.base.json", "tests/helpers", "packages/hub/skills",
  ...packages.flatMap(pkg => ["src", "package.json", "tsconfig.json"].map(file => pkg + "/" + file))];
const temp = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "kulo-hub-revisions-")));
const previous = join(temp, "previous"), current = join(temp, "current");
const scenario = "tests/hub-rollback-rehearsal.test.ts";
const manifest = (root, pkg) => JSON.parse(fs.readFileSync(join(root, pkg, "package.json"), "utf8"));
try {
  for (const dir of [previous, current, join(temp, "home"), join(temp, "data")]) fs.mkdirSync(dir, { mode: 0o700 });
  const archive = join(temp, "previous.tar");
  execFileSync("git", ["archive", "-o", archive, base, "--", ...sources], { cwd: repo });
  execFileSync("tar", ["-xf", archive, "-C", previous]);
  for (const name of sources) fs.cpSync(join(repo, name), join(current, name), { recursive: true });
  for (const pkg of packages) {
    const installed = manifest(current, pkg).dependencies ?? {};
    for (const [dep, spec] of Object.entries(manifest(previous, pkg).dependencies ?? {})) {
      if (installed[dep] !== spec) throw new Error(`Dependency changed: ${dep}. Use separately built environments.`);
    }
  }
  for (const root of [previous, current]) {
    for (const pkg of [".", ...packages]) {
      const deps = join(repo, pkg, "node_modules");
      if (fs.existsSync(deps)) fs.symlinkSync(deps, join(root, pkg, "node_modules"), "junction");
    }
    const fixture = "tests/helpers/hub-rollback-scenario.ts";
    fs.copyFileSync(join(repo, fixture), join(root, fixture));
    fs.writeFileSync(join(root, scenario), 'import "./helpers/hub-rollback-scenario.js";\n', { flag: "wx" });
  }
  // Fresh workers prevent either revision from reusing the other's modules or in-memory state.
  for (const [phase, root] of [["baseline", previous], ["upgrade", current], ["rollback", previous], ["forward", current]]) {
    const env = { HOME: join(temp, "home"), TMPDIR: temp, KULO_REHEARSAL_PHASE: phase,
      PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"), CI: "1" };
    console.log(phase, root === previous ? base : "working tree");
    execFileSync(process.execPath, [join(repo, "node_modules/vitest/vitest.mjs"), "run", "--no-cache", scenario],
      { cwd: root, env, stdio: "inherit", timeout: 90_000 });
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
