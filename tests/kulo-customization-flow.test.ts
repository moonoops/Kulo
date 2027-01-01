import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { gunzipSync, gzipSync } from "node:zlib";
import { build as bundle, transform } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { buildWorkerSandboxProfile, createMacSandboxCleanupCommand, defaultProtectedPaths } from "@kulo/env";
import { RecoveryManager, RECOVERY_DATA_VERSION, createReleaseManifest, validateReleaseManifest, verifyRelease,
  writeReleaseManifest } from "@kulo/recovery";
import { APPEARANCE_COLOR_TOKENS, DEFAULT_APPEARANCE_CUSTOMIZATION, appearanceContrast,
  appearanceCustomizationVariables as appVars, appearanceFontStack,
  validateAppearanceCustomization as valApp } from "../packages/protocol/src/appearance";
import { KuloCustomizationService, type KuloCustomizationOptions } from "../packages/hub/src/customization.js";
import { bundledPnpm } from "../packages/hub/src/pnpm-toolchain.js";
import { prepareWebCustomizationPayload as prepPay } from "../packages/hub/src/customization-payload.js";
import { probeCustomizationPayload } from "../packages/hub/src/customization-probe.js";
import { cleanupLocalCustomizationExecutions, createCustomizationSourceArchive as makeArchive,
  createLocalCustomizationRunner, customizationCommand, customizationEnvironment, customizationSourceIdentity as srcId,
  prepareCustomizationSource as prepSrc, type CustomizationRunner } from "../packages/hub/src/customization-source.js";
import { customizationSignatureData as sigData, fetchSignedCustomizationUpdate as fetchUpd,
  readSignedCustomizationUpdate as readUpd } from "../packages/hub/src/customization-updates.js";
import { createCustomizationToolsExtension } from "../packages/hub/src/tools-capability-setup.js";
import { withTrackedDesktop } from "./helpers/tracked-desktop.js";
import { listenServer } from "./helpers/net-ws-harness.js";
import { createGate, readJson, registerCleanup, useTempDir, waitFor, writeFile, writeJson,
  writeTree } from "./helpers/temp-env.js";

const j = path.join;
const [S, P] = [JSON.stringify, JSON.parse];
const caller = { id: "conversation:1", canModify: true };
const CUSTOM = "packages/web/src/custom.ts";
const WEB_CHECKS = ["typecheck", "build", "build:web", "runtime:base-reused", "test", "candidate-test-plan:web-v1",
  "frontend-regression", "host-native:not-rerun", "dev-proxy:not-rerun"];
const WEB_TEST_ARGS = ["packages/web", "--exclude=packages/web/test/voice-dev-proxy.test.ts",
  "tests/kulo-heroui-guard.test.ts", "tests/kulo-typography.test.ts",
  "tests/kulo-form-layout.test.ts", "tests/kulo-input-appearance.test.ts", "tests/kulo-tab-layout.test.ts",
  "tests/kulo-control-appearance.test.ts", "tests/kulo-popover-layout.test.ts", "tests/kulo-focus-appearance.test.ts",
  "tests/kulo-navigation-motion.test.ts", "--maxWorkers=4"];
const PROBE_CHECKS = ["isolated-runtime-start", "http-ui-assets", "settings-contract"];
const ownedPids = new Set<number>();
let cachedBundles: Promise<[string, string, string]> | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const pid of ownedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
  }
  ownedPids.clear();
});

const rd = (f: string) => fs.readFileSync(f, "utf8");
const ex = (f: string) => fs.existsSync(f);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const ok = (...xs: unknown[]) => xs.forEach((x) => expect(x).toBe(true));
const no = (...xs: unknown[]) => xs.forEach((x) => expect(x).toBe(false));
const sha256 = (d: string | Buffer) => createHash("sha256").update(d).digest("hex");
const failCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const noExec = (dir: string) => eq(fs.readdirSync(j(dir, "customizations/executions")), []);
const pendingOf = async (r: RecoveryManager) => (await r.inspect()).pending;
const sOps = (svc: KuloCustomizationService) => ({
  prep: (id: string) => svc.prepare({ summary: id, commandId: id }, caller),
  read: (sid: string, f: string) => svc.read(sid, f, caller),
  write: (sid: string, f: string, c: string, rev: number) => svc.write(sid, f, c, rev, caller),
  val: async (sid: string) => {
    await svc.executeReview(sid, caller, (await svc.review(sid, caller)).scope);
    return svc.executeReview(sid, caller, (await svc.review(sid, caller)).scope);
  },
  inst: (name?: string) => svc.installOfficial(name, caller),
  stat: (who = caller) => svc.status(who),
  canc: (sid: string) => svc.cancel(sid, caller),
});

