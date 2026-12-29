import type { TrialBuild } from "@kulo/protocol";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import { RecoveryManager, inspectDesktopRuntime, readReleaseManifest, releaseIdentity, verifyReleaseIdentity,
  type RecoveryReleaseIdentity } from "@kulo/recovery";
import { isHex64, sha256 } from "./capability-helpers.js";
import type { KuloCustomizationConfig } from "./config.js";
import { asRecord } from "./core/validation.js";
import { checkedBytes, runtimeInputId, sampleBuildInputs } from "./runtime-build-inputs.js";

const unknown = { worktree: "unverified" } as const;
const file = "kulo-build-inputs.json";

async function buildInputs(host: KuloCustomizationConfig, root: string, pinned: RecoveryReleaseIdentity, trial?: TrialBuild) {
  const manifest = readReleaseManifest(root);
  if (manifest.id !== pinned.id || releaseIdentity(manifest).inventoryHash !== pinned.inventoryHash) return unknown;
  const artifact = pinned.artifactHash.slice(0, 16);
  const included = manifest.files.find(f => f.path === file);
  if (!included) return { ...unknown, build: { artifact } };
  if (included.kind !== "file") return unknown;
  const bytes = await checkedBytes(root, file, 2048);
  if (bytes.length !== included.size || sha256(bytes) !== included.sha256) return unknown;
  const proof = asRecord(JSON.parse(bytes.toString("utf8")));
  if (proof?.formatVersion !== 1 || !pinned.sourceTreeHash || proof.sourceTreeHash !== pinned.sourceTreeHash ||
    !isHex64(proof.sourceInputsHash) || !isHex64(proof.dependencyLockHash) ||
    typeof proof.fileCount !== "number" || !Number.isSafeInteger(proof.fileCount) || proof.fileCount < 1) return unknown;
  const build = { artifact, scope: "runtime-inputs-v1", source: proof.sourceInputsHash.slice(0, 16),
    lock: proof.dependencyLockHash.slice(0, 16) };
  if (trial) {
    const id = runtimeInputId(proof.sourceInputsHash, proof.dependencyLockHash, proof.fileCount);
    const inputs = id === trial.candidate ? "candidate" : id === trial.baseline ? "baseline" : "different";
    return { ...unknown, build, comparison: { inputs, artifact } };
  }
  if (!host.sourceRoot) return { ...unknown, build };
  const sample = await sampleBuildInputs(host.sourceRoot).catch(() => undefined);
  if (!sample) return { ...unknown, build };
  const sourceMatches = sample.sourceInputsHash === proof.sourceInputsHash && sample.fileCount === proof.fileCount;
  const lockMatches = sample.dependencyLockHash === proof.dependencyLockHash;
  return { worktree: sourceMatches && lockMatches ? "matched" : "different", build: { ...build, sourceMatches, lockMatches } };
}

// A trial can be discussed after the controller has gone away. Do not pass
// unrelated main-chat delivery receipts or checkout details to the reviewer.
export async function inspectTrialBuild(host: KuloCustomizationConfig, trial: TrialBuild, entry = process.argv[1]) {
  const result = await inspectRuntimeBuild(host, entry, trial);
  return "desktop" in result && result.desktop.phase === "running" && "comparison" in result
    ? result.comparison : { inputs: "unverified" };
}

// Only the launch tracked for this Hub process can identify a running build.
// A pending update, the last installed release and a checkout may all differ.
export async function inspectRuntimeBuild(host: KuloCustomizationConfig, entry = process.argv[1], scope: "environment" | "artifact" | TrialBuild = "environment") {
  try {
    if (!entry) return unknown;
    const manager = new RecoveryManager(host.dataDir, { shellVersion: host.shellVersion });
    const { session, releases } = await manager.inspect();
    if (!session?.childPids.includes(process.pid)) return unknown;
    const active = releases.find(r => r.id === session.releaseId);
    if (!active || active.status === "failed" || resolve(host.appRoot) !== active.root) return unknown;
    const root = active.root, pinned = active.manifest;
    if (resolve(entry) !== join(root, pinned.runtimeEntry) || await fs.realpath(host.nodePath) !== await fs.realpath(process.execPath)) return unknown;
    const inputs = await buildInputs(host, root, pinned, typeof scope === "object" ? scope : undefined);
    if (!("build" in inputs)) return unknown;
    // Sample the checkout before reading the latest launch. A restore or a
    // restart during a slow sample must not attach an earlier child's reply.
    if (scope === "artifact") {
      await verifyReleaseIdentity(root, pinned);
      return inputs;
    }
    const latest = await manager.inspect(), live = latest.session;
    if (!live?.childPids.includes(process.pid) || live.attemptId !== session.attemptId || live.releaseId !== session.releaseId ||
        live.pid !== session.pid || latest.releases.find(r => r.id === live.releaseId)?.manifest.inventoryHash !== pinned.inventoryHash) return unknown;
    const desktop = live.readyAt
      ? await inspectDesktopRuntime(host.dataDir, latest, process.pid) : undefined;
    // A verified running desktop already checked these same entry files.
    if (desktop?.phase !== "running")
      await verifyReleaseIdentity(root, pinned);
    else if (desktop.releaseId !== active.id || desktop.inventoryHash !== pinned.inventoryHash) return unknown;
    if (!desktop) return inputs;
    const pending = latest.pending;
    return { ...inputs, desktop: {
      phase: desktop.phase,
      ...(pending && pending.id !== active.id && { pendingRestart: {
        version: pending.manifest.version, artifact: pending.manifest.artifactHash.slice(0, 16),
      } }),
      ...(desktop.phase === "running" && desktop.recovered && { recovered: true }),
      ...(desktop.phase === "running" && desktop.lastReplacement && { lastReplacement: {
        ...desktop.lastReplacement,
        hint: "只比对当前运行内容和最近有记录的整包替换。两边都匹配时无法区分应用外壳，原问题是否解决要另验。",
      } }),
      // These are the first scoped delivery receipts after launch. They say
      // nothing about the quality of the reply or whether a defect was fixed.
      delivery: desktop.delivery, originalScenario: desktop.originalScenario,
      ...(desktop.phase === "running" && desktop.retryDelivery && { retryDelivery: desktop.retryDelivery }),
    } };
  } catch {
    // No filesystem diagnostics, file names, private roots, PIDs or raw
    // release identifiers are part of the model-facing operational evidence.
    return unknown;
  }
}
