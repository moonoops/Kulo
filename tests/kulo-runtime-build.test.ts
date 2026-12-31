import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withTrackedDesktop } from "./helpers/tracked-desktop.js";
import { expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { desktopRuntimeIdentity } from "../packages/desktop/src/runtime-health.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { KULO_VERSION } from "@kulo/protocol";
import { RecoveryManager, createReleaseManifest, writeReleaseManifest } from "@kulo/recovery";
import { writeBuildInputs } from "../packages/desktop/scripts/payload.mjs";
import { collectSource, packageBuildSource } from "../packages/hub/src/customization-source.js";
import { generationProof, reviewBuildProbe } from "../packages/hub/src/delivery-observation.js";
import { trialBuildInputs } from "../packages/hub/src/runtime-build-inputs.js";
import * as runtimeBuild from "../packages/hub/src/runtime-build.js";
import { inspectRuntime } from "../packages/hub/src/runtime-inspection.js";
import { createHubFixture, sendAndWait, textTurn, toolResults, toolResultText, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

const { inspectRuntimeBuild } = runtimeBuild;

const write = (root: string, file: string, text: string) => {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
function fixture() {
  const root = realpathSync(useTempDir("kulo-build-id-"));
  const sourceRoot = join(root, "source"), appRoot = join(root, "release"), dataDir = join(root, "state");
  write(sourceRoot, "package.json", JSON.stringify({ name: "kulo-monorepo", version: KULO_VERSION }));
  write(sourceRoot, "packages/hub/package.json", JSON.stringify({ name: "@kulo/hub" }));
  write(sourceRoot, "packages/hub/src/index.ts", "export const n = 1;");
  write(sourceRoot, "pnpm-lock.yaml", "lockfileVersion: '9.0'");
  const entry = write(appRoot, "dist/runtime.js", "export const here = 1;");
  write(appRoot, "web/dist/index.html", "<main>Kulo</main>");
  return { config: { dataDir, appRoot, sourceRoot, shellVersion: KULO_VERSION, nodePath: process.execPath }, entry };
}
async function launched(archive = false, proof = true) {
  const { config, entry } = fixture();
  const { appRoot, sourceRoot, dataDir } = config;
  const prepared = await packageBuildSource(sourceRoot, archive ? join(appRoot, "kulo-source.json.gz") : undefined, KULO_VERSION);
  if (proof) await writeBuildInputs(appRoot, sourceRoot, prepared);
  const manifest = await createReleaseManifest(appRoot, { version: KULO_VERSION, kind: "custom", shellVersion: KULO_VERSION,
    sourceTreeHash: prepared.source.treeHash });
  writeReleaseManifest(appRoot, manifest);
  const mgr = new RecoveryManager(dataDir, { shellVersion: KULO_VERSION });
  await mgr.initializeBaseline(appRoot, manifest);
  const attempt = await mgr.prepareLaunch();
  return { config, entry, manifest, mgr, attempt, track: () => mgr.trackProcess(attempt.attemptId, process.pid) };
}

it("compares both tested variants with the running desktop, separately from a changed checkout or another retry", async () => {
  const { config, entry, mgr, attempt, manifest } = await launched(true);
  const path = "packages/hub/src/index.ts";
  const edit = { path, original: "export const n = 1;", proposed: "export const n = 2;" };
  const project = async (edits: typeof edit[]) => trialBuildInputs(await collectSource(config.sourceRoot), edits);
  const before = await project([edit]);
  write(config.sourceRoot, path, edit.proposed);
  const after = await project([{ path, original: edit.proposed, proposed: edit.original }]);
  expect(before.candidate).toBe(after.baseline);
  expect(before.baseline).toBe(after.candidate);
  const inspect = (pair = before) => runtimeBuild.inspectTrialBuild(config, pair, entry);
  expect(await inspect()).toEqual({ inputs: "unverified" });
  await mgr.markStopped(attempt.attemptId);
  await withTrackedDesktop(config.dataDir, KULO_VERSION, async save => {
    save({ retryDelivery: { status: "published", publicationCount: 1 } });
    const artifact = manifest.artifactHash.slice(0, 16);
    expect(await inspect()).toEqual({ inputs: "baseline", artifact });
    expect(await inspect(after)).toEqual({ inputs: "candidate", artifact });
    write(config.sourceRoot, "pnpm-lock.yaml", "lockfileVersion: 'changed'");
    const changed = await project([{ path, original: edit.proposed, proposed: edit.original }]);
    expect(await inspect(changed)).toEqual({ inputs: "different", artifact });
    save({ attemptId: "stale" });
    expect(await inspect(after)).toEqual({ inputs: "unverified" });
  });
  await expect(project([edit])).rejects.toThrow();
  await expect(project([{ ...edit, path: "packages/hub/src/index.test.ts" }])).rejects.toThrow();
});

it.each([false, true])("keeps both desktop artifacts for a retry at the same version (after tool %s)", async afterTool => {
  const runtime = async (archive: boolean) => {
    const { config, entry, manifest } = await launched(archive);
    const proof = await desktopRuntimeIdentity(config.appRoot, entry, join(config.appRoot, "web/dist"));
    return { customization: { ...config, runtimeArtifact: proof?.artifact }, artifact: manifest.artifactHash.slice(0, 16) };
  };
  const old = await runtime(false), next = await runtime(true);
  expect(old.artifact).not.toBe(next.artifact);
  const first = await createHubFixture({ config: { customization: old.customization }, orchestrator: [
    ...(afterTool ? [toolTurn("kulo_status")] : []), fauxAssistantMessage([], { stopReason: "error", errorMessage: "private failure" }),
  ] });
  await sendAndWait(first.hub, "private question");
  const initial = await waitForTopicSettled(first.hub, "root", v => v.messages.some(m => m.meta?.retryable));
  const source = initial.messages.find(m => m.role === "user")!;
  const failure = initial.messages.find(m => m.meta?.retryable)!;
  const { stateDir, identityDir, localEnvRoot } = first;
  await first.close();
  let evidence = "";
  const { hub } = await createHubFixture({ config: { customization: next.customization, stateDir, identityDir, localEnvRoot },
    orchestrator: ["Other message", "Retried", toolTurn("kulo_status", { action: "conversation", limit: 1 }),
      ctx => { evidence = toolResultText(toolResults(ctx).at(-1)); return "checked"; }] });
  await sendAndWait(hub, "something else");
  await hub.rootConversation.waitForIdle(BACKGROUND_CONTEXT);
  await hub.deliverClientMessage({ type: "chat.retry", requestId: "resume", topicId: "root",
    expectedConversationId: +hub.rootConversation.id, retryOf: { sourceMessageId: source.id, failureTaskId: Number(failure.meta!.failureTaskId) } });
  await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "Retried"));
  await sendAndWait(hub, "Which build answered this one?", { replyTo: { messageId: source.id, role: "user", text: source.text } });
  const facts = JSON.parse(evidence).conversation_facts;
  expect(facts).toMatchObject([{ referenced: true, attempts: [
    { status: "failed", version: KULO_VERSION, model: { artifact: old.artifact } },
    { status: "published", version: KULO_VERSION, model: { artifact: next.artifact }, publications: [{ kind: "text" }] },
  ] }]);
  expect(facts[0].attempts[0].model).not.toHaveProperty("clientModel");
  expect(evidence).not.toMatch(/private|something else|Retried|inventoryHash|runtimePid/);
  expect(evidence).not.toContain(old.customization.appRoot);
  const rawReviewer = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
  const reviewer = await hub.collaboration.saveAgent({ ...rawReviewer, enabled: true });
  const topic = (await hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))!.topics![reviewer.topicId]!;
  const firstEntry = await hub.harness.commit(async tx => +(await tx.appendEntry(KuloUserEntry,
    topic.conversationId as ConversationId, { data: { text: "核对两版的回复状态", attachments: [], kuloContentVersion: 1 } })).id,
    BACKGROUND_CONTEXT);
  const review = await hub.memoryRuntime.builtinMemory.history.observeForEvolver(topic.conversationId, firstEntry, 1, async () => true);
  if (!("observations" in review.result)) throw new Error("missing authorized observation");
  expect(review.result.observations[0]!.attempts).toMatchObject([
    { status: "failed", artifact: old.artifact }, { status: "published", artifact: next.artifact },
  ]);
  expect(JSON.stringify(review.result)).not.toMatch(/private|something else|Retried|inventoryHash|runtimePid|test-model|conversationId/);
}, 20_000);