const git = (root: string, args: string[]) =>
  execFileSync("/usr/bin/git", ["-C", root, "-c", "user.name=F", "-c", "user.email=f@e.inv", "-c", "commit.gpgsign=false",
    ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
const commitAll = (root: string, msg: string) => {
  git(root, ["add", "."]);
  git(root, ["commit", "-m", msg]);
  return git(root, ["rev-parse", "HEAD"]);
};

const runtimeJs = (label: string) =>
  `import http from 'node:http';export async function runDesktopRuntime({keyStore}){
    const key=await keyStore.getOrCreateKey('probe');
    if(key.length!==32 || !key.equals(await keyStore.getOrCreateKey('probe',false))) throw Error('probe key unavailable');
    const s=http.createServer((q,r)=>{if(q.url==='/api/settings'){r.setHeader('Content-Type','application/json');r.end(JSON.stringify({blocks:{fixture:{}},label:${S(label)}}));}else if(q.url==='/app.js'){r.setHeader('Content-Type','application/javascript');r.end('document.getElementById("root").textContent="ready"');}else{r.setHeader('Content-Type','text/html');r.end('<div id="root"></div><script type="module" src="/app.js"></script>');}});s.listen(0,'127.0.0.1',()=>process.send({type:'ready',url:'http://127.0.0.1:'+s.address().port,token:'a'.repeat(64)}));process.on('message',m=>{if(m.type==='shutdown')s.close(()=>process.exit(0));});}`;
const writePayload = (root: string, label: string) => writeTree(root, {
  "package.json": '{"type":"module","name":"kulo-payload"}', "dist/runtime.js": runtimeJs(label),
  "web/dist/index.html": '<div id="root"></div><script type="module" src="/app.js"></script>',
  "web/dist/app.js": "document.getElementById('root').textContent=" + S(label), "bin/health": ["#!/bin/sh\nexit 0\n",
    0o700],
});
async function startHttp(handler: http.RequestListener) {
  const srv = http.createServer(handler);
  return { srv, url: `http://127.0.0.1:${await listenServer(srv, 0, "127.0.0.1")}/latest.json` };
}

async function flowFx(opts: { dirty?: boolean; authorizeReview?: KuloCustomizationOptions["authorizeReview"] } = {}) {
  const root = useTempDir("k-cf-");
  const [dataDir, base, srcDir, inbox] = ["data", "base", "src", "upd"].map((d) => j(root, d)) as [string, string, string,
    string];
  writeTree(srcDir, {
    "package.json": '{"name":"kulo-monorepo","private":true}', "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    [CUSTOM]: "export const value = 'original';\n", "packages/hub/src/settings.ts": "const doc = defineDoc({ kind: 'kulo.fixture', version: 1, initial: () => ({}) });\n",
  });
  git(srcDir, ["init"]);
  const source = { directory: srcDir, commit: commitAll(srcDir, "base"), version: "0.1.0" };
  if (opts.dirty) writeFile(j(srcDir, "packages/web/src/dirty.ts"), "export const kept = true;\n");
  const ident = await srcId(srcDir);
  writePayload(base, "original");
  const recovery = new RecoveryManager(dataDir, { shellVersion: "0.1.0" });
  const man = await createReleaseManifest(base, { kind: "official", version: "0.1.0", shellVersion: "0.1.0",
    sourceCommit: source.commit, sourceTreeHash: ident.treeHash });
  writeReleaseManifest(base, man);
  await recovery.initializeBaseline(base, man);
  const runner: CustomizationRunner = {
    build: vi.fn(async ({ sourceRoot, outputRoot }) => {
      writePayload(outputRoot, rd(j(sourceRoot, CUSTOM)));
      return { checks: [...WEB_CHECKS] };
    }),
    probe: vi.fn(async ({ workRoot, payloadRoot, runtimeEntry, webDir }) => {
      const pDir = j(workRoot, "probe");
      fs.mkdirSync(pDir, { recursive: true });
      await probeCustomizationPayload({ payloadRoot, runtimeEntry, webDir, dataDir: pDir, timeoutMs: 10_000 });
      return { checks: [...PROBE_CHECKS] };
    }),
  };
  const keys = generateKeyPairSync("ed25519");
  const trustedKeys = { fixture: keys.publicKey.export({ format: "pem", type: "spki" }).toString() };
  fs.mkdirSync(inbox);
  const svc = new KuloCustomizationService({ dataDir, source, recovery, runner, shellVersion: "0.1.0",
    authorizeReview: opts.authorizeReview ?? (async () => true),
    trustedUpdateKeys: trustedKeys, updateInboxRoot: inbox });
  registerCleanup(() => svc.close());
  return { root, dataDir, source, recovery, runner, svc, keys, trustedKeys, inbox, ...sOps(svc) };
}
type FlowFx = Awaited<ReturnType<typeof flowFx>>;

const mkSvc = (cfg: Omit<KuloCustomizationOptions, "authorizeReview">) => {
  const s = new KuloCustomizationService({ authorizeReview: async () => true, ...cfg });
  registerCleanup(() => s.close());
  return { svc: s, ...sOps(s) };
};
async function signedUpd(f: FlowFx, name: string,
  opts: { sourceCommit?: string; label?: string; sourceArchive?: boolean; dataVersion?: number; storageFormat?: "protected-sqlite-v1" } = {}) {
  const [root, output] = [j(f.inbox, name), j(f.inbox, name, "payload")];
  writePayload(output, opts.label ?? "official");
  const src = opts.sourceArchive ? await makeArchive(f.source.directory, j(output, "kulo-source.json.gz"),
    { version: "0.2.0" }) : undefined;
  if (src) writeJson(j(output, "kulo-source.json"), src, 0o644);
  const dv = opts.dataVersion ? { dataVersion: opts.dataVersion, minDataVersion: 2,
    maxDataVersion: opts.dataVersion } : {};
  const manifest = await createReleaseManifest(output, { kind: "official", version: "0.2.0",
    ...(opts.storageFormat && { storageFormat: opts.storageFormat }),
    sourceCommit: opts.sourceCommit, sourceTreeHash: src?.treeHash, shellVersion: "0.1.0", ...dv });
  const envelope = { formatVersion: 1, keyId: "fixture", manifest, signature: sign(null, sigData(manifest),
    f.keys.privateKey).toString("base64") };
  writeJson(j(root, "kulo-update.json"), envelope, 0o644);
  return { root, output, manifest, envelope };
}
async function prepEdit(ops: ReturnType<typeof sOps>, id: string, content = "export const value='c';\n") {
  const s = await ops.prep(id);
  const r = await ops.read(s.id, CUSTOM);
  await ops.write(s.id, r.path, content, r.revision);
  return s;
}
async function stageEdit(ops: ReturnType<typeof sOps>, id: string, content: string) {
  const session = await prepEdit(ops, id, content);
  return { session, staged: await ops.val(session.id) };
}
async function activate(rec: RecoveryManager, stop = true) {
  const l = await rec.prepareLaunch();
  await rec.markReady(l.attemptId);
  if (stop) await rec.markStopped(l.attemptId);
  return l;
}

describe("self-customization & official update flow", () => {
  it("starts each desktop probe with fresh state and no system key store", async () => {
    const root = useTempDir("kulo-probe-"), payloadRoot = j(root, "payload"), dataDir = j(root, "data");
    writePayload(payloadRoot, "web");
    writeFile(j(dataDir, "sentinel"), "unrelated");
    const entry = j(payloadRoot, "dist/runtime.js");
    writeFile(entry, `import fs from "node:fs";
      if (fs.readdirSync(process.env.KULO_DESKTOP_DATA_DIR).length) throw Error("shared state");
      fs.writeFileSync("test-state", "probe");\n` + rd(entry));
    for (let i = 0; i < 2; i++) await probeCustomizationPayload({ payloadRoot, runtimeEntry: "dist/runtime.js",
      webDir: "web/dist", dataDir, timeoutMs: 5000 });
    eq(fs.readdirSync(dataDir), ["sentinel"]);
  });

  it("runs lazy tool entry, preserves dirty source, validates payloads", async () => {
    const f = await flowFx({ dirty: true });
    writeTree(f.source.directory, { "integrations/local/.venv/large": "x", ".env": "x" });
    const svcFn = vi.fn(async () => f.svc);
    const ext = createCustomizationToolsExtension({ service: svcFn, caller: async () => caller });
    eq(ext.tools?.map((t) => t.name), ["kulo_customization", "kulo_official_update"]);
    expect(svcFn).not.toHaveBeenCalled();
    const tool = ext.tools!.find((t) => t.name === "kulo_customization")!;
    const inv = async (action: string, req?: unknown) => {
      const args = req === undefined ? { action } : { action, request: typeof req === "string" ? req : S(req) };
      const out = await tool.execute(args as never, { callId: "t", conversationId: 1 } as unknown as ToolExecutionApi,
        ctx);
      return P((out.output![0] as { text: string }).text);
    };

    mo(await inv("status"), { hasPendingUpdate: false, officialUpdatesAvailable: false });
    expect(f.runner.build).not.toHaveBeenCalled();
    const s = await inv("prepare", { summary: "feat" });
    mo(await f.read(s.id, "packages/web/src/dirty.ts"), { content: "export const kept = true;\n" });
    const r = await inv("read", { session_id: s.id, path: CUSTOM });
    const w1 = await inv("write", { session_id: s.id, path: r.path, content: "export const value = 'custom';\n",
      expected_revision: r.revision });
    await f.write(s.id, "packages/web/src/new-feature.ts", "export const feature = true;\n", w1.revision);
    mo(await inv("validate", { session_id: s.id }), { status: "confirmation_unavailable" });
    expect(f.runner.build).not.toHaveBeenCalled();
    const review = await f.svc.review(s.id, caller);
    expect(review.diff).toContain("export const value = 'custom';");
    mo(await f.svc.executeReview(s.id, caller, review.scope), { status: "validated" });
    expect(await pendingOf(f.recovery)).toBeFalsy();
    const stage = await f.svc.review(s.id, caller);
    expect(stage.scope.artifact?.hash).toBeTruthy();
    await failCode(f.svc.executeReview(s.id, caller, review.scope), "customization_review_changed");
    expect(await pendingOf(f.recovery)).toBeFalsy();
    mo(await f.svc.executeReview(s.id, caller, stage.scope), { status: "pending", result: "准备完成，下次打开时生效。" });

    const st = await f.recovery.inspect();
    eq([st.current?.manifest.kind, st.pending?.manifest.kind], ["official", "custom"]);
    eq(st.pending?.manifest.checks, expect.arrayContaining([...WEB_CHECKS, "validation-base:" + st.baseline!.id]));
    expect(f.runner.build).toHaveBeenCalledOnce();
    expect(f.runner.probe).toHaveBeenCalledOnce();
    mo(vi.mocked(f.runner.build).mock.calls[0]![0], { basePayloadRoot: st.baseline!.root,
      baseReleaseId: st.baseline!.id });
    const rev = readJson<{ changes: Array<{ path: string }> }>(f.dataDir, "customizations/revisions",
      st.pending!.manifest.customizationRevision! + ".json");
    eq(rev.changes.map((c) => c.path), [CUSTOM, "packages/web/src/new-feature.ts"]);
    no(ex(j(f.dataDir, "staging/customization", s.id)), ex(j(f.dataDir, "hub/kulo.sqlite")));
    expect(rd(j(f.source.directory, CUSTOM))).toContain("original");

    svcFn.mockClear();
    for (const [a, q] of [
      ["unknown", undefined], ["status", { session_id: null }], ["status", { session_id: "" }], ["prepare", "[]"], ["prepare", { summary: "bad", caller: { canModify: true } }],
      ["write", { session_id: s.id, path: "x", content: "x", expected_revision: 1, workspace: "/etc" }], ["status",
        " ".repeat(2 * 1024 * 1024 + 1)],
    ] as const) await failCode(inv(a, q), "invalid_customization_request");
    expect(svcFn).not.toHaveBeenCalled();
  });

  it("binds a completed trial to its exact Web edits, fresh validation and separate consent", async () => {
    const seen: string[] = [];
    const f = await flowFx({ authorizeReview: async ({ diff, scope }) => {
      expect(diff).toContain("候选  通过 2，失败 1");
      expect(diff).toContain("+export const value = 'returned';");
      seen.push(scope.operation);
      return true;
    } });
    const original = rd(j(f.source.directory!, CUSTOM)), trialId = randomUUID();
    const proposal = { format: "kulo-source-v1" as const, edits: [
      { path: CUSTOM, before: sha256(original), find: "original", replace: "returned" },
    ] };
    const actor = { ...caller, evolverBinding: "evolver", resolveTrial: async () =>
      ({ digest: sha256(S(proposal)), proposal, summary: "候选  通过 2，失败 1" }) };
    const input = { commandId: "from-trial", summary: "带回修订", trialId };
    const { id } = await f.svc.prepare(input, actor);
    mo(await f.svc.status(actor, id), { session: { status: "prepared", trialId, changedFiles: [CUSTOM] } });
    expect(f.runner.build).not.toHaveBeenCalled();
    const validation = await f.svc.review(id, actor);
    eq(validation.scope.operation, "validate");
    await f.svc.executeReview(id, actor, validation.scope);
    eq(await pendingOf(f.recovery), null);
    const apply = await f.svc.review(id, actor);
    eq(apply.scope.operation, "apply");
    await expect(f.svc.executeReview(id, actor, validation.scope)).rejects.toThrow();
    await f.svc.executeReview(id, actor, apply.scope);
    eq(seen, ["validate", "apply"]);
    eq((await pendingOf(f.recovery))?.manifest.artifactHash, apply.scope.artifact!.hash);
    eq(rd(j(f.source.directory!, CUSTOM)), original);
  });

  it("leaves no partial Web draft on a stale or mixed proposal and forgets trial attribution on manual edits", async () => {
    const f = await flowFx();
    const original = rd(j(f.source.directory!, CUSTOM));
    const edit = { path: CUSTOM, before: sha256(original), find: "original", replace: "returned" };
    const edits = [edit, { ...edit, path: "packages/hub/src/settings.ts" }];
    const actor = { ...caller, evolverBinding: "evolver", resolveTrial: async () =>
      ({ digest: sha256(S(edits)), proposal: { format: "kulo-source-v1" as const, edits }, summary: "checked" }) };
    const input = { commandId: "mixed", summary: "修改", trialId: randomUUID() };
    await expect(f.svc.prepare(input, actor)).rejects.toThrow();
    edits.splice(0, 2, { ...edit, before: sha256("old") });
    await expect(f.svc.prepare(input, actor)).rejects.toThrow();
    expect((await f.svc.status(actor)).session).toBeUndefined();
    edits[0] = edit;
    const { id, revision } = await f.svc.prepare(input, actor);
    edits[0] = { ...edit, replace: "different" };
    await expect(f.svc.review(id, actor)).rejects.toThrow();
    edits[0] = edit;
    await f.svc.write(id, CUSTOM, "export const value='another';\n", revision, actor);
    expect((await f.svc.status(actor, id)).session?.trialId).toBeUndefined();
    expect((await f.svc.review(id, actor)).diff).not.toContain("checked");
    expect(f.runner.build).not.toHaveBeenCalled();
    eq(await pendingOf(f.recovery), null);
  });

  it("starts the next Evolver review from the last applied change and carries both edits forward", async () => {
    const f = await flowFx();
    const first = "export const value = 'first';\n", second = first.replace("first", "second");
    const other = "packages/web/src/kept.ts";
    const s = await f.prep("first");
    const w = await f.write(s.id, CUSTOM, first, s.revision);
    await f.write(s.id, other, "export const keep = true;\n", w.revision);
    await f.val(s.id);
    const v1 = await activate(f.recovery);
    const actor = { ...caller, evolverBinding: "evolver" };
    const inspect = await f.prep("inspect");
    const src = await f.svc.proposalSource(inspect.id, actor);
    mo(await src.inspect({ path: CUSTOM }), { content: first });
    eq(inspect.changedFiles, []);
    await failCode(f.svc.review(inspect.id, actor), "customization_unchanged");
    const proposal = await src.propose([{ path: CUSTOM, find: "first", replace: "second" }]);
    eq(proposal.edits[0]!.before, sha256(first));
    const reviewer = { ...actor, resolveTrial: async () => ({ proposal, digest: sha256(S(proposal)), summary: "checked" }) };
    const draft = await f.svc.prepare({ commandId: "next", summary: "next", trialId: randomUUID() }, reviewer);
    eq(draft.changedFiles, [CUSTOM]);
    for (const op of ["validate", "apply"]) {
      const { diff, scope, changedFiles } = await f.svc.review(draft.id, reviewer);
      eq([scope.operation, changedFiles], [op, [CUSTOM]]);
      expect(diff).toContain("-" + first + "+" + second);
      expect(diff).not.toMatch(/original|kept\.ts/);
      await f.svc.executeReview(draft.id, reviewer, scope);
    }
    const v2 = await activate(f.recovery);
    await signedUpd(f, "upgrade", { sourceArchive: true });
    mo(await f.inst("upgrade"), { status: "pending" });
    const upgraded = (await pendingOf(f.recovery))!;
    expect(rd(j(upgraded.root, "web/dist/app.js"))).toContain("second");
    await f.recovery.rollback(v2.releaseId);
    eq((await activate(f.recovery)).releaseId, v2.releaseId);
    const third = await f.prep("third");
    eq((await f.read(third.id, CUSTOM)).content, second);
    eq((await f.read(third.id, other)).content, "export const keep = true;\n");
    await f.canc(third.id);
    await f.recovery.rollback(v1.releaseId);
    eq((await activate(f.recovery)).releaseId, v1.releaseId);
    eq((await f.read((await f.prep("after-rollback")).id, CUSTOM)).content, first);
  });

  it("drops a reverted local edit from future upgrades", async () => {
    const f = await flowFx();
    const original = rd(j(f.source.directory, CUSTOM));
    await stageEdit(f, "edit", original.replace("original", "mine"));
    await activate(f.recovery);
    await stageEdit(f, "restore", original);
    expect((await pendingOf(f.recovery))!.manifest.customizationRevision).toBeUndefined();
    await activate(f.recovery);
    await signedUpd(f, "clean");
    mo(await f.inst("clean"), { status: "pending" });
    eq((await pendingOf(f.recovery))!.manifest.kind, "official");
    expect(f.runner.build).toHaveBeenCalledTimes(2);
  });

  it("keeps a reviewed Web build inactive when the owner cancels at the host", async () => {
    const authorizeReview = vi.fn<NonNullable<KuloCustomizationOptions["authorizeReview"]>>()
      .mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const f = await flowFx({ authorizeReview });
    const { id } = await prepEdit(f, "local-owner");
    const build = await f.svc.review(id, caller);
    await f.svc.executeReview(id, caller, build.scope);
    const apply = await f.svc.review(id, caller);
    await failCode(f.svc.executeReview(id, caller, apply.scope), "customization_owner_cancelled");
    eq(authorizeReview.mock.calls.map(([r]) => r.scope), [build.scope, apply.scope]);
    eq(authorizeReview.mock.calls[1]![0].diff, build.diff);
    eq(await pendingOf(f.recovery), null);
    eq((await f.stat()).session?.status, "validated");
  });

  it("does not build after a local refusal or an edit while the owner is reading the diff", async () => {
    const authorizeReview = vi.fn<KuloCustomizationOptions["authorizeReview"]>().mockResolvedValueOnce(false);
    const f = await flowFx({ authorizeReview });
    const { id } = await prepEdit(f, "review-source");
    const { scope, diff } = await f.svc.review(id, caller);
    await failCode(f.svc.executeReview(id, caller, scope), "customization_owner_cancelled");
    eq(authorizeReview.mock.calls[0]![0], { scope, diff });
    authorizeReview.mockImplementationOnce(async () => {
      fs.appendFileSync(j(f.dataDir, "staging/customization", id, "source", CUSTOM), "// subsequent edit\n");
      return true;
    });
    await failCode(f.svc.executeReview(id, caller, scope), "customization_review_changed");
    expect(f.runner.build).not.toHaveBeenCalled();
    eq(await pendingOf(f.recovery), null);
    eq(rd(j(f.source.directory, CUSTOM)), "export const value = 'original';\n");
  });

  it("rejects source or payload changes between independent review steps", async () => {
    const f = await flowFx();
    const s = await f.prep("two-reviews");
    const edited = await f.write(s.id, CUSTOM, "export const value = 'first';\n", s.revision);
    const review = await f.svc.review(s.id, caller);
    await f.write(s.id, CUSTOM, "export const value = 'second';\n", edited.revision);
    await failCode(f.svc.executeReview(s.id, caller, review.scope), "customization_review_changed");
    expect(f.runner.build).not.toHaveBeenCalled();
    const current = await f.svc.review(s.id, caller);
    await f.svc.executeReview(s.id, caller, current.scope);
    const stage = await f.svc.review(s.id, caller);
    const file = j(f.dataDir, "staging/customization", s.id, "payload", "dist/runtime.js");
    const payload = rd(file);
    fs.appendFileSync(file, "\n// changed");
    await expect(f.svc.executeReview(s.id, caller, stage.scope)).rejects.toThrow();
    expect(await pendingOf(f.recovery)).toBeFalsy();
    fs.writeFileSync(file, payload);
    const base = (await f.recovery.inspect()).baseline!;
    fs.appendFileSync(j(base.root, "web/dist/app.js"), "\n// baseline changed");
    await expect(f.svc.executeReview(s.id, caller, stage.scope)).rejects.toThrow();
    expect(await pendingOf(f.recovery)).toBeFalsy();
  });

  it("reads back the approved artifact by session after a fresh draft without replaying work", async () => {
    const f = await flowFx();
    const { session, staged } = await stageEdit(f, "first", "export const value='approved';\n");
    const approved = (await f.recovery.inspect()).pending!;
    const next = await f.prep("next");
    const tool = (who: typeof caller) => createCustomizationToolsExtension({ service: () => f.svc, caller: () => who })
      .tools!.find(t => t.name === "kulo_customization")!;
    const lookup = async (who = caller) => {
      const out = await tool(who).execute({ action: "status", request: S({ session_id: session.id }) } as never,
        { callId: "readback", conversationId: 1 } as unknown as ToolExecutionApi, ctx);
      return P((out.output![0] as { text: string }).text);
    };
    mo(await f.stat(), { session: { id: next.id } });
    const artifact = approved.manifest.artifactHash.slice(0, 16);
    mo(await lookup(), { session: { id: session.id, applicationState: "pending", releaseId: staged.releaseId, artifact } });
    await failCode(lookup({ id: "conversation:other", canModify: false }), "customization_session_missing");
    await withTrackedDesktop(f.dataDir, "0.1.0", async record => {
      record({ delivery: { status: "published", publicationCount: 1 }, retryDelivery: { status: "failed" } });
      const running = await lookup();
      mo(running, { session: { id: session.id, applicationState: "active", artifact } });
      expect(S(running)).not.toMatch(/publicationCount|retryDelivery|inventoryHash|runtimePid|attemptId/);
      expect(S(running)).not.toContain(f.dataDir);
      // An unrelated reply or a stale launch receipt cannot prove this proposal worked.
      record({ attemptId: "previous" });
      mo(await lookup(), { session: { applicationState: "unverified" } });
      record({});
      fs.chmodSync(j(approved.root, "web/dist/app.js"), 0o644);
      fs.appendFileSync(j(approved.root, "web/dist/app.js"), "\n// changed after launch");
      mo(await lookup(), { session: { applicationState: "unverified" } });
    });
    expect(f.runner.build).toHaveBeenCalledOnce();
    expect(f.runner.probe).toHaveBeenCalledOnce();
    mo(await f.stat(), { session: { id: next.id } });
  }, 20_000);

  it.each(["pending", "active"])("withdraws only the selected %s Web change after separate owner review", async phase => {
    const authorize = vi.fn<KuloCustomizationOptions["authorizeReview"]>().mockResolvedValue(true);
    const f = await flowFx({ authorizeReview: authorize });
    const { id } = await prepEdit(f, "restore", "export const value = 'approved';\n");
    const baseline = (await f.recovery.inspect()).current!;
    await f.val(id);
    const next = (await pendingOf(f.recovery))!;
    const active = phase === "active";
    const live = active ? await f.recovery.prepareLaunch() : undefined;
    if (live) await f.recovery.markReady(live.attemptId);
    const review = () => f.svc.review(id, caller, "withdraw");
    await failCode(f.svc.review(id, { ...caller, id: "other" }, "withdraw"), "customization_session_missing");
    await failCode(f.svc.review(id, caller), "customization_not_ready");
    const { scope, diff } = await review();
    mo(scope, { operation: "withdraw", baseReleaseId: next.id, artifact: { releaseId: baseline.id } });
    expect(diff).toContain("-export const value = 'approved';");
    expect(diff).toContain("+export const value = 'original';");
    const before = await f.recovery.inspect();
    authorize.mockResolvedValueOnce(false);
    await failCode(f.svc.executeReview(id, caller, scope), "customization_owner_cancelled");
    eq(await f.recovery.inspect(), before);
    const accepted = await f.svc.executeReview(id, caller, scope);
    expect(accepted.result).toContain(active ? "下次启动" : "已撤回");
    const after = await f.recovery.inspect();
    eq(after.current?.id, active ? next.id : baseline.id);
    eq(after.pending?.id, active ? baseline.id : undefined);
    eq(after.session, before.session);
    expect(after.releases.find(r => r.id === next.id)?.withdrawnAt).toBeDefined();
    await expect(f.svc.executeReview(id, caller, scope)).rejects.toThrow();
    eq(authorize.mock.calls.map(([r]) => r.scope.operation), ["validate", "apply", "withdraw", "withdraw"]);
    if (live) {
      mo(await f.svc.status(caller, id), { session: { withdrawalPending: true } });
      await f.recovery.markStopped(live.attemptId);
    }
    const reloaded = await f.recovery.prepareLaunch();
    eq(reloaded.releaseId, baseline.id);
    await f.recovery.markReady(reloaded.attemptId);
    await f.recovery.markStopped(reloaded.attemptId);
    mo(await f.svc.status(caller, id), { session: { applicationState: "reverted" } });
  }, 20_000);

  it("restores the prior queued Web change without resurrecting a stale decision or touching other files", async () => {
    const f = await flowFx(), s1 = await f.prep("first-edit");
    const other = "packages/web/src/kept.ts";
    const w = await f.write(s1.id, other, "export const keep = 'mine';\n", s1.revision);
    await f.write(s1.id, CUSTOM, "export const value = 'first';\n", w.revision);
    await f.val(s1.id);
    const first = await pendingOf(f.recovery);
    const s2 = await prepEdit(f, "second-edit", "export const value = 'second';\n");
    await f.val(s2.id);
    const second = await pendingOf(f.recovery);
    const cleanup = await f.recovery.gc();
    expect(cleanup.removed).not.toContain(first!.id);
    await failCode(f.svc.review(s1.id, caller, "withdraw"), "customization_review_changed");
    const { scope, diff, changedFiles } = await f.svc.review(s2.id, caller, "withdraw");
    eq(changedFiles, [CUSTOM]);
    expect(diff).toContain("-export const value = 'second';\n+export const value = 'first';");
    expect(diff).not.toMatch(/kept\.ts|original/);
    const step = scope.withdrawal!;
    await f.svc.executeReview(s2.id, caller, scope);
    eq((await pendingOf(f.recovery))?.id, first!.id);
    await failCode(f.recovery.withdrawCustomization(step), "base_release_changed");
    eq((await activate(f.recovery)).releaseId, first!.id);
    const view = await f.prep("read-returned");
    expect((await f.read(view.id, other)).content).toContain("mine");
    expect((await f.read(view.id, CUSTOM)).content).toContain("first");
    mo(await f.svc.status(caller, s2.id), { session: { id: s2.id, releaseId: second!.id, applicationState: "reverted" } });
  }, 20_000);

  it("checks the selection and the full restoration copy again inside the withdrawal commit", async () => {
    const f = await flowFx(), s = await prepEdit(f, "stale-withdraw");
    await f.val(s.id);
    const old = (await f.recovery.inspect()).current!;
    const { scope } = await f.svc.review(s.id, caller, "withdraw");
    const { output, manifest } = await signedUpd(f, "new-selection");
    const choose = async () => { await f.recovery.stageRelease(output, manifest, { schedule: true }); };
    await failCode(f.svc.executeReview(s.id, caller, scope, choose), "base_release_changed");
    eq((await pendingOf(f.recovery))?.id, manifest.id);
    await f.recovery.schedule(scope.baseReleaseId);
    const before = await f.recovery.inspect();
    const damage = async () => { writeFile(j(old.root, "web/dist/app.js"), "changed"); };
    await expect(f.svc.executeReview(s.id, caller, scope, damage)).rejects.toThrow();
    eq(await f.recovery.inspect(), before);
  }, 20_000);

  it.each(["before", "after"])("keeps the approved identity if a handoff stops %s the recovery commit", async at => {
    const f = await flowFx(), session = await prepEdit(f, "handoff", "export const value = 'approved';\n");
    const { id } = session;
    await f.svc.executeReview(id, caller, (await f.svc.review(id, caller)).scope);
    const approved = (await f.svc.review(id, caller)).scope;
    const expected = approved.artifact!.releaseId;
    const commit = f.recovery.stageRelease.bind(f.recovery);
    const handoff = vi.spyOn(f.recovery, "stageRelease").mockImplementationOnce(async (...args) => {
      if (at === "after") await commit(...args);
      throw new Error("lost handoff response");
    });
    await expect(f.svc.executeReview(id, caller, approved)).rejects.toThrow("lost handoff response");
    await f.svc.close();

    const recovery = new RecoveryManager(f.dataDir, { shellVersion: "0.1.0" });
    const rest = mkSvc({ dataDir: f.dataDir, recovery, runner: f.runner, source: f.source });
    const lookup = () => rest.svc.status(caller, id);
    mo(await lookup(), { session: { id, releaseId: expected, status: "submitted",
      applicationState: at === "after" ? "pending" : "unverified" } });
    await failCode(rest.svc.executeReview(id, caller, approved), "customization_not_ready");
    eq((await pendingOf(recovery))?.id, at === "after" ? expected : undefined);
    if (at === "after") {
      await withTrackedDesktop(f.dataDir, "0.1.0", async record => {
        record({});
        mo(await lookup(), { session: { applicationState: "active", artifact: approved.artifact!.hash.slice(0, 16) } });
      });
    }
    expect(handoff).toHaveBeenCalledOnce();
    expect(f.runner.build).toHaveBeenCalledOnce();
    expect(f.runner.probe).toHaveBeenCalledOnce();
  });

  it.each(["pending", "running"])("remembers explicit withdrawal of a %s release across another launch", async phase => {
    const f = await flowFx();
    const original = (await activate(f.recovery)).releaseId;
    const { session, staged } = await stageEdit(f, "withdraw", "export const value = 'revised';\n");
    if (phase === "running") eq((await activate(f.recovery)).releaseId, staged.releaseId);
    await f.svc.close();
    await f.recovery.rollback(original);
    const recovery = new RecoveryManager(f.dataDir, { shellVersion: "0.1.0" });
    eq((await activate(recovery)).releaseId, original);
    const rest = mkSvc({ dataDir: f.dataDir, recovery });
    mo(await rest.svc.status(caller, session.id), { currentReleaseId: original, pendingReleaseId: null,
      session: { id: session.id, releaseId: staged.releaseId, applicationState: "reverted" } });
    if (phase === "running") {
      // A new manual selection is valid; a normal start must not silently undo withdrawal.
      await recovery.rollback(staged.releaseId);
      eq((await activate(recovery)).releaseId, staged.releaseId);
      mo(await rest.svc.status(caller, session.id), { session: { applicationState: "not_running" } });
    }
  });

  it("does not automatically reapply a withdrawn customization if the restored program fails", async () => {
    const f = await flowFx();
    const original = (await activate(f.recovery)).releaseId;
    const { staged } = await stageEdit(f, "fallback", "export const value = 'withdrawn';\n");
    eq((await activate(f.recovery)).releaseId, staged.releaseId);
    await f.recovery.rollback(original);
    const next = await f.recovery.prepareLaunch();
    eq(next.releaseId, original);
    const fallback = await f.recovery.markFailed(next.attemptId, new Error("restored program unavailable"));
    expect(fallback?.id).not.toBe(staged.releaseId);
  });

  it("distinguishes selected, stopped and reverted versions across restarts without leaks", async () => {
    const f = await flowFx();
    const base = (await f.recovery.inspect()).baseline!;
    const { session, staged } = await stageEdit(f, "app-state", "export const value='app';\n");
    mo(await f.stat(), { currentReleaseId: base.id, pendingReleaseId: staged.releaseId, session: { id: session.id,
      status: "pending", applicationState: "pending" } });
    const sFile = j(f.dataDir, "customizations/sessions", session.id + ".json");
    const persisted = rd(sFile);
    await f.svc.close();

    const rec = new RecoveryManager(f.dataDir, { shellVersion: "0.1.0" });
    const rest = mkSvc({ dataDir: f.dataDir, recovery: rec });
    const launch = await activate(rec, false);
    const snap = () => (fs.readdirSync(f.dataDir, { recursive: true }) as string[]).sort().map((rel) => {
      const st = fs.lstatSync(j(f.dataDir, rel));
      return { rel, mtimeMs: st.mtimeMs, size: st.size, content: st.isFile() ? sha256(fs.readFileSync(j(f.dataDir,
        rel))) : null };
    });
    const before = snap();
    mo(await rest.stat(), { currentVersion: base.manifest.version, currentReleaseId: staged.releaseId,
      pendingReleaseId: null, session: { id: session.id, status: "pending", applicationState: "unverified" } });
    const other = await rest.stat({ id: "conversation:other", canModify: false });
    no(Object.hasOwn(other, "session"), S(other).includes(session.id));
    eq(snap(), before);

    await rec.markFailed(launch.attemptId, new Error("late fail"));
    mo(await rest.stat(), { currentReleaseId: base.id, pendingReleaseId: null, session: { id: session.id,
      releaseId: staged.releaseId, status: "pending", applicationState: "reverted" } });
    eq(rd(sFile), persisted);

    const f2 = await flowFx();
    const r2 = await stageEdit(f2, "sup", "export const value='next';\n");
    await activate(f2.recovery);
    const upd = await signedUpd(f2, "sup-rel");
    const next = await f2.recovery.stageRelease(upd.output, upd.manifest, { schedule: true,
      expectedBaseId: r2.staged.releaseId });
    mo(await f2.stat(), { currentReleaseId: r2.staged.releaseId, pendingReleaseId: next.id, session: { id: r2.session.id,
      applicationState: "not_running" } });
    await activate(f2.recovery);
    mo(await f2.stat(), { currentVersion: "0.2.0", currentReleaseId: next.id, pendingReleaseId: null,
      session: { id: r2.session.id, releaseId: r2.staged.releaseId, applicationState: "inactive" } });
  });

  it("enforces path, caller, revision, mutation, race, retention, probe guards", async () => {
    const f = await flowFx();
    await failCode(f.svc.prepare({ summary: "no", commandId: "bad" }, { id: "worker:1", canModify: false }),
      "customization_forbidden");
    const s = await f.prep("auth");
    await failCode(f.svc.read(s.id, CUSTOM, { id: "conversation:2", canModify: true }), "customization_session_missing");
    for (const file of ["../outside", "/etc/passwd", "packages/web/src/../../secret"]) await expect(f.write(s.id, file,
      "x", s.revision)).rejects.toBeInstanceOf(Error);
    for (const file of [
      "packages/hub/src/settings.ts", "packages/env/src/isolation.ts", "packages/protocol/src/kulo.ts", "packages/recovery/src/index.ts",
      "packages/hub/src/customization-source.ts", "packages/hub/native/macos-worker-cleanup.c", "packages/desktop/scripts/package.mjs",
      "tests/kulo-heroui-guard.test.ts", "tests/helpers/typography.ts", "vitest.config.ts", "packages/web/vite.config.ts", "packages/web/package.json",
    ]) await failCode(f.write(s.id, file, "x", s.revision), "customization_path_protected");
    await failCode(f.write(s.id, CUSTOM, "new", s.revision + 1), "customization_revision_conflict");

    let rev = s.revision;
    for (const [file, content] of [
      ["packages/web/src/view.tsx", "export const View=()=>null;"], ["packages/web/public/banner.json", '{"title":"f"}'],
      ["packages/web/test/view.test.tsx", "import {it,expect} from 'vitest';it('f',()=>expect(true).toBe(true));"],
    ] as const) {
      rev = (await f.write(s.id, file, content, rev)).revision;
      mo(await f.read(s.id, file), { content });
    }
    expect(f.runner.build).not.toHaveBeenCalled();

    const revId = "a".repeat(64);
    const revFile = j(f.dataDir, "customizations/revisions", revId + ".json");
    writeFile(revFile, "{}");
    fs.utimesSync(revFile, new Date(0), new Date(0));
    const origInsp = f.recovery.inspect.bind(f.recovery);
    const spyInsp = vi.spyOn(f.recovery, "inspect").mockImplementation(async () => {
      const st = await origInsp();
      const id = "release_" + "b".repeat(24);
      return { ...st, protectedReleaseIds: [...st.protectedReleaseIds, id], releases: [...st.releases, { ...st.baseline!,
        id, manifest: { ...st.baseline!.manifest, id, customizationRevision: revId } }] };
    });
    await f.canc(s.id);
    ok(ex(revFile));
    spyInsp.mockRestore();

    const badVal = async (id: string, mutate: (fx: FlowFx) => Promise<void> | void, code?: string) => {
      const fx = await flowFx();
      const ss = await prepEdit(fx, id);
      await mutate(fx);
      if (code) await failCode(fx.val(ss.id), code);
      else await expect(fx.val(ss.id)).rejects.toBeInstanceOf(Error);
      eq(await pendingOf(fx.recovery), null);
      return fx;
    };
    for (const file of ["packages/hub/src/settings.ts", "tests/kulo-heroui-guard.test.ts"]) {
      const fx = await badVal("fe", (x) => {
        const origB = x.runner.build;
        x.runner.build = async (req) => {
          writeFile(j(req.sourceRoot, file), "tampered");
          return origB(req);
        };
      }, "customization_path_protected");
      expect(fx.runner.probe).not.toHaveBeenCalled();
    }
    await badVal("tamp", (x) => {
      const regP = x.runner.probe;
      x.runner.probe = async (req) => {
        const res = await regP(req);
        fs.appendFileSync(j(req.payloadRoot, req.runtimeEntry), "\n// chg");
        return res;
      };
    });
    const fBase = await badVal("base", async (x) => {
      const base = (await x.recovery.inspect()).baseline!;
      fs.appendFileSync(j(base.root, "web/dist/app.js"), ";window.r=1;");
      writeReleaseManifest(base.root, await createReleaseManifest(base.root, { kind: "official", version: "9.0.0",
        shellVersion: "0.1.0" }));
    }, "customization_base_changed");
    expect(fBase.runner.build).not.toHaveBeenCalled();

    const fRace = await flowFx();
    const sRace = await prepEdit(fRace, "race");
    const [atSt, commit] = [createGate(), createGate()];
    const origStage = fRace.recovery.stageRelease.bind(fRace.recovery);
    vi.spyOn(fRace.recovery, "stageRelease").mockImplementation(async (...args) => {
      atSt.resolve();
      await commit.promise;
      return origStage(...args);
    });
    const validating = fRace.val(sRace.id);
    await Promise.race([atSt.promise, validating.then(() => { throw new Error("expected stage entry"); })]);
    const cancelling = failCode(fRace.canc(sRace.id), "customization_already_staged");
    commit.resolve();
    mo(await validating, { status: "pending" });
    await cancelling;
    eq((await fRace.stat()).session?.status, "pending");
    ok(Boolean(await pendingOf(fRace.recovery)));

    const fId = await flowFx();
    const idBefore = await srcId(fId.source.directory);
    writeFile(j(fId.source.directory, CUSTOM), "changed");
    await failCode(mkSvc({ dataDir: fId.dataDir, source: { ...fId.source, treeHash: idBefore.treeHash },
      recovery: fId.recovery, runner: fId.runner }).prep("mism"), "source_version_changed");

    const dRoot = useTempDir("k-pd-");
    const [cand, pDir] = [j(dRoot, "cand"), j(dRoot, "probe")];
    writePayload(cand, "broken");
    fs.mkdirSync(pDir);
    const detail = "EACCES opening isolated runtime directory; Authorization: Bearer fixture-private-token; api_key=fixture-private-key; " + "x".repeat(5000);
    writeFile(j(cand, "dist/runtime.js"), `export function runDesktopRuntime(){process.send({type:'error',message:${S(detail)}});setInterval(()=>{},1000);}`);
    const err = await probeCustomizationPayload({ payloadRoot: cand, runtimeEntry: "dist/runtime.js", webDir: "web/dist",
      dataDir: pDir, timeoutMs: 5000 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    ok(err.message.includes("EACCES opening isolated runtime directory"), err.message.length < 2100);
    expect(err.message).not.toMatch(/fixture-private-(?:token|key)/);
  });

  it("verifies signed updates, merge, flattening, conflict, archive replay", async () => {
    const f = await flowFx();
    await signedUpd(f, "new-data", { dataVersion: RECOVERY_DATA_VERSION + 1 });
    await failCode(f.inst("new-data"), "customization_data_migration_unsupported");
    const migrated = await signedUpd(f, "new-storage", { storageFormat: "protected-sqlite-v1" });
    await failCode(f.inst("new-storage"), "customization_data_migration_unsupported");
    await failCode(f.recovery.stageRelease(migrated.output, migrated.manifest), "incompatible_release");
    const forged = await signedUpd(f, "forged");
    forged.envelope.signature = Buffer.alloc(64, 1).toString("base64");
    writeJson(j(forged.root, "kulo-update.json"), forged.envelope, 0o644);
    await failCode(f.inst("forged"), "update_signature_invalid");
    expect(f.runner.probe).not.toHaveBeenCalled();
    eq(await pendingOf(f.recovery), null);

    await signedUpd(f, "official");
    writeFile(j(f.dataDir, "hub/user-preference.json"), '{"value":"keep"}');
    mo(await f.inst("official"), { status: "pending" });
    expect(f.runner.build).not.toHaveBeenCalled();
    expect(f.runner.probe).toHaveBeenCalledTimes(1);
    eq([rd(j(f.dataDir, "hub/user-preference.json")), (await f.recovery.inspect()).current?.manifest.version],
      ['{"value":"keep"}', "0.1.0"]);

    const fM = await flowFx();
    await stageEdit(fM, "c1", "export const value = 'mine';\n");
    await activate(fM.recovery);
    writeFile(j(fM.source.directory, "packages/web/src/official.ts"), "export const official = true;\n");
    await signedUpd(fM, "next", { sourceCommit: commitAll(fM.source.directory, "off") });
    mo(await fM.inst("next"), { status: "pending" });
    const merged = (await pendingOf(fM.recovery))!;
    eq(merged.manifest.version, "0.2.0");
    ok(Boolean(merged.manifest.customizationRevision), rd(j(merged.root, "web/dist/app.js")).includes("mine"));

    const fF = await flowFx();
    await stageEdit(fF, "r1", "export const value = 'first';\n");
    const firstRel = (await pendingOf(fF.recovery))!;
    const sec = await fF.prep("r2");
    expect((await fF.read(sec.id, CUSTOM)).content).toContain("first");
    await fF.write(sec.id, "packages/web/src/second.ts", "export const second = true;\n", sec.revision);
    await fF.val(sec.id);
    const flatSt = await fF.recovery.inspect();
    eq(flatSt.pending!.manifest.baseReleaseId, flatSt.baseline!.id);
    expect(flatSt.pending!.manifest.baseReleaseId).not.toBe(firstRel.id);

    const fC = await flowFx();
    await stageEdit(fC, "cr", "export const value = 'mine';\n");
    const launch = await activate(fC.recovery);
    writeFile(j(fC.source.directory, CUSTOM), "export const value = 'off-chg';\n");
    await signedUpd(fC, "conf", { sourceCommit: commitAll(fC.source.directory, "conf") });
    mo(await fC.inst("conf"), { status: "deferred", reason: "source-conflict", conflicts: [CUSTOM] });
    eq([(await fC.recovery.inspect()).current!.id, await pendingOf(fC.recovery)], [launch.releaseId, null]);
    expect(fC.runner.build).toHaveBeenCalledTimes(1);

    const fA = await flowFx();
    const archPath = j(fA.root, "kulo-source.json.gz");
    const oldSrc = await makeArchive(fA.source.directory, archPath, { version: "0.1.0" });
    const archived = mkSvc({
      dataDir: fA.dataDir, recovery: fA.recovery, runner: fA.runner, shellVersion: "0.1.0",
      source: { archivePath: archPath, archiveHash: oldSrc.archiveHash, treeHash: oldSrc.treeHash, commit: oldSrc.commit,
        version: oldSrc.version },
      updateInboxRoot: fA.inbox, trustedUpdateKeys: fA.trustedKeys,
    });
    no(ex(j(fA.dataDir, "staging/customization")));
    await stageEdit(archived, "a1", "export const value = 'archive-custom';\n");
    await activate(fA.recovery);
    writeFile(j(fA.source.directory, "packages/web/src/new-off.ts"), "export const official = 'new';\n");
    const archUpd = await signedUpd(fA, "arch-next", { sourceCommit: commitAll(fA.source.directory, "new"),
      sourceArchive: true });
    mo(await archived.inst("arch-next"), { status: "pending" });
    const pendA = (await pendingOf(fA.recovery))!;
    eq(pendA.manifest.baseReleaseId, archUpd.manifest.id);
    ok(rd(j(pendA.root, "web/dist/app.js")).includes("archive-custom"));
  });
});

describe("bounded source archives & trusted feed transport", () => {
  it("excludes binaries/secrets, rejects forged archives, enforces 2-32 MiB", async () => {
    const f = await flowFx();
    const natDir = j(f.source.directory, "packages/hub/native");
    writeFile(j(natDir, "kulo-vault-keychain.c"), "/* retained */");
    writeFile(j(natDir, "llama-manifest.json"), '{"formatVersion":1}\n');
    const before = await srcId(f.source.directory);
    const binPath = j(natDir, "kulo-connector-darwin-arm64");
    writeFile(binPath, "");
    fs.truncateSync(binPath, 17 * 1024 * 1024);
    const llamaBinPath = j(natDir, "llama-darwin-arm64/llama-server");
    writeFile(llamaBinPath, "");
    fs.truncateSync(llamaBinPath, 17 * 1024 * 1024);
    writeTree(f.source.directory, { "integrations/example/.venv/private": "x", "integrations/example/.env": "x",
      "docs/internal-plan.md": "# Internal\n", "AGENTS.md": "# Local\n" });
    eq(await srcId(f.source.directory), before);

    const arch = j(f.root, "source.gz");
    const meta = await makeArchive(f.source.directory, arch, { version: "0.1.0" });
    const raw = P(gunzipSync(fs.readFileSync(arch)).toString("utf8"));
    const paths: string[] = raw.files.map((e: { path: string }) => e.path);
    no(paths.some((p) => p.includes("kulo-connector-") || p.includes("llama-darwin-arm64") || p === "AGENTS.md" || p.startsWith("docs/")));
    ok(paths.some((p) => p.endsWith("kulo-vault-keychain.c")));
    ok(paths.some((p) => p.endsWith("packages/hub/native/llama-manifest.json")));

    const [work, unp] = [j(f.root, "work"), j(f.root, "work/unpacked")];
    fs.mkdirSync(work);
    eq((await prepSrc({ version: meta.version, archivePath: arch, archiveHash: meta.archiveHash, treeHash: meta.treeHash,
      commit: meta.commit }, unp, work)).sourceTreeHash, meta.treeHash);
    for (const rel of ["packages/hub/native/kulo-connector-darwin-arm64", "packages/hub/native/llama-darwin-arm64",
      "integrations/example/.venv", "integrations/example/.env", ".git"]) no(ex(j(unp, rel)));
    await prepSrc(f.source, j(work, "co"), work, undefined, commitAll(f.source.directory, "bin"));
    no(ex(j(work, "co/packages/hub/native/kulo-connector-darwin-arm64")));
    no(ex(j(work, "co/packages/hub/native/llama-darwin-arm64")));

    for (const bad of ["packages/hub/native/kulo-connector-darwin-arm64", "packages/hub/native/llama-darwin-arm64/llama-server", "../outside"]) {
      raw.files[0].path = bad;
      const forged = gzipSync(S(raw));
      fs.writeFileSync(arch, forged);
      await failCode(prepSrc({ version: meta.version, archivePath: arch, archiveHash: sha256(forged) }, j(work, "rej"),
        work), "customization_source_invalid");
    }
    no(ex(j(work, "outside")));

    const upd = await signedUpd(f, "large-man");
    const fh = sha256("x");
    const adds = Array.from({ length: 7000 }, (_, i) => ({ path: `assets/${"x".repeat(160)}/${String(i).padStart(5,
      "0")}.js`, kind: "file" as const, size: 1, sha256: fh, executable: false }));
    const files = [...upd.manifest.files, ...adds].sort((a, b) => a.path.localeCompare(b.path, "en"));
    const { id: _id, ...orig } = upd.manifest;
    const body = { ...orig, files, artifactHash: sha256(S(files)) };
    const man = validateReleaseManifest({ ...body, id: "release_" + sha256(sigData(body)).slice(0, 24) });
    const desc = S({ formatVersion: 1, keyId: "fixture", manifest: man, signature: sign(null, sigData(man),
      f.keys.privateKey).toString("base64") });
    ok(Buffer.byteLength(desc) > 2 * 1024 * 1024);
    const req = vi.fn(async () => new Response(desc));
    const baseF = { feedUrl: "http://127.0.0.1/latest.json", trustedKeys: f.trustedKeys, allowLocalFeed: true };
    await failCode(fetchUpd({ ...baseF, inboxRoot: j(f.root, "lg-dl"), fetch: req, maxBytes: 0 }),
      "update_download_limit");
    expect(req).toHaveBeenCalledOnce();

    const bounds = await signedUpd(f, "desc-b");
    const dFile = j(bounds.root, "kulo-update.json");
    fs.writeFileSync(dFile, " ".repeat(2 * 1024 * 1024) + S(bounds.envelope));
    const rdCfg = { inboxRoot: f.inbox, packageName: "desc-b", trustedKeys: f.trustedKeys };
    eq((await readUpd(rdCfg)).envelope.manifest.id, bounds.manifest.id);
    fs.truncateSync(dFile, 32 * 1024 * 1024 + 1);
    await failCode(readUpd(rdCfg), "update_manifest_limit");

    let [chunks, cancelled] = [0, false];
    const oversized = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (chunks++ < 100) ctrl.enqueue(new Uint8Array(1024 * 1024).fill(32));
        else ctrl.close();
      },
      cancel() { cancelled = true; },
    });
    await failCode(fetchUpd({ ...baseF, inboxRoot: j(f.root, "ov-dl"), fetch: async () => new Response(oversized) }),
      "update_manifest_limit");
    ok(chunks <= 35, cancelled);
    no(ex(j(f.root, "ov-dl")));

    const fLock = await flowFx();
    const atReq = createGate();
    let closed = false;
    await startHttp((_r, res) => {
      res.once("close", () => (closed = true));
      res.flushHeaders();
      atReq.resolve();
    }).then(async (lockSrv) => {
      const lockS = mkSvc({ dataDir: fLock.dataDir, source: fLock.source, recovery: fLock.recovery, runner: fLock.runner,
        updateInboxRoot: fLock.inbox, trustedUpdateKeys: fLock.trustedKeys, allowLocalFeed: true, fetch,
        updateFeedUrl: lockSrv.url });
      mo(await lockS.stat(), { officialUpdatesAvailable: true });
      const dl = expect(lockS.inst()).rejects.toBeInstanceOf(Error);
      await atReq.promise;
      await failCode(lockS.prep("overlap"), "customization_busy");
      await lockS.svc.close();
      await dl;
      await waitFor(() => closed, 1000);
      eq(fs.readdirSync(fLock.inbox), []);
      expect(fLock.runner.probe).not.toHaveBeenCalled();
    });

    const inboxRoot = j(f.root, "m-dl");
    let cur = await signedUpd(f, "v-0", { label: "zero" });
    let [active, maxConc, delayMs, corruptHealth] = [0, 0, 0, false];
    const srv = await startHttp(async (r, res) => {
      eq(r.headers.authorization, undefined);
      if (r.url === "/latest.json") {
        res.setHeader("Content-Type", "application/json");
        return void res.end(S(cur.envelope));
      }
      const pref = "/payloads/" + cur.manifest.id + "/";
      const rel = r.url?.startsWith(pref) ? decodeURIComponent(r.url.slice(pref.length)) : "";
      const entry = cur.manifest.files.find((e) => e.path === rel);
      if (!entry) {
        res.statusCode = 404;
        return void res.end();
      }
      maxConc = Math.max(maxConc, ++active);
      let done = false;
      const release = () => {
        if (done) return;
        done = true;
        active--;
      };
      res.once("close", release);
      if (corruptHealth) {
        if (rel === "bin/health") return void res.end(Buffer.alloc(entry.size, 1));
        const timer = setTimeout(() => res.end("late"), 5_000);
        res.on("close", () => clearTimeout(timer));
        return void res.flushHeaders();
      }
      const bytes = fs.readFileSync(j(cur.output, rel));
      const send = () => {
        release();
        res.end(bytes);
      };
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
    });
    const mkF = (dir: string, extra: Record<string, unknown> = {}) => mkSvc({ dataDir: f.dataDir, recovery: f.recovery,
      runner: f.runner, updateInboxRoot: dir, trustedUpdateKeys: f.trustedKeys, ...extra });
    const feedS = mkF(inboxRoot, { allowLocalFeed: true, fetch, updateFeedUrl: srv.url });
    const unk = "update-release_" + "d".repeat(24);
    const owned = ".download-11111111-1111-1111-1111-111111111111";
    writeTree(inboxRoot, { [`${unk}/payload-bytes`]: Buffer.alloc(64 * 1024), [`${owned}/payload-bytes`]: Buffer.alloc(64 * 1024), [`${owned}/.kulo-owned-download.json`]: S({ formatVersion: 1, ownerId: sha256(path.resolve(f.dataDir)), ownerPid: 2147483647, createdAt: 0 }) });
    for (let i = 0; i < 3; i++) {
      cur = await signedUpd(f, "v-" + i, { label: "v-" + i });
      mo(await feedS.inst(), { status: "pending" });
      eq(fs.readdirSync(inboxRoot), [unk]);
    }
    cur = await signedUpd(f, "v-fail", { label: "failed" });
    vi.mocked(f.runner.probe).mockRejectedValueOnce(new Error("probe failed"));
    await expect(feedS.inst()).rejects.toThrow("probe failed");
    eq(fs.readdirSync(inboxRoot), [unk]);
    expect((await pendingOf(f.recovery))?.manifest.artifactHash).not.toBe(cur.manifest.artifactHash);

    cur = await signedUpd(f, "feed");
    delayMs = 5;
    maxConc = 0;
    const dlRoot = j(f.root, "dl");
    const pkg = await fetchUpd({ ...baseF, feedUrl: srv.url, inboxRoot: dlRoot, fetch });
    ok(maxConc <= 2);
    eq(fs.statSync(j(dlRoot, pkg, "payload/bin/health")).mode & 0o100, 0o100);
    execFileSync(j(dlRoot, pkg, "payload/bin/health"));
    mo(await mkF(dlRoot).inst(pkg), { status: "pending" });
    expect(f.runner.build).not.toHaveBeenCalled();

    cur = await signedUpd(f, "broken");
    corruptHealth = true;
    const failedIn = j(f.root, "fail-dl");
    await expect(fetchUpd({ ...baseF, feedUrl: srv.url, inboxRoot: failedIn, fetch })).rejects.toBeInstanceOf(Error);
    await waitFor(() => active === 0, 1000);
    eq(fs.readdirSync(failedIn), []);
  });
});

type ControlTamper = "npmrc-symlink" | "npmrc-hardlink" | "home-link" | "tmp-link" | "wrapper-symlink" | "wrapper-hardlink" | "toolchain-link";
function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    return false;
  }
}

