#!/usr/bin/env node
// Run two signed Hub implementations against synthetic state in temporary copies.
// This does not grant a release permission to replace an installed application.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const resource = "Kulo.app/Contents/Resources";
const sandbox = "/usr/bin/sandbox-exec";
const fixture = new URL("../tests/helpers/mac-migration-probe.mjs", import.meta.url);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

// The Hub opens protected state at a stable path. Each writer starts with a
// fresh copy at that path. Only a closed, verified generation is promoted.
function inventory(root) {
  const items = [];
  function visit(relative) {
    const p = join(root, relative), stat = fs.lstatSync(p);
    if (stat.isDirectory()) {
      items.push([relative, "directory"]);
      for (const name of fs.readdirSync(p).sort()) visit(join(relative, name));
    } else {
      assert.ok(stat.isFile() && stat.nlink === 1, "Expected private migration files");
      items.push([relative, sha(fs.readFileSync(p))]);
    }
  }
  visit("");
  return sha(JSON.stringify(items));
}

function sequenceOfCopies(root) {
  const work = join(root, "profile");
  let accepted, sequence = 0;
  return async verify => {
    const previous = accepted;
    if (previous) assert.equal(inventory(previous.path), previous.digest, "Previous generation changed");
    try {
      if (!previous) fs.mkdirSync(work, { mode: 0o700 });
      else {
        fs.cpSync(previous.path, work, { recursive: true, force: false, errorOnExist: true, mode: fs.constants.COPYFILE_FICLONE });
        assert.equal(inventory(work), previous.digest, "Incomplete migration copy");
      }
      const receipt = await verify(work);
      const digest = inventory(work), path = join(root, "accepted-" + ++sequence);
      if (previous) assert.equal(inventory(previous.path), previous.digest, "Source was modified");
      fs.renameSync(work, path);
      accepted = { path, digest };
      return receipt;
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  };
}

export async function withMigrationCopies(run) {
  const root = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), "kulo-migration-"));
  const begin = () => sequenceOfCopies(fs.mkdtempSync(join(root, "case-")));
  try { return await run({ root, begin }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function copyBundle(api, source, destination) {
  assert.ok(basename(source) === "Kulo.app" && fs.lstatSync(source).isDirectory(), "Expected a Kulo.app directory");
  const initial = await api.verifyMacApplication(source);
  fs.mkdirSync(destination, { mode: 0o700 });
  const bundle = join(destination, "Kulo.app");
  execFileSync("/usr/bin/ditto", [source, bundle], { timeout: 180_000, stdio: "ignore" });
  const id = await api.verifyMacApplication(bundle);
  assert.equal(id.inventoryHash, initial.inventoryHash, "Bundle changed during copy");
  const app = join(destination, resource, "app");
  await api.verifyRelease(app, api.readReleaseManifest(app), { full: true });
  return { bundle, id, node: join(destination, resource, "runtime/node") };
}

function runPhase(root, build, phase, profile, initial) {
  const home = fs.mkdtempSync(join(root, "home-"));
  const sb = [
    "(version 1)(allow default)(deny network-outbound)(deny file-write*)",
    "(deny file-read* (subpath " + JSON.stringify(os.homedir()) + "))",
    "(allow file-read* (subpath " + JSON.stringify(root) + "))",
    "(allow file-write* (literal \"/dev/null\") (subpath " + JSON.stringify(profile) + ") (subpath " + JSON.stringify(home) + "))",
  ].join("\n");
  // Run the archive's Node and dependencies, never Electron or an installer.
  // No account, user settings, real key store, provider or external device.
  const result = execFileSync(sandbox, ["-p", sb, build.node, "--experimental-import-meta-resolve",
    join(root, "probe.mjs"), phase, initial], {
    cwd: profile, timeout: 90_000, killSignal: "SIGKILL", encoding: "utf8",
    env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const proof = JSON.parse(result);
  assert.equal(proof.phase, phase);
  assert.equal(proof.inventory, build.id.inventoryHash);
  return proof;
}

// Reject before the next process can write. The Hub still performs its own
// document checks on open. A marker by itself never grants compatibility.
export function checkMigrationMarker(api, profile, supportedVersion) {
  const marker = api.readStateMarker(join(profile, "hub"), supportedVersion);
  assert.equal(marker.kind, "present", "当前版本无法使用此数据标记 " + marker.kind);
}

async function trial(api, root, begin, prior, next, initial) {
  const step = begin();
  const phases = [];
  for (const phase of ["baseline", "upgrade", "rollback", "forward"]) {
    const build = phase === "baseline" || phase === "rollback" ? prior : next;
    try {
      const receipt = await step(profile => {
        if (phases.length) checkMigrationMarker(api, profile, build.id.dataVersion);
        const result = runPhase(root, build, phase, profile, initial);
        checkMigrationMarker(api, profile, build.id.dataVersion);
        return result;
      });
      phases.push(receipt);
    } catch (error) {
      const check = error.stderr?.match(/^KULO_CHECK (.+)$/m)?.[1];
      const reason = check || error.signal || error.message.split("\n")[0];
      throw new Error(`${initial} / ${phase} 未通过，未采用这一份副本（${reason}）`, { cause: error });
    }
  }
  return { initial, phases };
}

async function rehearse(args) {
  if (args.length !== 2 || process.platform !== "darwin") {
    throw new Error("Usage on macOS: node scripts/verify-mac-migration.mjs <legacy/Kulo.app> <candidate/Kulo.app>");
  }
  const api = await import("../packages/recovery/dist/index.js");
  return withMigrationCopies(async ({ root, begin }) => {
    const prior = await copyBundle(api, resolve(args[0]), join(root, "legacy"));
    const next = await copyBundle(api, resolve(args[1]), join(root, "candidate"));
    assert.ok(!prior.id.storageFormat && next.id.storageFormat, "请依次提供未声明存储格式的旧版和已声明格式的新版");
    assert.equal(prior.id.arch, next.id.arch);
    assert.equal(prior.id.platform, next.id.platform);
    const pair = { target: prior.bundle, source: next.bundle, expectedInventoryHash: next.id.inventoryHash };
    const confirmBlocked = () => assert.rejects(api.pinMacReplacement(pair), { code: "incompatible_release" });
    await confirmBlocked();
    fs.copyFileSync(fixture, join(root, "probe.mjs"));
    const trials = [];
    for (const initial of ["protected", "legacy"]) trials.push(await trial(api, root, begin, prior, next, initial));
    await confirmBlocked();
    return { scope: "synthetic-copies", installed: false, normalReplacement: "blocked", trials };
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await rehearse(process.argv.slice(2)), null, 2)); }
  catch (error) {
    console.error("迁移演练未通过。安装和日常数据未更改。", error.message.split("\n")[0].slice(0, 220));
    process.exitCode = 1;
  }
}