it("reports a scheduled same-version artifact separately from the one answering the user", async () => {
  const { config, entry, manifest, mgr, attempt, track } = await launched();
  await track();
  await mgr.markReady(attempt.attemptId);
  const other = fixture().config.appRoot;
  write(other, "web/dist/index.html", "<main>Candidate</main>");
  const next = await createReleaseManifest(other, { version: KULO_VERSION, shellVersion: KULO_VERSION, kind: "custom", baseReleaseId: manifest.id });
  writeReleaseManifest(other, next);
  await mgr.stageRelease(other, next, { schedule: true, expectedBaseId: manifest.id });
  const selected = await inspectRuntimeBuild(config, entry);
  expect(selected).toMatchObject({
    build: { artifact: manifest.artifactHash.slice(0, 16) },
    desktop: { phase: "unverified", pendingRestart: { artifact: next.artifactHash.slice(0, 16), version: KULO_VERSION } },
  });
  expect(JSON.stringify(selected)).not.toContain(next.id);
  expect(JSON.stringify(selected)).not.toContain(config.dataDir);
});

it.each([false, true])("binds a tracked runtime to the input inventory, including newly added sources, archive=%s", async archive => {
  const { config, entry, manifest, track } = await launched(archive);
  const { appRoot, sourceRoot } = config;
  expect(manifest.files.some(f => f.path === "kulo-build-inputs.json")).toBe(true);
  expect(await inspectRuntimeBuild(config, entry)).toEqual({ worktree: "unverified" });
  await track();
  const inspect = () => inspectRuntimeBuild(config, entry);
  const base = await inspect();
  expect(base).toMatchObject({ worktree: "matched", build: { artifact: manifest.artifactHash.slice(0, 16),
    source: expect.stringMatching(/^[a-f0-9]{16}$/), lock: expect.stringMatching(/^[a-f0-9]{16}$/), sourceMatches: true, lockMatches: true } });
  expect(JSON.stringify(base) + readFileSync(join(appRoot, "kulo-build-inputs.json"), "utf8")).not.toMatch(/index\.ts|node_modules|pnpm-lock|\/Users|sourceRoot|stateDir/);
  write(sourceRoot, "docs/private.md", "not a source");
  write(sourceRoot, "packages/hub/src/credentials.json", "private");
  write(sourceRoot, ".env", "not used");
  expect(await inspect()).toEqual(base);
  const added = write(sourceRoot, "packages/hub/src/fresh.ts", "export const value = 2");
  expect(await inspect()).toMatchObject({ worktree: "different", build: { sourceMatches: false, lockMatches: true } });
  rmSync(added);
  write(sourceRoot, "pnpm-lock.yaml", "different lock");
  expect(await inspect()).toMatchObject({ worktree: "different", build: { sourceMatches: true, lockMatches: false } });
  expect(await inspectRuntimeBuild({ ...config, sourceRoot: undefined }, entry)).toMatchObject({ worktree: "unverified" });
});