interface RunnerFxOpts { inheritedPipes?: boolean; holdParent?: boolean; daemon?: boolean; timeoutMs?: number; defaultProbe?: boolean; shim?: boolean; basePayload?: boolean; tamper?: ControlTamper; bundledPnpm?: boolean }
async function runnerFx(opts: RunnerFxOpts = {}) {
  const root = useTempDir("k-cr-");
  const [dataDir, trustedRoot] = [j(root, "data"), j(root, "trusted")];
  const workRoot = j(dataDir, "staging/customization/job");
  const [sourceRoot, outputRoot, alias, daemonFile] = ["source", "payload", "ctrl-alias",
    "daemon.pid"].map((n) => j(workRoot, n)) as [string, string, string, string];
  const [secret, basePayloadRoot] = [j(dataDir, "hub/credentials.json"), j(dataDir, "versions/base")];
  const [stable, sentinel, externalControls] = ["stable", "sentinel", "ext-ctrl"].map((n) => j(trustedRoot,
    n)) as [string, string, string];
  writeTree(dataDir, { "hub/credentials.json": "fixture-private-value", "versions/base/broker": "fixture-broker",
    "versions/other-private/private": "not-base" });
  writeTree(trustedRoot, { stable: "unchanged", sentinel: "outside-sentinel", "ext-ctrl/gitconfig": "outside-gitconfig",
    "ext-ctrl/npmrc": "outside-npmrc", "ext-ctrl/pnpm": "outside-pnpm" });
  writeTree(sourceRoot, { "package.json": '{"name":"kulo-monorepo","type":"module"}',
    "packages/web/dist/index.html": '<div id="root">new</div><script src="/app.js"></script>',
    "packages/web/dist/app.js": "window.new=true;", "packages/desktop/scripts/package.mjs": "throw new Error('never');" });
  if (opts.tamper?.endsWith("hardlink")) fs.linkSync(sentinel, alias);

  const [wp, tc, al, sn, ec] = [j(workRoot, ".toolchain/pnpm"), j(workRoot, ".toolchain"), alias, sentinel,
    externalControls].map((x) => S(x));
  const swap = (tgt: string, hard: boolean) => `fs.unlinkSync(${tgt});${hard ? `fs.renameSync(${al},${tgt});` : `fs.symlinkSync(${sn},${tgt});`}`;
  const t = opts.tamper;
  const tamperJs = !t ? "" : t.startsWith("npmrc-") ? swap("process.env.npm_config_userconfig", t.endsWith("hardlink"))
    : t === "home-link" ? `fs.rmSync(process.env.HOME,{recursive:true});fs.symlinkSync(${ec},process.env.HOME);`
    : t === "tmp-link" ? `fs.rmSync(process.env.TMPDIR,{recursive:true});fs.symlinkSync(${ec},process.env.TMPDIR);`
    : t.startsWith("wrapper-") ? `${swap(wp!, t.endsWith("hardlink"))}process.exit(31);`
    : `fs.rmSync(${tc},{recursive:true});fs.symlinkSync(${ec},${tc});process.exit(31);`;
  const daemonLine = opts.daemon ? `if(c==='install'){const ch=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:${opts.inheritedPipes ? "'inherit'" : "'ignore'"}});ch.unref();fs.writeFileSync(${S(daemonFile)},String(ch.pid));${opts.holdParent ? "setInterval(()=>{},1000);" : "process.exit(0);"}}` : "";
  const script = [
    "#!/usr/bin/env node", "const fs=require('node:fs'),cp=require('node:child_process'),os=require('node:os');",
    "fs.writeFileSync('os.json',JSON.stringify([!!os.type(),!!os.release(),!!os.version(),!!os.hostname()]));",
    "const c=process.argv[2];fs.writeFileSync('chosen',process.argv[1]);fs.appendFileSync('phases.log',c+'\\n');",
    "fs.appendFileSync('lims.jsonl',JSON.stringify({c,a:process.argv.slice(3),wc:process.env.npm_config_workspace_concurrency})+'\\n');",
    "const chk=fn=>{try{fn();return 0}catch{return 1}};",
    `fs.writeFileSync('iso.json',JSON.stringify([chk(()=>fs.readFileSync(${S(secret)})),chk(()=>fs.writeFileSync(${S(secret)},'x')),chk(()=>fs.writeFileSync(${S(stable)},'x')),chk(()=>fs.readFileSync(${S(j(basePayloadRoot,
      "broker"))})),+!!process.env.KULO_TEST_SECRET]));`,
    tamperJs ? `if(c==='install'){${tamperJs}}` : "", daemonLine,
  ].filter(Boolean).join("\n");

  let pnpm = j(trustedRoot, "pnpm-fixture");
  writeFile(pnpm, script, 0o700);
  if (opts.shim) {
    writeTree(j(root, "toolchain"), { "node_modules/pnpm/package.json": '{"name":"pnpm"}',
      "node_modules/pnpm/bin/pnpm.cjs": script,
      "bin/fallback/pnpm": ['#!/bin/sh\nbasedir="$(dirname "$0")"\nexec "$basedir/missing-node" "$basedir/../../node_modules/pnpm/bin/pnpm.cjs" "$@"\n',
      0o700] });
    pnpm = j(root, "toolchain/bin/fallback/pnpm");
  }
  writePayload(basePayloadRoot, "old");
  writeFile(j(basePayloadRoot, "web/dist/app.js"), "window.old=true;");
  const baseMan = await createReleaseManifest(basePayloadRoot, { version: "0.1.0", kind: "official" });
  writeReleaseManifest(basePayloadRoot, baseMan);
  cachedBundles ??= Promise.all([
    bundle({ entryPoints: ["packages/recovery/src/index.ts"], bundle: true, write: false, platform: "node", format: "esm",
      target: "node22" }).then((r) => r.outputFiles[0]!.text),
    transform(rd("packages/hub/src/customization-probe.ts"), { loader: "ts", format: "esm",
      target: "node22" }).then((r) => r.code),
    transform(rd("packages/hub/src/customization-payload.ts"), { loader: "ts", format: "esm",
      target: "node22" }).then((r) => r.code),
  ]);
  const [recCode, probeCode, packCode] = await cachedBundles;
  const payloadStub = `import fs from 'node:fs/promises';import path from 'node:path';import {prepareWebCustomizationPayload as prepare} from './customization-payload-impl.js';export async function prepareWebCustomizationPayload(o,p){await prepare(o,p);const chk=async fn=>{try{await fn();return 0}catch{return 1}};const res=[p.basePayloadRoot,await chk(()=>fs.writeFile(path.join(p.basePayloadRoot,'broker'),'x')),await chk(()=>fs.readFile(path.join(p.basePayloadRoot,'../other-private/private'))),await chk(()=>fs.readFile(${S(secret)}))];await fs.writeFile(path.join(p.workRoot,'base-iso.json'),JSON.stringify(res));}`;
  writeTree(trustedRoot, {
    "package.json": '{"private":true}', "probe.mjs": probeCode, "node_modules/@kulo/recovery/package.json": '{"name":"@kulo/recovery","type":"module","exports":"./index.js"}',
    "node_modules/@kulo/recovery/index.js": recCode, "node_modules/@kulo/hub/package.json": '{"name":"@kulo/hub","main":"dist/index.js"}',
    "node_modules/@kulo/hub/dist/index.js": "", "node_modules/@kulo/hub/dist/customization-probe.js": probeCode,
    "node_modules/@kulo/hub/dist/customization-payload-impl.js": packCode, "node_modules/@kulo/hub/dist/customization-payload.js": payloadStub,
  });
  let bundledPnpmEntry: string | undefined;
  if (opts.bundledPnpm) {
    const hub = j(trustedRoot, "node_modules/@kulo/hub"), pkgDir = j(hub, "node_modules/pnpm");
    writeJson(j(hub, "package.json"), { name: "@kulo/hub", main: "dist/index.js", dependencies: { pnpm: "11.25.0" } });
    writeJson(j(sourceRoot, "package.json"), { name: "kulo-monorepo", type: "module", packageManager: "pnpm@11.25.0" });
    writeTree(pkgDir, { "package.json": S({ name: "pnpm", version: "11.25.0", exports: { ".": "./package.json" },
      bin: { pnpm: "bin/pnpm.cjs" } }), "bin/pnpm.cjs": script });
    bundledPnpmEntry = j(pkgDir, "bin/pnpm.cjs");
  }
  const runner = createLocalCustomizationRunner({ nodePath: process.execPath, dataDir, trustedRoot,
    ...(opts.bundledPnpm ? {} : { pnpmPath: pnpm }), ...(opts.defaultProbe ? {} : { probePath: j(trustedRoot, "probe.mjs") }),
    timeoutMs: opts.timeoutMs ?? 10_000 });
  return { root, dataDir, trustedRoot, workRoot, sourceRoot, outputRoot, basePayloadRoot, baseReleaseId: baseMan.id,
    secret, stable, sentinel, externalControls, daemonFile, runner, bundledPnpmEntry, hostPnpm: pnpm };
}
type RFx = Awaited<ReturnType<typeof runnerFx>>;

