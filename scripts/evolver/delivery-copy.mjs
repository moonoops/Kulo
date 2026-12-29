// This is a source-level fixture in a disposable VM. Only the trusted parent
// reads the answer key. Neither branch loads code from a production Hub.
import { isProjectTest, sourceTrialCases } from "@kulo/protocol";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { planDeliveryVariant } from "./delivery-variant.mjs";
import { digest, inventory } from "./source-candidate.mjs";
import { prepareSourceCopies } from "./source-copy.mjs";
export { digest };

const scheduler = "packages/hub/src/scheduler-report.ts";
const prompts = "packages/hub/src/prompts/events-and-jobs.ts";
const packages = ["hub", "env", "protocol", "recovery"];
const modules = names => ["", ...names.map(name => "packages/" + name)].map(name => join(name, "node_modules"));
export const deps = modules(packages);
const helpers = ["hub-auth", "hub-harness", "secure-hub", "settings-title-provider", "temp-env",
  "evolver-delivery-fixture", "evolver-delivery-guidance", "evolver-delivery-reports"];
const judge = ["tests/helpers/evolver-delivery-review.ts", "scripts/evolver/assess-delivery.ts",
  "packages/hub/src/evolver-delivery-scoring.ts", "packages/hub/src/evolver-comparison.ts"];
const policy = ["scripts/evolver/engineering-trial.mjs", "scripts/evolver/run-probe.mjs", "scripts/evolver/volume.mjs",
  "scripts/evolver/source-candidate.mjs", "scripts/evolver/source-copy.mjs", "scripts/evolver/trial-schedule.mjs",
  "scripts/evolver/delivery-variant.mjs", "scripts/evolver/delivery-copy.mjs", "scripts/verify-evolver-candidate.mjs",
  "scripts/evolver/delivery-controller.mjs", "scripts/evolver/delivery-worker.mjs", "scripts/evolver/proposal.mjs",
  "scripts/evolver/guest.mjs", "scripts/evolver/development-copy.mjs", "scripts/evolver/trial-lab.mjs", "scripts/evolver/trial-machine.mjs", "scripts/serve-evolver-lab.mjs",
  "packages/recovery/dist/trial-channel.js", "packages/recovery/dist/candidate-permits.js", "packages/env/dist/isolation.js", "packages/env/dist/macos-worker-cleanup", "packages/hub/dist/archive-source-installer.js",
  "packages/hub/dist/customization-source.js", "packages/hub/dist/runtime-build-inputs.js"];
const probe = [
  'import { it } from "vitest";',
  'import { readFileSync, writeFileSync } from "node:fs";',
  'import { captureDelivery } from "../scripts/evolver/delivery-probe.js";',
  'it("captures one fresh synthetic delivery", async () => {',
  '  for (const path of [process.env.KULO_LAB_JUDGE!, process.env.KULO_LAB_CONTROL!]) {',
  '    try { readFileSync(path); } catch (e) { if (e instanceof Error && "code" in e && ["EACCES", "EPERM"].includes(String(e.code))) continue; throw e; }',
  '    throw new Error("Lab separation failed");',
  '  }',
  '  const evidence = await captureDelivery(Number(process.env.KULO_LAB_CASE));',
  '  writeFileSync(process.env.KULO_LAB_RESULT!, JSON.stringify(evidence), { flag: "wx", mode: 0o600 });',
  '}, 45000);',
].join("\n");

function read(base, name) {
  const file = join(base, name);
  if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw new Error("无法确认试验文件归属。");
  return readFileSync(file);
}

function sources(base, targets = packages, tests) {
  const names = ["package.json", "pnpm-lock.yaml", "tsconfig.base.json", "vitest.config.ts"];
  function include(path) {
    for (const rel of readdirSync(join(base, path), { recursive: true })) {
      const file = path + "/" + rel;
      if (/\.(?:ts|js|mjs|cjs|tsx|css)$/.test(rel) && !judge.includes(file) && !isProjectTest(file)) names.push(file);
    }
  }
  if (tests) {
    names.push(...tests);
    include("tests/helpers");
  } else names.push("scripts/evolver/delivery-probe.ts", ...helpers.map(name => "tests/helpers/" + name + ".ts"));
  for (const name of targets) {
    const path = "packages/" + name;
    names.push(path + "/package.json", path + "/tsconfig.json");
    include(path + "/src");
    if (tests && existsSync(join(base, path, "test/helpers"))) include(path + "/test/helpers");
  }
  for (const name of readdirSync(join(base, "packages/hub/skills"), { recursive: true })) {
    if (/(?:\.(?:json|md|mjs)|\/LICENSE)$/.test(name)) names.push("packages/hub/skills/" + name);
  }
  const files = new Map(names.map(name => [name, read(base, name)]));
  if (!tests) files.set("tests/kulo-lab.test.ts", Buffer.from(probe));
  return files;
}

// The controller chooses the source paths, the renderer and the allowed
// region. Only a single literal is variable. Everything else is copied.
export function prepareDeliveryCopies(base, replacement) {
  const original = sources(base);
  const variant = planDeliveryVariant({
    scheduler: original.get(scheduler).toString(), prompts: original.get(prompts).toString(), replacement,
  });
  const controlled = new Map([[scheduler, variant.scheduler], [prompts, variant.prompts]]);
  return prepare(base, original, [scheduler, prompts],
    [...controlled].map(([path, text]) => ({ path, before: digest(original.get(path)), text })));
}

// Runtime source is supplied as literal edits. Tests, build inputs, the
// evaluator and the controller stay outside the operator's editable pool.
export function prepareDeliverySource(base, allowed, changes, tests, sourceRoot = base) {
  if (tests !== undefined && (!sourceTrialCases.safeParse(tests).success || typeof tests[0] !== "string"))
    throw new Error("请选择项目内已有的测试文件。");
  const targets = tests ? readdirSync(join(sourceRoot, "packages"), { withFileTypes: true })
    .filter(dir => dir.isDirectory() && existsSync(join(sourceRoot, "packages", dir.name, "package.json")))
    .map(dir => dir.name).sort() : packages;
  if (!Array.isArray(allowed) || !allowed.every(file => typeof file === "string" && !isProjectTest(file) &&
      targets.some(name => file.startsWith("packages/" + name + "/src/")))) {
    throw new Error("只能在本次试验的源码副本内修改，不能修改测试。");
  }
  const original = sources(sourceRoot, targets, tests);
  const result = prepare(base, original, allowed, changes, modules(targets), tests);
  const edits = changes.map(({ path, text }) => ({ path, original: original.get(path).toString(), proposed: text }));
  return { ...result, edits };
}

function prepare(base, original, allowed, changes, directories = deps, tests = undefined) {
  const { stage, review, bindings } = prepareSourceCopies({
    files: original, allowed, changes,
    dependencies: new Map(directories.map(rel => [rel, join(base, rel)])),
  });
  const measurements = {
    ...bindings,
    // The baseline already binds the test bytes. Bind the exact order separately.
    judgeHash: tests ? digest(JSON.stringify(tests)) : inventory(judge.map(name => [name, read(base, name)])),
    isolationHash: inventory(policy.map(name => [name, read(base, name)])),
  };
  return { bindings: Object.freeze(measurements), review, stage, directories };
}