it("rejects stale packaging inputs and never matches a changed launch, foreign project, symlink or unsigned proof", async () => {
  const f = fixture();
  const prepared = await packageBuildSource(f.config.sourceRoot, undefined, KULO_VERSION);
  write(f.config.sourceRoot, "pnpm-lock.yaml", "replacement");
  await expect(writeBuildInputs(f.config.appRoot, f.config.sourceRoot, prepared)).rejects.toThrow();
  if (process.platform !== "win32") {
    const lock = join(f.config.sourceRoot, "pnpm-lock.yaml");
    rmSync(lock);
    symlinkSync(write(f.config.dataDir, "outside", "lockfileVersion: '9.0'"), lock);
    await expect(writeBuildInputs(f.config.appRoot, f.config.sourceRoot, prepared)).rejects.toThrow();
  }
  const { config, track, entry } = await launched();
  await track();
  const { appRoot, sourceRoot } = config;
  expect(await inspectRuntimeBuild(config, join(appRoot, "other.js"))).toEqual({ worktree: "unverified" });
  write(sourceRoot, "package.json", JSON.stringify({ name: "unrelated" }));
  expect(await inspectRuntimeBuild(config, entry)).toMatchObject({ worktree: "unverified" });
  write(sourceRoot, "package.json", JSON.stringify({ name: "kulo-monorepo" }));
  if (process.platform !== "win32") {
    const alias = join(config.dataDir, "alias");
    symlinkSync(dirname(sourceRoot), alias, "dir");
    expect(await inspectRuntimeBuild({ ...config, sourceRoot: join(alias, "source") }, entry)).toMatchObject({ worktree: "unverified" });
    rmSync(alias);
    const link = join(sourceRoot, "packages/hub/src/current.ts");
    symlinkSync(entry, link);
    expect(await inspectRuntimeBuild(config, entry)).toMatchObject({ worktree: "unverified" });
    rmSync(link);
  }
  write(appRoot, "kulo-build-inputs.json", "{}");
  expect(await inspectRuntimeBuild(config, entry)).toEqual({ worktree: "unverified" });
  write(appRoot, "dist/runtime.js", "changed");
  expect(await inspectRuntimeBuild(config, entry)).toEqual({ worktree: "unverified" });
});