describe.skipIf(process.platform !== "darwin")("native customization runner isolation", () => {
  const probeOk = async (f: RFx, payloadRoot = f.outputRoot) => {
    mo(await f.runner.probe({ workRoot: f.workRoot, payloadRoot, runtimeEntry: "dist/runtime.js", webDir: "web/dist" }),
      { checks: PROBE_CHECKS });
    noExec(f.dataDir);
  };

  it("runs the locked native pnpm offline in the build sandbox, including recursive scripts", async () => {
    const f = await runnerFx({ bundledPnpm: true });
    const pm = bundledPnpm(process.cwd(), path.resolve("packages/hub"), process.execPath);
    const hub = j(f.trustedRoot, "node_modules/@kulo/hub"), modules = j(hub, "node_modules");
    const platform = "@pnpm/exe.darwin-" + process.arch, native = j(modules, platform, "pnpm");
    const manager = "pnpm@" + pm.version;
    writeJson(j(hub, "package.json"), { name: "@kulo/hub", main: "dist/index.js", dependencies: { pnpm: pm.version } });
    writeJson(j(modules, "pnpm/package.json"), { name: "pnpm", version: pm.version, bin: { pnpm: "pnpm" },
      optionalDependencies: { [platform]: pm.version } });
    writeFile(j(modules, "pnpm/pnpm"), "#!/bin/sh\nexit 88\n", 0o755);
    writeJson(j(modules, platform, "package.json"), { name: platform, version: pm.version });
    fs.copyFileSync(pm.command, native, fs.constants.COPYFILE_FICLONE);
    writeTree(f.sourceRoot, {
      "package.json": S({ name: "kulo-monorepo", packageManager: manager, private: true,
        scripts: { typecheck: "pnpm -r typecheck", test: "node proof.cjs" } }),
      "pnpm-workspace.yaml": 'packages: ["packages/*"]\n',
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\nsettings: { autoInstallPeers: true, excludeLinksFromLockfile: false }\nimporters: { .: {}, packages/protocol: {}, packages/web: {} }\n",
      "proof.cjs": 'if (process.env.pnpm_config_offline !== "true") process.exit(96);require("node:fs").appendFileSync(' +
        S(j(f.sourceRoot, "runs")) + ', process.env.npm_lifecycle_event + " " + process.env.npm_execpath + "\\n");',
      ...Object.fromEntries(["protocol", "web"].map(name => ["packages/" + name + "/package.json", S({
        name: "@kulo/" + name, version: "0.0.0", scripts: { typecheck: "node ../../proof.cjs", build: "node ../../proof.cjs" },
      })])),
    });
    vi.stubEnv("PATH", "/usr/bin:/bin");
    eq(await f.runner.build(f), { checks: WEB_CHECKS });
    eq(rd(j(f.sourceRoot, "runs")).trim().split("\n"), ["typecheck", "typecheck", "build", "build", "test"].map(c => c + " " + native));
    noExec(f.dataDir);
    writeJson(j(f.sourceRoot, "package.json"), { packageManager: "pnpm@12.0.0" });
    await failCode(f.runner.build(f), "customization_toolchain_unavailable");
    writeJson(j(f.sourceRoot, "package.json"), { packageManager: manager });
    fs.unlinkSync(native);
    fs.symlinkSync(pm.command, native);
    await failCode(f.runner.build(f), "customization_toolchain_unavailable");
    fs.unlinkSync(native);
    writeFile(native, "#!/bin/sh\nexit 88\n", 0o755);
    await failCode(f.runner.build(f), "customization_toolchain_unavailable");
  });

  it("uses bundled pnpm, refuses symlinks, enforces phases & inheritance", async () => {
    const f = await runnerFx({ bundledPnpm: true });
    no(ex(j(f.sourceRoot, "chosen")));
    vi.stubEnv("PATH", "/usr/bin:/bin");
    eq(await f.runner.build(f), { checks: WEB_CHECKS });
    eq([rd(j(f.sourceRoot, "chosen")), rd(j(f.outputRoot, "web/dist/app.js"))], [f.bundledPnpmEntry, "window.new=true;"]);
    noExec(f.dataDir);

    const f2 = await runnerFx({ bundledPnpm: true });
    fs.unlinkSync(f2.bundledPnpmEntry!);
    fs.symlinkSync(f2.hostPnpm, f2.bundledPnpmEntry!);
    await failCode(f2.runner.build(f2), "customization_toolchain_unavailable");
    no(ex(j(f2.sourceRoot, "chosen")));
    const explicit = createLocalCustomizationRunner({ nodePath: process.execPath, dataDir: f2.dataDir,
      trustedRoot: f2.trustedRoot, pnpmPath: f2.hostPnpm });
    eq(await explicit.build(f2), { checks: WEB_CHECKS });
    eq(rd(j(f2.sourceRoot, "chosen")), f2.hostPnpm);

    const fS = await runnerFx({ shim: true });
    vi.stubEnv("KULO_TEST_SECRET", "not-inherited");
    eq(await fS.runner.build(fS), { checks: WEB_CHECKS });
    eq(rd(j(fS.sourceRoot, "phases.log")), "install\ntypecheck\n--filter\n--filter\ntest\n");
    const lims = rd(j(fS.sourceRoot, "lims.jsonl")).trim().split("\n").map((l) => P(l));
    ok(lims.every((p) => p.wc === "2"));
    no(lims.some((p) => p.c === "build"));
    eq([lims.find((p) => p.c === "test").a, lims.find((p) => p.c === "typecheck").a,
      lims.filter((p) => p.c === "--filter").map((p) => p.a)], [WEB_TEST_ARGS, [], [["@kulo/protocol", "build"], ["@kulo/web",
      "build"]]]);
    eq([readJson(fS.sourceRoot, "os.json"), readJson(fS.sourceRoot, "iso.json")], [[true, true, true, true], [1, 1, 1, 1,
      0]]);
    await probeOk(fS);
    eq([rd(fS.secret), rd(fS.stable)], ["fixture-private-value", "unchanged"]);

    const fDef = await runnerFx({ defaultProbe: true });
    await fDef.runner.build(fDef);
    const managed = j(fDef.dataDir, "versions/managed-custom");
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.renameSync(fDef.outputRoot, managed);
    await probeOk(fDef, managed);

    const fB = await runnerFx({ basePayload: true });
    eq(await fB.runner.build(fB), { checks: WEB_CHECKS });
    eq([rd(j(fB.outputRoot, "broker")), rd(j(fB.basePayloadRoot, "broker")), readJson(fB.workRoot, "base-iso.json")],
      ["fixture-broker", "fixture-broker", [fB.basePayloadRoot, 1, 1, 1]]);
    noExec(fB.dataDir);
  });

  it.each<ControlTamper>(["npmrc-symlink", "npmrc-hardlink", "home-link", "tmp-link", "wrapper-symlink",
    "wrapper-hardlink", "toolchain-link"])(
    "refuses control tamper %s without rewriting targets",
    async (tamper) => {
      const f = await runnerFx({ tamper });
      if (tamper.startsWith("wrapper-") || tamper === "toolchain-link") await failCode(f.runner.build(f),
        "customization_command_failed");
      await failCode(f.runner.build(f),
        tamper.includes("npmrc") || tamper.startsWith("wrapper-") ? "customization_control_invalid" : "customization_directory_invalid");
      eq([rd(j(f.sourceRoot, "phases.log")), rd(f.sentinel)], ["install\n", "outside-sentinel"]);
      for (const n of ["gitconfig", "npmrc", "pnpm"]) eq(rd(j(f.externalControls, n)), "outside-" + n);
      noExec(f.dataDir);
    },
  );

  it("rejects linked roots, cleans daemons, recovers killed owners", async () => {
    const fL = await runnerFx();
    const moved = j(fL.trustedRoot, "moved-ws");
    fs.renameSync(fL.workRoot, moved);
    fs.symlinkSync(moved, fL.workRoot);
    await failCode(fL.runner.build(fL), "customization_directory_invalid");
    no(ex(j(moved, ".toolchain")), ex(j(moved, ".home")));

    const waitPid = async (file: string) => {
      await waitFor(() => ex(file), 10_000);
      const pid = Number(rd(file));
      ownedPids.add(pid);
      return pid;
    };
    for (const tc of [
      { inheritedPipes: false }, { inheritedPipes: true }, { inheritedPipes: true, holdParent: true,
        abort: true }, { inheritedPipes: false, holdParent: true, timeoutMs: 600 },
    ] as Array<RunnerFxOpts & { abort?: boolean }>) {
      const f = await runnerFx({ daemon: true, ...tc });
      const ctrl = tc.abort ? new AbortController() : undefined;
      const runP = f.runner.build(ctrl ? { ...f, signal: ctrl.signal } : f);
      const pid = await waitPid(f.daemonFile);
      if (ctrl) {
        const rej = expect(runP).rejects.toMatchObject({ name: "AbortError" });
        ctrl.abort();
        await rej;
      } else if (tc.timeoutMs) await failCode(runP, "customization_timeout");
      else await runP;
      no(pidAlive(pid));
      noExec(f.dataDir);
    }

    const fRec = await runnerFx();
    const control = j(fRec.dataDir, "customizations/executions", randomUUID());
    fs.mkdirSync(control, { recursive: true, mode: 0o700 });
    const identity = { marker: "kulo.customization." + randomBytes(24).toString("hex"),
      negative: "kulo.unowned." + randomBytes(24).toString("hex") };
    const profile = buildWorkerSandboxProfile({ writablePaths: [fRec.workRoot],
      readOnlyPaths: [path.dirname(process.execPath)], protectedPaths: [...defaultProtectedPaths(), fRec.dataDir],
      executable: process.execPath, workspaceRoot: fRec.workRoot, sandboxIdentity: identity });
    const ownerScript = j(fRec.trustedRoot, "owner.cjs");
    const lock = j(fRec.dataDir, "customizations/.mutation-lock");
    const childBody = `require('node:fs').writeFileSync(${S(fRec.daemonFile)},String(process.pid));setInterval(()=>{},1000)`;
    const ownMeta = S({ ownerPid: 0, workRoot: fRec.workRoot, cleanupCommand: createMacSandboxCleanupCommand(control,
      identity.marker, identity.negative), state: "running" });
    writeFile(ownerScript, `const fs=require('node:fs'),cp=require('node:child_process');fs.mkdirSync(${S(lock)},{mode:448});fs.writeFileSync(${S(lock + "/")}+process.pid+'-${randomUUID()}.owner','');fs.writeFileSync(${S(j(control,
      "owner.json"))},JSON.stringify({...${ownMeta},ownerPid:process.pid}));cp.spawn('/usr/bin/sandbox-exec',${S(["-p", profile,
      process.execPath, "-e", childBody])},{cwd:${S(fRec.workRoot)},detached:true,stdio:'ignore'}).unref();setInterval(()=>{},1000);`);
    const owner = spawn(process.execPath, [ownerScript], { stdio: "ignore" });
    ownedPids.add(owner.pid!);
    const desc = await waitPid(fRec.daemonFile);
    const stopped = once(owner, "exit");
    owner.kill("SIGKILL");
    await stopped;
    ok(pidAlive(desc));
    eq(await cleanupLocalCustomizationExecutions(fRec.dataDir), { recovered: 1, pending: [] });
    no(pidAlive(desc), ex(lock));
    eq(await fRec.runner.build(fRec), { checks: WEB_CHECKS });
    noExec(fRec.dataDir);
  });
});