it("retains only the tracked artifact for older releases without source and lock evidence", async () => {
  const { config, track, entry, manifest } = await launched(false, false);
  await track();
  expect(await inspectRuntimeBuild(config, entry)).toEqual({ worktree: "unverified", build: { artifact: manifest.artifactHash.slice(0, 16) } });
});

it("does not delay delivery or backfill a slow release check, and only inspects the launched artifact once", async () => {
  const { config, entry, track } = await launched();
  await track();
  const read = vi.spyOn(runtimeBuild, "inspectRuntimeBuild").mockImplementation((h, _, scope) => inspectRuntimeBuild(h, entry, scope));
  try {
    const probe = reviewBuildProbe(config)!;
    expect(read).not.toHaveBeenCalled();
    const finish = (task: number) => generationProof({ task, build: probe() }, [], { id: "example", provider: "openai" },
      "high", 64, { systemHash: "system", toolsHash: "tools", messageDigests: [] })(textTurn("done"));
    const first = finish(1);
    expect(first.build).toBeUndefined();
    const verified = await waitFor(probe());
    expect(verified).toMatchObject({ source: expect.any(String), lock: expect.any(String), artifact: expect.any(String) });
    expect(finish(2).build).toEqual(verified);
    expect(first.build).toBeUndefined();
    expect(read).toHaveBeenCalledExactlyOnceWith({ ...config, sourceRoot: undefined }, undefined, "artifact");
  } finally { read.mockRestore(); }
});

it("reaches the worktree probe only through an authorized on-demand environment request", async () => {
  const { config, entry, track } = await launched();
  await track();
  const read = vi.spyOn(runtimeBuild, "inspectRuntimeBuild").mockImplementation(h => inspectRuntimeBuild(h, entry));
  try {
    let details = "";
    const { hub } = await createHubFixture({ config: { customization: config }, orchestrator: [
      "ordinary", toolTurn("kulo_status", { action: "environment" }),
      req => { details = toolResultText(toolResults(req).at(-1)); return "reviewed"; },
    ] });
    await sendAndWait(hub, "hello");
    const cid = +hub.rootConversation.id;
    await expect(inspectRuntime({
      customization: config, harness: hub.harness, localEnvId: "local", environments: [], memoryActive: true,
      background: () => hub.ambientModel.status(),
    }, { cid, first: 999999, path: "acp", tools: [] }, BACKGROUND_CONTEXT)).rejects.toMatchObject({ status: 403 });
    expect(read).not.toHaveBeenCalled();
    await sendAndWait(hub, "检查运行环境");
    expect(read).toHaveBeenCalledTimes(1);
    expect(JSON.parse(details).runtime).toMatchObject({ worktree: "matched", build: { sourceMatches: true, lockMatches: true } });
    expect(details).not.toContain(config.sourceRoot);
    expect(details).not.toContain(config.appRoot);
  } finally { read.mockRestore(); }
});