describe("env/output, Web payload overlay & appearance", () => {
  const KEY = "kulo:appearance";
  const storage = new Map<string, string>();
  const getS = () => storage.get(KEY);
  const impApp = () => import("../packages/web/src/kulo-appearance");
  const stubStore = (setItem?: (k: string, v: string) => void) =>
    vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: setItem ?? ((k: string,
      v: string) => storage.set(k, v)) });
  beforeEach(() => {
    vi.resetModules();
    storage.clear();
    stubStore();
  });

  function chmodWr(dir: string): void {
    if (!ex(dir)) return;
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    fs.chmodSync(dir, 0o700);
    for (const e of fs.readdirSync(dir)) chmodWr(j(dir, e));
  }
  const m600 = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, [v,
    0o600] as const]));
  async function payloadFx() {
    const root = useTempDir("k-wp-");
    registerCleanup(() => chmodWr(root));
    const [workRoot, basePayloadRoot] = [j(root, "work"), j(root, "base")];
    const [sourceRoot, outputRoot] = [j(workRoot, "source"), j(workRoot, "payload")];
    writeTree(basePayloadRoot, {
      ...m600({ "package.json": '{"type":"module"}',
        "dist/runtime.js": "export {value} from '../node_modules/fixture-dep/index.js';",
        "node_modules/fixture-dep/package.json": '{"type":"module"}',
        "node_modules/fixture-dep/index.js": "export const value='preserved-production-dependency';",
        "web/dist/index.html": '<div id="root">old</div><script src="/app.js"></script>', "web/dist/app.js": "window.old=true;",
        "kulo-source.json": '{"fixture":"src"}', "kulo-source.json.gz": "src-archive", "kulo-build-inputs.json": '{"formatVersion":1}' }),
      "native/helper": ["#!/bin/sh\nprintf 'preserved-native'\n", 0o700],
    });
    fs.symlinkSync("fixture-dep", j(basePayloadRoot, "node_modules/fixture-dep-alias"));
    writeTree(sourceRoot, m600({ "packages/web/dist/index.html": '<div id="root">new</div><script src="/app.js"></script>',
      "packages/web/dist/app.js": "window.new=true;", "packages/hub/dist/runtime.js": "throw new Error('no backend');",
      "packages/desktop/scripts/package.mjs": "throw new Error('no packager');",
      "node_modules/fixture-dep/index.js": "export const value='candidate';" }));
    fs.symlinkSync("app.js", j(sourceRoot, "packages/web/dist/app-alias.js"));
    const manifest = await createReleaseManifest(basePayloadRoot, { kind: "official", version: "0.1.0" });
    writeReleaseManifest(basePayloadRoot, manifest);
    return { root, workRoot, sourceRoot, outputRoot, basePayloadRoot, manifest, opts: { workRoot, sourceRoot,
      basePayloadRoot, baseReleaseId: manifest.id } };
  }

  it("filters env, bounds output, preserves 0500 overlay, rejects links", async () => {
    const root = useTempDir("k-ce-");
    const env = customizationEnvironment(root, { PATH: "/usr/bin", OPENAI_API_KEY: "k", NODE_OPTIONS: "--x",
      KULO_RUNTIME_TOKEN: "t", HTTPS_PROXY: "http://127.0.0.1:7890", LANG: "en_US.UTF-8" });
    eq([env.OPENAI_API_KEY ?? env.NODE_OPTIONS ?? env.KULO_RUNTIME_TOKEN, env.HTTPS_PROXY, env.HOME], [undefined,
      "http://127.0.0.1:7890", j(root, ".home")]);
    const cmdJs = "process.stderr.write('FATAL: uv_os_uname denied; Bearer fixture-private-token\\n'+'日志'.repeat(40000)+'\\nlast-stack-frame\\napi_key=fixture-private-key');process.exitCode=1;";
    const err = await customizationCommand(process.execPath, ["-e", cmdJs], { cwd: root,
      workRoot: root }).catch((e: Error) => e);
    mo(err, { code: "customization_command_failed" });
    ok(err.message.includes("FATAL: uv_os_uname denied"), err.message.includes("last-stack-frame"),
      Buffer.byteLength(err.message) <= 6000);
    expect(err.message).not.toMatch(/fixture-private-(?:token|key)/);

    const f = await payloadFx();
    for (const rel of ["", "dist", "node_modules", "node_modules/fixture-dep", "native", "web",
      "web/dist"]) fs.chmodSync(j(f.basePayloadRoot, rel), 0o500);
    await prepPay(f.outputRoot, f.opts);
    eq([rd(j(f.outputRoot, "web/dist/app.js")), fs.readlinkSync(j(f.outputRoot, "web/dist/app-alias.js")),
      fs.readlinkSync(j(f.outputRoot, "node_modules/fixture-dep-alias"))], ["window.new=true;", "app.js", "fixture-dep"]);
    const res = await createReleaseManifest(f.outputRoot, { kind: "custom", version: "0.1.0" });
    await verifyRelease(f.outputRoot, res, { full: true });
    const stripped = ["kulo-release.json", "kulo-release.identity.json", "kulo-source.json", "kulo-source.json.gz", "kulo-build-inputs.json"];
    eq(res.files.filter((e) => !e.path.startsWith("web/dist/")),
      f.manifest.files.filter((e) => !e.path.startsWith("web/dist/") && !stripped.includes(e.path)));
    eq(execFileSync(j(f.outputRoot, "native/helper"), { encoding: "utf8" }), "preserved-native");
    const modUrl = S(new URL("file://" + j(f.outputRoot, "dist/runtime.js")).href);
    eq(execFileSync(process.execPath, ["--input-type=module", "-e",
      `const m=await import(${modUrl});console.log(m.value);`], { encoding: "utf8" }).trim(), "preserved-production-dependency");
    for (const meta of stripped) no(ex(j(f.outputRoot, meta)));
    await verifyRelease(f.basePayloadRoot, f.manifest, { full: true });

    const fBad = await payloadFx();
    await failCode(prepPay(fBad.outputRoot, { ...fBad.opts, baseReleaseId: "release_" + "0".repeat(24) }),
      "customization_payload_invalid");
    writeFile(j(fBad.root, "external"), "outside", 0o600);
    fs.symlinkSync("../../external", j(fBad.basePayloadRoot, "node_modules/escape"));
    await failCode(prepPay(fBad.outputRoot, fBad.opts), "unsafe_release_link");
    no(ex(fBad.outputRoot));

    for (const target of ["source", "web-parent", "output"] as const) {
      const fd = await payloadFx();
      const ext = j(fd.root, "out-dir");
      fs.mkdirSync(ext);
      const loc = target === "source" ? fd.sourceRoot : target === "web-parent" ? j(fd.sourceRoot,
        "packages/web") : fd.outputRoot;
      if (target !== "output") fs.renameSync(loc, j(fd.workRoot, "mv-" + target));
      fs.symlinkSync(ext, loc);
      await failCode(prepPay(fd.outputRoot, fd.opts), "customization_payload_invalid");
      eq(fs.readdirSync(ext), []);
    }
    for (const kind of ["symlink", "hardlink", "special"] as const) {
      if (kind === "special" && process.platform === "win32") continue;
      const ff = await payloadFx();
      const [out, tgt] = [j(ff.root, "out-file"), j(ff.sourceRoot, "packages/web/dist/unsafe")];
      writeFile(out, "untouched", 0o600);
      if (kind === "symlink") fs.symlinkSync(out, tgt);
      else if (kind === "hardlink") fs.linkSync(out, tgt);
      else execFileSync("mkfifo", [tgt]);
      await failCode(prepPay(ff.outputRoot, ff.opts), "customization_payload_invalid");
      eq(rd(out), "untouched");
      no(ex(ff.outputRoot));
    }
  });

  it("validates appearance fonts/contrast/tokens & CSS var persistence", async () => {
    const first = valApp({ name: "R", fonts: { chat: "Noto Sans CJK SC" } });
    const next = valApp({ fonts: { code: "JetBrains Mono" } }, first);
    mo(next, { name: "R", fonts: { ui: "system-ui", chat: "Noto Sans CJK SC", code: "JetBrains Mono" },
      palettes: DEFAULT_APPEARANCE_CUSTOMIZATION.palettes, useDefaultColors: true });
    eq([first.fonts.code, appearanceContrast("#000000", "#ffffff")], ["ui-monospace", 21]);
    expect(appVars(next, "light")).not.toHaveProperty("--background");

    const valid = valApp({});
    const bgs: Record<string, keyof typeof valid.palettes.light> = { fieldForeground: "fieldBackground",
      fieldPlaceholder: "fieldBackground", defaultForeground: "default", segmentForeground: "segment",
      accentForeground: "accent", successForeground: "success", warningForeground: "warning", dangerForeground: "danger" };
    for (const mode of ["light", "dark"] as const) {
      for (const c of ["foreground", "muted", "fieldForeground", "fieldPlaceholder", "defaultForeground",
        "segmentForeground", "accentForeground", "successForeground", "warningForeground", "dangerForeground",
        "focus"] as const) {
        expect(() => valApp({ palettes: { [mode]: { [c]: valid.palettes[mode][bgs[c] ?? "surface"] } } })).toThrow(/对比不足/);
      }
    }
    const [pL, fU] = [(o: object) => ({ palettes: { light: o } }), (ui: string) => ({ fonts: { ui } })];
    for (const bad of [
      pL({ background: "url(https://example.com)" }), pL({ background: "#fff" }), pL({ background: "#ffffff;display:none" }), pL({ fontSize: "80px" }), { palettes: { custom: {} } },
      fU('Arial";color:red'), fU("url(https://example.com/font)"), fU("Arial, sans-serif"), fU("var(--x)"), fU(""), { fonts: { file: "/tmp/font.ttf" } }, { css: "body{display:none}" }, { version: 2 },
    ]) expect(() => valApp(bad)).toThrow();

    const custom = valApp({ fonts: { ui: "苹方 SC" }, useDefaultColors: false });
    const vars = appVars(custom, "dark");
    expect(vars["--kulo-ui-font"]).toContain('"苹方 SC", system-ui');
    expect(appearanceFontStack("monospace", "code")).toMatch(/^monospace, ui-monospace/);
    eq([vars["--surface"], Object.keys(vars).sort()], [custom.palettes.dark.surface,
      [...Object.values(APPEARANCE_COLOR_TOKENS), "--kulo-ui-font", "--kulo-chat-font", "--kulo-code-font"].sort()]);

    storage.set(KEY, S({ mode: "system", chatFontSize: 17 }));
    const saved = valApp({ name: "A", fonts: { ui: "Arial" } });
    (await impApp()).setAppearanceCustomization(saved);
    eq(P(getS()!), { mode: "system", chatFontSize: 17, customization: saved });
    vi.resetModules();
    const m2 = await impApp();
    eq(m2.getAppearanceCustomization(), saved);
    m2.resetAppearanceCustomization();
    eq(P(getS()!), { mode: "system", chatFontSize: 17 });

    const [orig, cand] = [valApp({ name: "O" }), valApp({ name: "C", fonts: { code: "Menlo" } })];
    m2.setAppearanceCustomization(orig);
    const before = getS();
    const closePrev = m2.previewAppearanceCustomization(cand, "dark");
    eq([getS(), m2.getAppearanceCustomization()], [before, orig]);
    m2.setAppearanceCustomization(cand);
    closePrev();
    eq(m2.getAppearanceCustomization(), cand);

    m2.setAppearanceCustomization(orig);
    stubStore(() => { throw new Error("quota"); });
    expect(() => m2.setAppearanceCustomization(valApp({ name: "X" }))).toThrow("无法保存");
    eq(m2.getAppearanceCustomization(), orig);

    stubStore();
    const prop = valApp({ name: "P", fonts: { chat: "Georgia" } });
    m2.saveAppearanceCustomizationProposal(prop, orig);
    vi.resetModules();
    const m3 = await impApp();
    const snapSaved = getS();
    stubStore(() => { throw new Error("no repeat"); });
    expect(() => m3.saveAppearanceCustomizationProposal(prop, orig)).not.toThrow();
    eq(getS(), snapSaved);

    stubStore();
    const newer = valApp({ name: "N", fonts: { ui: "Arial" } });
    m3.setAppearanceCustomization(newer);
    expect(() => m3.saveAppearanceCustomizationProposal(prop, orig)).toThrow("外观已在其他操作中修改");
    eq(m3.getAppearanceCustomization(), newer);

    const props = new Map<string, string>([["--kulo-chat-font-size", "17px"]]);
    const el = { dataset: {} as Record<string, string>, style: { setProperty: (k: string, v: string) => props.set(k, v),
      removeProperty: (k: string) => props.delete(k) } } as unknown as HTMLElement;
    const themed = valApp({ fonts: { chat: "Georgia" }, useDefaultColors: false });
    m3.applyAppearanceCustomizationToRoot(themed, "dark", el);
    eq([el.dataset.customAppearance, props.get("--surface")], ["true", themed.palettes.dark.surface]);
    expect(props.get("--font-sans")).toContain("system-ui");
    m3.applyAppearanceCustomizationToRoot(themed, "light", el);
    eq(props.get("--surface"), themed.palettes.light.surface);
    m3.applyAppearanceCustomizationToRoot(null, "light", el);
    eq([el.dataset.customAppearance, [...props]], [undefined, [["--kulo-chat-font-size", "17px"]]]);
  });
});