it("lets Kulo distinguish an ordinary reply from a retry after startup, through the real environment tool", async () => {
  const { config, entry, mgr, attempt } = await launched();
  await mgr.markStopped(attempt.attemptId);
  const inspect = vi.spyOn(runtimeBuild, "inspectRuntimeBuild").mockImplementation((host, _, scope) =>
    inspectRuntimeBuild(host, entry, scope));
  try {
    await withTrackedDesktop(config.dataDir, KULO_VERSION, async save => {
      const catalog = join(config.dataDir, "recovery/catalog.json");
      const raw = JSON.parse(readFileSync(catalog, "utf8"));
      const hash = attempt.manifest.inventoryHash;
      const replacement = (previous: string, target: string) => writeFileSync(catalog,
        JSON.stringify({ ...raw, lastDesktopReplacement: { at: 12345, previous, target } }));
      const record = (extra: object) => save({ delivery: { status: "published", publicationCount: 1, raw: "private reply" }, ...extra });
      const out: string[] = [];
      const { hub } = await createHubFixture({ config: { customization: config }, orchestrator: Array.from({ length: 3 }, () => [
        toolTurn("kulo_status", { action: "environment" }),
        (req: Parameters<typeof toolResults>[0]) => { out.push(toolResultText(toolResults(req).at(-1))); return "checked"; },
      ]).flat() });
      record({});
      const read = () => inspectRuntimeBuild(config, entry);
      expect(await read()).not.toHaveProperty("desktop.lastReplacement");
      replacement("bad", hash);
      const damaged = await read();
      expect(damaged).toMatchObject({ desktop: { phase: "running" } });
      expect(damaged).not.toHaveProperty("desktop.lastReplacement");
      replacement(hash, hash);
      expect(await read()).toMatchObject({ desktop: { lastReplacement: { runtime: "matches_both" } } });
      replacement("a".repeat(64), "b".repeat(64));
      expect(await read()).toMatchObject({ desktop: { lastReplacement: { runtime: "other" } } });
      replacement("a".repeat(64), hash);
      await sendAndWait(hub, "更新后普通回复送到了吗？");
      replacement(hash, "b".repeat(64));
      record({ retryDelivery: { status: "interrupted", interruption: "gateway_unavailable", error: "private error" } });
      await sendAndWait(hub, "刚刚续答的那条呢？");
      record({ attemptId: "stale", retryDelivery: { status: "published", publicationCount: 1 } });
      await sendAndWait(hub, "再核对一下本次启动");
      const [ordinary, retry, stale] = out.map(s => JSON.parse(s).runtime.desktop);
      expect(ordinary).toMatchObject({ phase: "running", delivery: { status: "published" }, originalScenario: "unverified" });
      expect(retry).toMatchObject({ originalScenario: "retry_interrupted", retryDelivery: { interruption: "gateway_unavailable" } });
      expect(stale).toMatchObject({ phase: "unverified", originalScenario: "unverified", delivery: { status: "unverified" } });
      expect(ordinary.lastReplacement).toEqual({ at: 12345, runtime: "matches_target", hint: expect.stringContaining("整包替换") });
      expect(retry.lastReplacement).toMatchObject({ at: 12345, runtime: "matches_previous" });
      expect(stale).not.toHaveProperty("lastReplacement");
      expect(out.join("")).not.toContain(hash);
      expect(out.join("")).not.toMatch(/private reply|private error|attemptId|runtimePid|inventoryHash/);
      expect(out.join("")).not.toContain(config.dataDir);
    });
  } finally {
    inspect.mockRestore();
  }
});
