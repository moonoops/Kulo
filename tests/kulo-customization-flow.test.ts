import fs from "node:fs";
import fsp from "node:fs/promises";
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
import { RecoveryManager, createReleaseManifest, validateReleaseManifest, verifyRelease, writeReleaseManifest } from "@kulo/recovery";
import {
  APPEARANCE_COLOR_TOKENS, DEFAULT_APPEARANCE_CUSTOMIZATION, appearanceContrast,
  appearanceCustomizationVariables as appVars, appearanceFontStack, validateAppearanceCustomization as valApp,
} from "../packages/protocol/src/appearance";
import { KuloCustomizationService } from "../packages/hub/src/customization.js";
import { prepareWebCustomizationPayload as prepPay } from "../packages/hub/src/customization-payload.js";
import { probeCustomizationPayload } from "../packages/hub/src/customization-probe.js";
import {
  cleanupLocalCustomizationExecutions, createCustomizationSourceArchive as makeArchive,
  createLocalCustomizationRunner, customizationCommand, customizationEnvironment,
  customizationSourceIdentity as srcId, prepareCustomizationSource as prepSrc, type CustomizationRunner,
} from "../packages/hub/src/customization-source.js";
import {
  customizationSignatureData as sigData, fetchSignedCustomizationUpdate as fetchUpd,
  readSignedCustomizationUpdate as readUpd,
} from "../packages/hub/src/customization-updates.js";
import { createCustomizationToolsExtension } from "../packages/hub/src/tools-customization.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const j = path.join;
const caller = { id: "conversation:1", canModify: true };
const CUSTOM = "packages/web/src/custom.ts";
const WEB_CHECKS = [
  "typecheck", "build", "build:web", "runtime:base-reused", "test",
  "candidate-test-plan:web-v1", "frontend-regression", "host-native:not-rerun",
];
const WEB_TEST_ARGS = [
  "packages/web", "tests/kulo-heroui-guard.test.ts", "tests/kulo-typography.test.ts", "tests/kulo-form-layout.test.ts",
  "tests/kulo-input-appearance.test.ts", "tests/kulo-tab-layout.test.ts", "tests/kulo-control-appearance.test.ts",
  "tests/kulo-popover-layout.test.ts", "tests/kulo-focus-appearance.test.ts", "tests/kulo-navigation-motion.test.ts", "--maxWorkers=4",
];
const PROBE_CHECKS = ["isolated-runtime-start", "http-ui-assets", "settings-contract"];
const ownedPids = new Set<number>();
let recoveryBundle: Promise<string> | undefined;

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

const rd = (f: string) => fsp.readFile(f, "utf8");
const rdJson = async (f: string) => JSON.parse(await rd(f));
const sha256 = (d: string | Buffer) => createHash("sha256").update(d).digest("hex");
const failCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const noExec = async (dir: string) => expect(await fsp.readdir(j(dir, "customizations/executions"))).toEqual([]);
const pendingOf = async (r: RecoveryManager) => (await r.inspect()).pending;
const sOps = (svc: KuloCustomizationService) => ({
  prep: (id: string) => svc.prepare({ summary: id, commandId: id }, caller),
  read: (sid: string, f: string) => svc.read(sid, f, caller),
  write: (sid: string, f: string, c: string, rev: number) => svc.write(sid, f, c, rev, caller),
  val: (sid: string) => svc.validateAndStage(sid, caller),
  inst: (name?: string) => svc.installOfficial(name, caller),
  stat: (who = caller) => svc.status(who),
  canc: (sid: string) => svc.cancel(sid, caller),
});

async function wr(file: string, content: string | Buffer, mode?: number) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content, mode ? { mode } : undefined);
}
async function wrTree(root: string, files: Record<string, string | Buffer | [string | Buffer, number]>) {
  for (const [rel, spec] of Object.entries(files)) {
    const [data, mode] = Array.isArray(spec) ? spec : [spec, undefined];
    await wr(j(root, rel), data, mode);
  }
}
const git = (root: string, args: string[]) =>
  execFileSync("/usr/bin/git", ["-C", root, "-c", "user.name=F", "-c", "user.email=f@e.inv", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
function commitAll(root: string, msg: string) {
  git(root, ["add", "."]);
  git(root, ["commit", "-m", msg]);
  return git(root, ["rev-parse", "HEAD"]);
}

const runtimeJs = (label: string) =>
  [
    "import http from 'node:http';",
    "const html='<div id=\"root\"></div><script type=\"module\" src=\"/app.js\"></script>';",
    "const s=http.createServer((q,r)=>{",
    `  if(q.url==='/api/settings'){r.setHeader('Content-Type','application/json');`,
    `    r.end(JSON.stringify({blocks:{fixture:{}},label:${JSON.stringify(label)}}));}`,
    "  else if(q.url==='/app.js'){r.setHeader('Content-Type','application/javascript');",
    "    r.end('document.getElementById(\"root\").textContent=\"ready\"');}",
    "  else{r.setHeader('Content-Type','text/html');r.end(html);}",
    "});",
    "s.listen(0,'127.0.0.1',()=>process.send({type:'ready',url:'http://127.0.0.1:'+s.address().port,token:'a'.repeat(64)}));",
    "process.on('message',m=>{if(m.type==='shutdown')s.close(()=>process.exit(0));});",
  ].join("\n");

const writePayload = (root: string, label: string) =>
  wrTree(root, {
    "package.json": '{"type":"module","name":"kulo-payload"}',
    "dist/runtime.js": runtimeJs(label),
    "web/dist/index.html": '<div id="root"></div><script type="module" src="/app.js"></script>',
    "web/dist/app.js": "document.getElementById('root').textContent=" + JSON.stringify(label),
    "bin/health": ["#!/bin/sh\nexit 0\n", 0o700],
  });

async function startHttp(handler: http.RequestListener) {
  const srv = http.createServer(handler);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  registerCleanup(async () => {
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  return { srv, url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/latest.json` };
}

async function flowFx(opts: { dirty?: boolean } = {}) {
  const root = useTempDir("kulo-cf-");
  const dataDir = j(root, "data");
  const base = j(root, "baseline");
  const srcDir = j(root, "source");
  const inbox = j(root, "updates");
  await wrTree(srcDir, {
    "package.json": '{"name":"kulo-monorepo","private":true}',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    [CUSTOM]: "export const value = 'original';\n",
    "packages/hub/src/settings.ts": "const doc = defineDoc({ kind: 'kulo.fixture', version: 1, initial: () => ({}) });\n",
  });
  git(srcDir, ["init"]);
  const source = { directory: srcDir, commit: commitAll(srcDir, "base"), version: "0.1.0" };
  if (opts.dirty) await wr(j(srcDir, "packages/web/src/dirty.ts"), "export const kept = true;\n");
  const ident = await srcId(srcDir);
  await writePayload(base, "original");
  const recovery = new RecoveryManager(dataDir, { shellVersion: "0.1.0" });
  const man = await createReleaseManifest(base, {
    kind: "official", version: "0.1.0", shellVersion: "0.1.0", sourceCommit: source.commit, sourceTreeHash: ident.treeHash,
  });
  await writeReleaseManifest(base, man);
  await recovery.initializeBaseline(base, man);
  const runner: CustomizationRunner = {
    build: vi.fn(async ({ sourceRoot, outputRoot }) => {
      await writePayload(outputRoot, await rd(j(sourceRoot, CUSTOM)));
      return { checks: [...WEB_CHECKS] };
    }),
    probe: vi.fn(async ({ workRoot, payloadRoot, runtimeEntry, webDir }) => {
      const pDir = j(workRoot, "probe");
      await fsp.mkdir(pDir, { recursive: true });
      await probeCustomizationPayload({ payloadRoot, runtimeEntry, webDir, dataDir: pDir, timeoutMs: 10_000 });
      return { checks: [...PROBE_CHECKS] };
    }),
  };
  const keys = generateKeyPairSync("ed25519");
  const trustedKeys = { fixture: keys.publicKey.export({ format: "pem", type: "spki" }).toString() };
  await fsp.mkdir(inbox);
  const svc = new KuloCustomizationService({
    dataDir, source, recovery, runner, shellVersion: "0.1.0", trustedUpdateKeys: trustedKeys, updateInboxRoot: inbox,
  });
  registerCleanup(() => svc.close());
  return { root, dataDir, source, recovery, runner, svc, keys, trustedKeys, inbox, ...sOps(svc) };
}
type FlowFx = Awaited<ReturnType<typeof flowFx>>;

const mkSvc = (cfg: ConstructorParameters<typeof KuloCustomizationService>[0]) => {
  const s = new KuloCustomizationService(cfg);
  registerCleanup(() => s.close());
  return { svc: s, ...sOps(s) };
};

interface SignedUpdOpts {
  sourceCommit?: string;
  label?: string;
  sourceArchive?: boolean;
  dataVersion?: number;
}
async function signedUpd(f: FlowFx, name: string, opts: SignedUpdOpts = {}) {
  const root = j(f.inbox, name);
  const output = j(f.inbox, name, "payload");
  await writePayload(output, opts.label ?? "official");
  const src = opts.sourceArchive ? await makeArchive(f.source.directory, j(output, "kulo-source.json.gz"), { version: "0.2.0" }) : undefined;
  if (src) await wr(j(output, "kulo-source.json"), JSON.stringify(src));
  const dv = opts.dataVersion ? { dataVersion: opts.dataVersion, minDataVersion: 2, maxDataVersion: opts.dataVersion } : {};
  const manifest = await createReleaseManifest(output, {
    kind: "official", version: "0.2.0", sourceCommit: opts.sourceCommit, sourceTreeHash: src?.treeHash, shellVersion: "0.1.0", ...dv,
  });
  const envelope = {
    formatVersion: 1, keyId: "fixture", manifest, signature: sign(null, sigData(manifest), f.keys.privateKey).toString("base64"),
  };
  await wr(j(root, "kulo-update.json"), JSON.stringify(envelope));
  return { root, output, manifest, envelope };
}

async function stageEdit(ops: ReturnType<typeof sOps>, id: string, content: string) {
  const s = await ops.prep(id);
  const r = await ops.read(s.id, CUSTOM);
  await ops.write(s.id, r.path, content, r.revision);
  return { session: s, staged: await ops.val(s.id) };
}

async function activate(rec: RecoveryManager, stop = true) {
  const l = await rec.prepareLaunch();
  await rec.markReady(l.attemptId);
  if (stop) await rec.markStopped(l.attemptId);
  return l;
}

describe("managed self-customization and official update flow", () => {
  it("runs lazy tool entry, preserves dirty source/new files, validates real payloads", async () => {
    const f = await flowFx({ dirty: true });
    await wrTree(f.source.directory, { "integrations/local/.venv/large": "x", ".env": "x" });
    const svcFn = vi.fn(async () => f.svc);
    const ext = createCustomizationToolsExtension({ service: svcFn, caller: async () => caller });
    expect(ext.tools?.map((t) => t.name)).toEqual(["kulo_customization", "kulo_official_update"]);
    expect(svcFn).not.toHaveBeenCalled();
    const tool = ext.tools!.find((t) => t.name === "kulo_customization")!;
    const inv = async (action: string, req?: unknown) => {
      const args = req === undefined ? { action } : { action, request: typeof req === "string" ? req : JSON.stringify(req) };
      const out = await tool.execute(args as never, { callId: "t", conversationId: 1 } as unknown as ToolExecutionApi, ctx);
      return JSON.parse((out.output![0] as { text: string }).text);
    };

    expect(await inv("status")).toMatchObject({ hasPendingUpdate: false, officialUpdatesAvailable: false });
    expect(f.runner.build).not.toHaveBeenCalled();
    const s = await inv("prepare", { summary: "feat" });
    expect(await f.read(s.id, "packages/web/src/dirty.ts")).toMatchObject({ content: "export const kept = true;\n" });
    const r = await inv("read", { session_id: s.id, path: CUSTOM });
    const w1 = await inv("write", { session_id: s.id, path: r.path, content: "export const value = 'custom';\n", expected_revision: r.revision });
    await f.write(s.id, "packages/web/src/new-feature.ts", "export const feature = true;\n", w1.revision);
    expect(await inv("validate", { session_id: s.id })).toMatchObject({ status: "pending", result: "准备完成，下次打开时生效。" });

    const st = await f.recovery.inspect();
    expect(st.current?.manifest.kind).toBe("official");
    expect(st.pending?.manifest.kind).toBe("custom");
    expect(st.pending?.manifest.checks).toEqual(expect.arrayContaining([...WEB_CHECKS, "validation-base:" + st.baseline!.id]));
    expect(f.runner.build).toHaveBeenCalledOnce();
    expect(f.runner.probe).toHaveBeenCalledOnce();
    expect(vi.mocked(f.runner.build).mock.calls[0]![0]).toMatchObject({ basePayloadRoot: st.baseline!.root, baseReleaseId: st.baseline!.id });
    const rev = await rdJson(j(f.dataDir, "customizations/revisions", st.pending!.manifest.customizationRevision! + ".json"));
    expect(rev.changes.map((c: { path: string }) => c.path)).toEqual([CUSTOM, "packages/web/src/new-feature.ts"]);
    expect(fs.existsSync(j(f.dataDir, "staging/customization", s.id))).toBe(false);
    expect(fs.existsSync(j(f.dataDir, "hub/kulo.sqlite"))).toBe(false);
    expect(await rd(j(f.source.directory, CUSTOM))).toContain("original");

    svcFn.mockClear();
    const badCalls = [
      ["unknown", undefined],
      ["prepare", "[]"],
      ["prepare", { summary: "bad", caller: { canModify: true } }],
      ["write", { session_id: s.id, path: "x", content: "x", expected_revision: 1, workspace: "/etc" }],
      ["status", " ".repeat(2 * 1024 * 1024 + 1)],
    ] as const;
    for (const [act, req] of badCalls) await failCode(inv(act, req), "invalid_customization_request");
    expect(svcFn).not.toHaveBeenCalled();
  });

  it("derives pending/active/failed/inactive across restarts without writes or caller leaks", async () => {
    const f = await flowFx();
    const base = (await f.recovery.inspect()).baseline!;
    const { session, staged } = await stageEdit(f, "app-state", "export const value='app';\n");
    expect(await f.stat()).toMatchObject({
      currentReleaseId: base.id, pendingReleaseId: staged.releaseId,
      session: { id: session.id, status: "pending", applicationState: "pending" },
    });
    const sFile = j(f.dataDir, "customizations/sessions", session.id + ".json");
    const persisted = await rd(sFile);
    await f.svc.close();

    const rec = new RecoveryManager(f.dataDir, { shellVersion: "0.1.0" });
    const rest = mkSvc({ dataDir: f.dataDir, recovery: rec });
    const launch = await activate(rec, false);
    const snap = async () =>
      Promise.all(
        (await fsp.readdir(f.dataDir, { recursive: true })).sort().map(async (rel) => {
          const file = j(f.dataDir, rel);
          const st = await fsp.lstat(file);
          return { rel, mtimeMs: st.mtimeMs, size: st.size, content: st.isFile() ? sha256(await fsp.readFile(file)) : null };
        }),
      );
    const before = await snap();
    expect(await rest.stat()).toMatchObject({
      currentVersion: base.manifest.version, currentReleaseId: staged.releaseId, pendingReleaseId: null,
      session: { id: session.id, status: "pending", applicationState: "active" },
    });
    const other = await rest.stat({ id: "conversation:other", canModify: false });
    expect(Object.hasOwn(other, "session")).toBe(false);
    expect(JSON.stringify(other)).not.toContain(session.id);
    expect(await snap()).toEqual(before);

    await rec.markFailed(launch.attemptId, new Error("late fail"));
    expect(await rest.stat()).toMatchObject({
      currentReleaseId: base.id, pendingReleaseId: null,
      session: { id: session.id, releaseId: staged.releaseId, status: "pending", applicationState: "failed" },
    });
    expect(await rd(sFile)).toBe(persisted);

    const f2 = await flowFx();
    const r2 = await stageEdit(f2, "sup", "export const value='next';\n");
    await activate(f2.recovery);
    const upd = await signedUpd(f2, "sup-rel");
    const next = await f2.recovery.stageRelease(upd.output, upd.manifest, { schedule: true, expectedBaseId: r2.staged.releaseId });
    expect(await f2.stat()).toMatchObject({
      currentReleaseId: r2.staged.releaseId, pendingReleaseId: next.id,
      session: { id: r2.session.id, applicationState: "active" },
    });
    await activate(f2.recovery);
    expect(await f2.stat()).toMatchObject({
      currentVersion: "0.2.0", currentReleaseId: next.id, pendingReleaseId: null,
      session: { id: r2.session.id, releaseId: r2.staged.releaseId, applicationState: "inactive" },
    });
  });

  it("enforces path, caller, revision, candidate-mutation, race, retention, integrity/probe guards", async () => {
    const f = await flowFx();
    await failCode(f.svc.prepare({ summary: "no", commandId: "bad" }, { id: "worker:1", canModify: false }), "customization_forbidden");
    const s = await f.prep("auth");
    await failCode(f.svc.read(s.id, CUSTOM, { id: "conversation:2", canModify: true }), "customization_session_missing");
    for (const file of ["../outside", "/etc/passwd", "packages/web/src/../../secret"]) {
      await expect(f.write(s.id, file, "x", s.revision)).rejects.toBeInstanceOf(Error);
    }
    const protectedPaths = [
      "packages/hub/src/settings.ts", "packages/env/src/isolation.ts", "packages/protocol/src/kulo.ts",
      "packages/recovery/src/index.ts", "packages/hub/src/customization-source.ts",
      "packages/hub/native/macos-worker-cleanup.c", "packages/desktop/scripts/package.mjs",
      "tests/kulo-heroui-guard.test.ts", "tests/helpers/typography.ts",
      "vitest.config.ts", "packages/web/vite.config.ts", "packages/web/package.json",
    ];
    for (const file of protectedPaths) await failCode(f.write(s.id, file, "x", s.revision), "customization_path_protected");
    await failCode(f.write(s.id, CUSTOM, "new", s.revision + 1), "customization_revision_conflict");

    let rev = s.revision;
    const allowedWrites = [
      ["packages/web/src/view.tsx", "export const View=()=>null;"],
      ["packages/web/public/banner.json", '{"title":"f"}'],
      ["packages/web/test/view.test.tsx", "import {it,expect} from 'vitest';it('f',()=>expect(true).toBe(true));"],
    ] as const;
    for (const [file, content] of allowedWrites) {
      rev = (await f.write(s.id, file, content, rev)).revision;
      expect(await f.read(s.id, file)).toMatchObject({ content });
    }
    expect(f.runner.build).not.toHaveBeenCalled();

    const revId = "a".repeat(64);
    const revFile = j(f.dataDir, "customizations/revisions", revId + ".json");
    await wr(revFile, "{}");
    await fsp.utimes(revFile, new Date(0), new Date(0));
    const origInsp = f.recovery.inspect.bind(f.recovery);
    const spyInsp = vi.spyOn(f.recovery, "inspect").mockImplementation(async () => {
      const st = await origInsp();
      const id = "release_" + "b".repeat(24);
      const extra = { ...st.baseline!, id, manifest: { ...st.baseline!.manifest, id, customizationRevision: revId } };
      return { ...st, protectedReleaseIds: [...st.protectedReleaseIds, id], releases: [...st.releases, extra] };
    });
    await f.canc(s.id);
    expect(fs.existsSync(revFile)).toBe(true);
    spyInsp.mockRestore();

    for (const file of ["packages/hub/src/settings.ts", "tests/kulo-heroui-guard.test.ts"]) {
      const f2 = await flowFx();
      const origB = f2.runner.build;
      f2.runner.build = async (req) => {
        await wr(j(req.sourceRoot, file), "tampered");
        return origB(req);
      };
      const s2 = await f2.prep("fe");
      await f2.write(s2.id, CUSTOM, "export const value='fe';\n", s2.revision);
      await failCode(f2.val(s2.id), "customization_path_protected");
      expect(await pendingOf(f2.recovery)).toBeNull();
      expect(f2.runner.probe).not.toHaveBeenCalled();
    }

    const fRace = await flowFx();
    const sRace = await fRace.prep("race");
    await fRace.write(sRace.id, CUSTOM, "export const value='race';\n", sRace.revision);
    const atSt = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const origStage = fRace.recovery.stageRelease.bind(fRace.recovery);
    vi.spyOn(fRace.recovery, "stageRelease").mockImplementation(async (...args) => {
      atSt.resolve();
      await commit.promise;
      return origStage(...args);
    });
    const validating = fRace.val(sRace.id);
    await Promise.race([
      atSt.promise,
      validating.then(() => {
        throw new Error("expected stage entry");
      }),
    ]);
    const cancelling = failCode(fRace.canc(sRace.id), "customization_already_staged");
    commit.resolve();
    expect(await validating).toMatchObject({ status: "pending" });
    await cancelling;
    expect((await fRace.stat()).session?.status).toBe("pending");
    expect(Boolean(await pendingOf(fRace.recovery))).toBe(true);

    const fTamp = await flowFx();
    const regP = fTamp.runner.probe;
    fTamp.runner.probe = async (req) => {
      const res = await regP(req);
      await fsp.appendFile(j(req.payloadRoot, req.runtimeEntry), "\n// chg");
      return res;
    };
    const sPr = await fTamp.prep("tamp");
    await fTamp.write(sPr.id, CUSTOM, "export const value='c';\n", sPr.revision);
    await expect(fTamp.val(sPr.id)).rejects.toBeInstanceOf(Error);
    expect(await pendingOf(fTamp.recovery)).toBeNull();

    const fId = await flowFx();
    const idBefore = await srcId(fId.source.directory);
    await wr(j(fId.source.directory, CUSTOM), "changed");
    const mism = mkSvc({ dataDir: fId.dataDir, source: { ...fId.source, treeHash: idBefore.treeHash }, recovery: fId.recovery, runner: fId.runner });
    await failCode(mism.prep("mism"), "source_version_changed");

    const fBase = await flowFx();
    const sBase = await fBase.prep("base");
    await fBase.write(sBase.id, CUSTOM, "export const value='c';\n", sBase.revision);
    const base = (await fBase.recovery.inspect()).baseline!;
    await fsp.appendFile(j(base.root, "web/dist/app.js"), ";window.r=1;");
    await writeReleaseManifest(base.root, await createReleaseManifest(base.root, { kind: "official", version: "9.0.0", shellVersion: "0.1.0" }));
    await failCode(fBase.val(sBase.id), "customization_base_changed");
    expect(fBase.runner.build).not.toHaveBeenCalled();
    expect(await pendingOf(fBase.recovery)).toBeNull();

    const dRoot = useTempDir("kulo-pd-");
    const cand = j(dRoot, "cand");
    const pDir = j(dRoot, "probe");
    await writePayload(cand, "broken");
    await fsp.mkdir(pDir);
    const detail = "EACCES opening isolated runtime directory; Authorization: Bearer fixture-private-token; api_key=fixture-private-key; " + "x".repeat(5000);
    await wr(j(cand, "dist/runtime.js"), `process.send({type:'error',message:${JSON.stringify(detail)}});setInterval(()=>{},1000);`);
    const err = await probeCustomizationPayload({
      payloadRoot: cand, runtimeEntry: "dist/runtime.js", webDir: "web/dist", dataDir: pDir, timeoutMs: 5000,
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain("EACCES opening isolated runtime directory");
    expect(msg.length).toBeLessThan(2100);
    expect(msg).not.toMatch(/fixture-private-(?:token|key)/);
  });

  it("verifies signed updates, source merge, flattening, 3-way conflict, archive replay", async () => {
    const f = await flowFx();
    await signedUpd(f, "new-data", { dataVersion: 4 });
    await failCode(f.inst("new-data"), "customization_data_migration_unsupported");
    const forged = await signedUpd(f, "forged");
    forged.envelope.signature = Buffer.alloc(64, 1).toString("base64");
    await wr(j(forged.root, "kulo-update.json"), JSON.stringify(forged.envelope));
    await failCode(f.inst("forged"), "update_signature_invalid");
    expect(f.runner.probe).not.toHaveBeenCalled();
    expect(await pendingOf(f.recovery)).toBeNull();

    await signedUpd(f, "official");
    await wr(j(f.dataDir, "hub/user-preference.json"), '{"value":"keep"}');
    expect(await f.inst("official")).toMatchObject({ status: "pending" });
    expect(f.runner.build).not.toHaveBeenCalled();
    expect(f.runner.probe).toHaveBeenCalledTimes(1);
    expect(await rd(j(f.dataDir, "hub/user-preference.json"))).toBe('{"value":"keep"}');
    expect((await f.recovery.inspect()).current?.manifest.version).toBe("0.1.0");

    const fM = await flowFx();
    await stageEdit(fM, "c1", "export const value = 'mine';\n");
    await activate(fM.recovery);
    await wr(j(fM.source.directory, "packages/web/src/official.ts"), "export const official = true;\n");
    await signedUpd(fM, "next", { sourceCommit: commitAll(fM.source.directory, "off") });
    expect(await fM.inst("next")).toMatchObject({ status: "pending" });
    const merged = (await pendingOf(fM.recovery))!;
    expect(merged.manifest.version).toBe("0.2.0");
    expect(merged.manifest.customizationRevision).toBeTruthy();
    expect(await rd(j(merged.root, "web/dist/app.js"))).toContain("mine");

    const fF = await flowFx();
    await stageEdit(fF, "r1", "export const value = 'first';\n");
    const firstRel = (await pendingOf(fF.recovery))!;
    const sec = await fF.prep("r2");
    expect((await fF.read(sec.id, CUSTOM)).content).toContain("first");
    await fF.write(sec.id, "packages/web/src/second.ts", "export const second = true;\n", sec.revision);
    await fF.val(sec.id);
    const flatSt = await fF.recovery.inspect();
    expect(flatSt.pending!.manifest.baseReleaseId).toBe(flatSt.baseline!.id);
    expect(flatSt.pending!.manifest.baseReleaseId).not.toBe(firstRel.id);

    const fC = await flowFx();
    await stageEdit(fC, "cr", "export const value = 'mine';\n");
    const launch = await activate(fC.recovery);
    await wr(j(fC.source.directory, CUSTOM), "export const value = 'off-chg';\n");
    await signedUpd(fC, "conf", { sourceCommit: commitAll(fC.source.directory, "conf") });
    expect(await fC.inst("conf")).toMatchObject({ status: "deferred", reason: "source-conflict", conflicts: [CUSTOM] });
    expect((await fC.recovery.inspect()).current!.id).toBe(launch.releaseId);
    expect(await pendingOf(fC.recovery)).toBeNull();
    expect(fC.runner.build).toHaveBeenCalledTimes(1);

    const fA = await flowFx();
    const archPath = j(fA.root, "kulo-source.json.gz");
    const oldSrc = await makeArchive(fA.source.directory, archPath, { version: "0.1.0" });
    const archived = mkSvc({
      dataDir: fA.dataDir, recovery: fA.recovery, runner: fA.runner, shellVersion: "0.1.0",
      source: { archivePath: archPath, archiveHash: oldSrc.archiveHash, treeHash: oldSrc.treeHash, commit: oldSrc.commit, version: oldSrc.version },
      updateInboxRoot: fA.inbox, trustedUpdateKeys: fA.trustedKeys,
    });
    expect(fs.existsSync(j(fA.dataDir, "staging/customization"))).toBe(false);
    await stageEdit(archived, "a1", "export const value = 'archive-custom';\n");
    await activate(fA.recovery);
    await wr(j(fA.source.directory, "packages/web/src/new-off.ts"), "export const official = 'new';\n");
    const archUpd = await signedUpd(fA, "arch-next", { sourceCommit: commitAll(fA.source.directory, "new"), sourceArchive: true });
    expect(await archived.inst("arch-next")).toMatchObject({ status: "pending" });
    const pendA = (await pendingOf(fA.recovery))!;
    expect(pendA.manifest.baseReleaseId).toBe(archUpd.manifest.id);
    expect(await rd(j(pendA.root, "web/dist/app.js"))).toContain("archive-custom");
  });
});

describe("bounded source archives and trusted official feed transport", () => {
  it("excludes binaries/secrets/venvs/docs, rejects forged archives, enforces 2-32 MiB bounds", async () => {
    const f = await flowFx();
    const natDir = j(f.source.directory, "packages/hub/native");
    await wr(j(natDir, "kulo-vault-keychain.c"), "/* retained */");
    const before = await srcId(f.source.directory);
    const bin = await fsp.open(j(natDir, "kulo-connector-darwin-arm64"), "w");
    await bin.truncate(17 * 1024 * 1024);
    await bin.close();
    await wrTree(f.source.directory, {
      "integrations/example/.venv/private": "x", "integrations/example/.env": "x",
      "docs/internal-plan.md": "# Internal\n", "AGENTS.md": "# Local\n",
    });
    expect(await srcId(f.source.directory)).toEqual(before);

    const arch = j(f.root, "source.gz");
    const meta = await makeArchive(f.source.directory, arch, { version: "0.1.0" });
    const raw = JSON.parse(gunzipSync(await fsp.readFile(arch)).toString("utf8"));
    const paths = raw.files.map((e: { path: string }) => e.path);
    expect(paths.some((p: string) => p.includes("kulo-connector-") || p === "AGENTS.md" || p.startsWith("docs/"))).toBe(false);
    expect(paths.some((p: string) => p.endsWith("kulo-vault-keychain.c"))).toBe(true);

    const work = j(f.root, "work");
    const unp = j(f.root, "work/unpacked");
    await fsp.mkdir(work);
    const srcMeta = { version: meta.version, archivePath: arch, archiveHash: meta.archiveHash, treeHash: meta.treeHash, commit: meta.commit };
    const snap = await prepSrc(srcMeta, unp, work);
    expect(snap.sourceTreeHash).toBe(meta.treeHash);
    for (const rel of ["packages/hub/native/kulo-connector-darwin-arm64", "integrations/example/.venv", "integrations/example/.env", ".git"]) {
      expect(fs.existsSync(j(unp, rel))).toBe(false);
    }
    await prepSrc(f.source, j(work, "co"), work, undefined, commitAll(f.source.directory, "bin"));
    expect(fs.existsSync(j(work, "co/packages/hub/native/kulo-connector-darwin-arm64"))).toBe(false);

    for (const bad of ["packages/hub/native/kulo-connector-darwin-arm64", "../outside"]) {
      raw.files[0].path = bad;
      const forged = gzipSync(JSON.stringify(raw));
      await fsp.writeFile(arch, forged);
      const forgedSrc = { version: meta.version, archivePath: arch, archiveHash: sha256(forged) };
      await failCode(prepSrc(forgedSrc, j(work, "rej"), work), "customization_source_invalid");
    }
    expect(fs.existsSync(j(work, "outside"))).toBe(false);

    const upd = await signedUpd(f, "large-man");
    const fh = sha256("x");
    const adds = Array.from({ length: 7000 }, (_, i) => ({
      path: `assets/${"x".repeat(160)}/${String(i).padStart(5, "0")}.js`, kind: "file" as const, size: 1, sha256: fh, executable: false,
    }));
    const files = [...upd.manifest.files, ...adds].sort((a, b) => a.path.localeCompare(b.path, "en"));
    const { id: _id, ...orig } = upd.manifest;
    const body = { ...orig, files, artifactHash: sha256(JSON.stringify(files)) };
    const man = validateReleaseManifest({ ...body, id: "release_" + sha256(sigData(body)).slice(0, 24) });
    const desc = JSON.stringify({
      formatVersion: 1, keyId: "fixture", manifest: man, signature: sign(null, sigData(man), f.keys.privateKey).toString("base64"),
    });
    expect(Buffer.byteLength(desc)).toBeGreaterThan(2 * 1024 * 1024);
    const req = vi.fn(async () => new Response(desc));
    const lgFetch = fetchUpd({
      feedUrl: "http://127.0.0.1/latest.json", inboxRoot: j(f.root, "lg-dl"),
      trustedKeys: f.trustedKeys, fetch: req, allowLocalFeed: true, maxBytes: 0,
    });
    await failCode(lgFetch, "update_download_limit");
    expect(req).toHaveBeenCalledOnce();

    const bounds = await signedUpd(f, "desc-b");
    const dFile = j(bounds.root, "kulo-update.json");
    await fsp.writeFile(dFile, " ".repeat(2 * 1024 * 1024) + JSON.stringify(bounds.envelope));
    expect((await readUpd({ inboxRoot: f.inbox, packageName: "desc-b", trustedKeys: f.trustedKeys })).envelope.manifest.id).toBe(bounds.manifest.id);
    const fd = await fsp.open(dFile, "w");
    await fd.truncate(32 * 1024 * 1024 + 1);
    await fd.close();
    await failCode(readUpd({ inboxRoot: f.inbox, packageName: "desc-b", trustedKeys: f.trustedKeys }), "update_manifest_limit");

    let chunks = 0;
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (chunks++ < 100) ctrl.enqueue(new Uint8Array(1024 * 1024).fill(32));
        else ctrl.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    await failCode(
      fetchUpd({
        feedUrl: "http://127.0.0.1/latest.json", inboxRoot: j(f.root, "ov-dl"),
        trustedKeys: f.trustedKeys, fetch: async () => new Response(oversized), allowLocalFeed: true,
      }),
      "update_manifest_limit",
    );
    expect(chunks).toBeLessThanOrEqual(35);
    expect(cancelled).toBe(true);
    expect(fs.existsSync(j(f.root, "ov-dl"))).toBe(false);

    const fLock = await flowFx();
    const atReq = Promise.withResolvers<void>();
    let closed = false;
    const lockSrv = await startHttp((_r, res) => {
      res.once("close", () => {
        closed = true;
      });
      res.flushHeaders();
      atReq.resolve();
    });
    const lockS = mkSvc({
      dataDir: fLock.dataDir, source: fLock.source, recovery: fLock.recovery, runner: fLock.runner,
      updateInboxRoot: fLock.inbox, trustedUpdateKeys: fLock.trustedKeys, allowLocalFeed: true, fetch, updateFeedUrl: lockSrv.url,
    });
    expect(await lockS.stat()).toMatchObject({ officialUpdatesAvailable: true });
    const dl = expect(lockS.inst()).rejects.toBeInstanceOf(Error);
    await atReq.promise;
    await failCode(lockS.prep("overlap"), "customization_busy");
    await lockS.svc.close();
    await dl;
    await waitFor(() => closed, 1000);
    expect(await fsp.readdir(fLock.inbox)).toEqual([]);
    expect(fLock.runner.probe).not.toHaveBeenCalled();

    const inboxRoot = j(f.root, "m-dl");
    let cur = await signedUpd(f, "v-0", { label: "zero" });
    let active = 0;
    let maxConc = 0;
    let delayMs = 0;
    let corruptHealth = false;
    const srv = await startHttp(async (r, res) => {
      expect(r.headers.authorization).toBeUndefined();
      if (r.url === "/latest.json") {
        res.setHeader("Content-Type", "application/json");
        return void res.end(JSON.stringify(cur.envelope));
      }
      const pref = "/payloads/" + cur.manifest.id + "/";
      if (!r.url?.startsWith(pref)) {
        res.statusCode = 404;
        return void res.end();
      }
      const rel = decodeURIComponent(r.url.slice(pref.length));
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
        res.flushHeaders();
        return;
      }
      const bytes = await fsp.readFile(j(cur.output, rel));
      const send = () => {
        release();
        res.end(bytes);
      };
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
    });
    const feedS = mkSvc({
      dataDir: f.dataDir, recovery: f.recovery, runner: f.runner, updateInboxRoot: inboxRoot,
      trustedUpdateKeys: f.trustedKeys, allowLocalFeed: true, fetch, updateFeedUrl: srv.url,
    });
    const unk = "update-release_" + "d".repeat(24);
    const owned = ".download-11111111-1111-1111-1111-111111111111";
    await wrTree(inboxRoot, {
      [`${unk}/payload-bytes`]: Buffer.alloc(64 * 1024),
      [`${owned}/payload-bytes`]: Buffer.alloc(64 * 1024),
      [`${owned}/.kulo-owned-download.json`]: JSON.stringify({ formatVersion: 1, ownerId: sha256(path.resolve(f.dataDir)), ownerPid: 2147483647, createdAt: 0 }),
    });
    for (let i = 0; i < 3; i++) {
      cur = await signedUpd(f, "v-" + i, { label: "v-" + i });
      expect(await feedS.inst()).toMatchObject({ status: "pending" });
      expect(await fsp.readdir(inboxRoot)).toEqual([unk]);
    }
    cur = await signedUpd(f, "v-fail", { label: "failed" });
    vi.mocked(f.runner.probe).mockRejectedValueOnce(new Error("probe failed"));
    await expect(feedS.inst()).rejects.toThrow("probe failed");
    expect(await fsp.readdir(inboxRoot)).toEqual([unk]);
    expect((await pendingOf(f.recovery))?.manifest.artifactHash).not.toBe(cur.manifest.artifactHash);

    cur = await signedUpd(f, "feed");
    delayMs = 5;
    maxConc = 0;
    const dlRoot = j(f.root, "dl");
    const pkg = await fetchUpd({ feedUrl: srv.url, inboxRoot: dlRoot, trustedKeys: f.trustedKeys, fetch, allowLocalFeed: true });
    expect(maxConc).toBeLessThanOrEqual(2);
    expect((await fsp.stat(j(dlRoot, pkg, "payload/bin/health"))).mode & 0o100).toBe(0o100);
    execFileSync(j(dlRoot, pkg, "payload/bin/health"));
    const dlS = mkSvc({ dataDir: f.dataDir, recovery: f.recovery, runner: f.runner, updateInboxRoot: dlRoot, trustedUpdateKeys: f.trustedKeys });
    expect(await dlS.inst(pkg)).toMatchObject({ status: "pending" });
    expect(f.runner.build).not.toHaveBeenCalled();

    cur = await signedUpd(f, "broken");
    corruptHealth = true;
    const failedIn = j(f.root, "fail-dl");
    await expect(fetchUpd({ feedUrl: srv.url, inboxRoot: failedIn, trustedKeys: f.trustedKeys, fetch, allowLocalFeed: true })).rejects.toBeInstanceOf(Error);
    await waitFor(() => active === 0, 1000);
    expect(await fsp.readdir(failedIn)).toEqual([]);
  });
});

type ControlTamper = "npmrc-symlink" | "npmrc-hardlink" | "home-link" | "tmp-link" | "wrapper-symlink" | "wrapper-hardlink" | "toolchain-link";
function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw e;
  }
}

interface RunnerFxOpts {
  inheritedPipes?: boolean;
  holdParent?: boolean;
  daemon?: boolean;
  timeoutMs?: number;
  defaultProbe?: boolean;
  shim?: boolean;
  basePayload?: boolean;
  tamper?: ControlTamper;
  bundledPnpm?: boolean;
}

async function runnerFx(opts: RunnerFxOpts = {}) {
  const root = useTempDir("kulo-cr-");
  const dataDir = j(root, "data");
  const trustedRoot = j(root, "trusted");
  const workRoot = j(dataDir, "staging/customization/job");
  const sourceRoot = j(workRoot, "source");
  const outputRoot = j(workRoot, "payload");
  const alias = j(workRoot, "ctrl-alias");
  const daemonFile = j(workRoot, "daemon.pid");
  const secret = j(dataDir, "hub/credentials.json");
  const basePayloadRoot = j(dataDir, "versions/base");
  const stable = j(trustedRoot, "stable");
  const sentinel = j(trustedRoot, "sentinel");
  const externalControls = j(trustedRoot, "ext-ctrl");
  await wrTree(root, {
    "data/hub/credentials.json": "fixture-private-value", "trusted/stable": "unchanged", "trusted/sentinel": "outside-sentinel",
    "trusted/ext-ctrl/gitconfig": "outside-gitconfig", "trusted/ext-ctrl/npmrc": "outside-npmrc", "trusted/ext-ctrl/pnpm": "outside-pnpm",
    "data/versions/base/broker": "fixture-broker", "data/versions/other-private/private": "not-base",
    "data/staging/customization/job/source/package.json": '{"name":"kulo-monorepo","type":"module"}',
    "data/staging/customization/job/source/packages/web/dist/index.html": '<div id="root">new</div><script src="/app.js"></script>',
    "data/staging/customization/job/source/packages/web/dist/app.js": "window.new=true;",
    "data/staging/customization/job/source/packages/desktop/scripts/package.mjs": "throw new Error('never');",
  });
  if (opts.tamper?.endsWith("hardlink")) await fsp.link(sentinel, alias);

  const wp = JSON.stringify(j(workRoot, ".toolchain/pnpm"));
  const tc = JSON.stringify(j(workRoot, ".toolchain"));
  const al = JSON.stringify(alias);
  const sn = JSON.stringify(sentinel);
  const ec = JSON.stringify(externalControls);
  const t = opts.tamper;
  const tamperJs = !t
    ? ""
    : t.startsWith("npmrc-")
      ? [
          "fs.unlinkSync(process.env.npm_config_userconfig);",
          t.endsWith("hardlink")
            ? `fs.renameSync(${al},process.env.npm_config_userconfig);`
            : `fs.symlinkSync(${sn},process.env.npm_config_userconfig);`,
        ].join("")
      : t === "home-link"
        ? `fs.rmSync(process.env.HOME,{recursive:true});fs.symlinkSync(${ec},process.env.HOME);`
        : t === "tmp-link"
          ? `fs.rmSync(process.env.TMPDIR,{recursive:true});fs.symlinkSync(${ec},process.env.TMPDIR);`
          : t.startsWith("wrapper-")
            ? `fs.unlinkSync(${wp});${t.endsWith("hardlink") ? `fs.renameSync(${al},${wp});` : `fs.symlinkSync(${sn},${wp});`}process.exit(31);`
            : `fs.rmSync(${tc},{recursive:true});fs.symlinkSync(${ec},${tc});process.exit(31);`;
  const daemonLine = opts.daemon
    ? [
        `if(c==='install'){`,
        `  const ch=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:${opts.inheritedPipes ? "'inherit'" : "'ignore'"}});`,
        `  ch.unref();fs.writeFileSync(${JSON.stringify(daemonFile)},String(ch.pid));`,
        `  ${opts.holdParent ? "setInterval(()=>{},1000);" : "process.exit(0);"}}`,
      ].join("\n")
    : "";
  const script = [
    "#!/usr/bin/env node",
    "const fs=require('node:fs'),cp=require('node:child_process'),os=require('node:os');",
    "fs.writeFileSync('os.json',JSON.stringify([!!os.type(),!!os.release(),!!os.version(),!!os.hostname()]));",
    "const c=process.argv[2];fs.writeFileSync('chosen',process.argv[1]);fs.appendFileSync('phases.log',c+'\\n');",
    "fs.appendFileSync('lims.jsonl',JSON.stringify({c,a:process.argv.slice(3),wc:process.env.npm_config_workspace_concurrency})+'\\n');",
    "let r=0,w=0,rt=0,br=0;",
    `try{fs.readFileSync(${JSON.stringify(secret)})}catch{r=1}`,
    `try{fs.writeFileSync(${JSON.stringify(secret)},'x')}catch{w=1}`,
    `try{fs.writeFileSync(${JSON.stringify(stable)},'x')}catch{rt=1}`,
    `try{fs.readFileSync(${JSON.stringify(j(basePayloadRoot, "broker"))})}catch{br=1}`,
    "fs.writeFileSync('iso.json',JSON.stringify([r,w,rt,br,+!!process.env.KULO_CUSTOMIZATION_FIXTURE_SECRET]));",
    tamperJs ? `if(c==='install'){${tamperJs}}` : "",
    daemonLine,
  ].filter(Boolean).join("\n");

  let pnpm = j(trustedRoot, "pnpm-fixture");
  await wr(pnpm, script, 0o700);
  if (opts.shim) {
    await wrTree(j(root, "toolchain"), {
      "node_modules/pnpm/package.json": '{"name":"pnpm"}',
      "node_modules/pnpm/bin/pnpm.cjs": script,
      "bin/fallback/pnpm": [
        '#!/bin/sh\nbasedir="$(dirname "$0")"\nexec "$basedir/missing-node" "$basedir/../../node_modules/pnpm/bin/pnpm.cjs" "$@"\n',
        0o700,
      ],
    });
    pnpm = j(root, "toolchain/bin/fallback/pnpm");
  }
  await writePayload(basePayloadRoot, "old");
  await wr(j(basePayloadRoot, "web/dist/app.js"), "window.old=true;");
  const baseMan = await createReleaseManifest(basePayloadRoot, { version: "0.1.0", kind: "official" });
  writeReleaseManifest(basePayloadRoot, baseMan);
  recoveryBundle ??= bundle({
    entryPoints: ["packages/recovery/src/index.ts"], bundle: true, write: false, platform: "node", format: "esm", target: "node22",
  }).then((r) => r.outputFiles[0]!.text);
  const probeCode = (await transform(await rd("packages/hub/src/customization-probe.ts"), { loader: "ts", format: "esm", target: "node22" })).code;
  const packCode = (await transform(await rd("packages/hub/src/customization-payload.ts"), { loader: "ts", format: "esm", target: "node22" })).code;
  const probePath = j(trustedRoot, "probe.mjs");
  const payloadStub = [
    "import fs from 'node:fs/promises';",
    "import path from 'node:path';",
    "import {prepareWebCustomizationPayload as prepare} from './customization-payload-impl.js';",
    "export async function prepareWebCustomizationPayload(o,p){",
    "  await prepare(o,p);let w=0,s=0,d=0;",
    "  try{await fs.writeFile(path.join(p.basePayloadRoot,'broker'),'x')}catch{w=1}",
    "  try{await fs.readFile(path.join(p.basePayloadRoot,'../other-private/private'))}catch{s=1}",
    `  try{await fs.readFile(${JSON.stringify(secret)})}catch{d=1}`,
    "  await fs.writeFile(path.join(p.workRoot,'base-iso.json'),JSON.stringify([p.basePayloadRoot,w,s,d]));",
    "}",
  ].join("\n");
  await wrTree(trustedRoot, {
    "package.json": '{"private":true}', "probe.mjs": probeCode,
    "node_modules/@kulo/recovery/package.json": '{"name":"@kulo/recovery","type":"module","exports":"./index.js"}',
    "node_modules/@kulo/recovery/index.js": await recoveryBundle,
    "node_modules/@kulo/hub/package.json": '{"name":"@kulo/hub","main":"dist/index.js"}',
    "node_modules/@kulo/hub/dist/index.js": "",
    "node_modules/@kulo/hub/dist/customization-probe.js": probeCode,
    "node_modules/@kulo/hub/dist/customization-payload-impl.js": packCode,
    "node_modules/@kulo/hub/dist/customization-payload.js": payloadStub,
  });
  let bundledPnpmEntry: string | undefined;
  if (opts.bundledPnpm) {
    const pkgDir = j(trustedRoot, "node_modules/@kulo/hub/node_modules/pnpm");
    const pkgJson = JSON.stringify({ name: "pnpm", version: "11.25.0", exports: { ".": "./package.json" }, bin: { pnpm: "bin/pnpm.cjs" } });
    await wrTree(pkgDir, { "package.json": pkgJson, "bin/pnpm.cjs": script });
    bundledPnpmEntry = j(pkgDir, "bin/pnpm.cjs");
  }
  const runner = createLocalCustomizationRunner({
    nodePath: process.execPath, dataDir, trustedRoot, ...(opts.bundledPnpm ? {} : { pnpmPath: pnpm }),
    ...(opts.defaultProbe ? {} : { probePath }), timeoutMs: opts.timeoutMs ?? 10_000,
  });
  return {
    root, dataDir, trustedRoot, workRoot, sourceRoot, outputRoot, basePayloadRoot, baseReleaseId: baseMan.id,
    secret, stable, sentinel, externalControls, daemonFile, runner, bundledPnpmEntry, hostPnpm: pnpm,
  };
}

describe.skipIf(process.platform !== "darwin")("real native customization runner isolation", () => {
  it("uses bundled pnpm, refuses symlinked entries, enforces phases, isolation & base inheritance", async () => {
    const f = await runnerFx({ bundledPnpm: true });
    expect(fs.existsSync(j(f.sourceRoot, "chosen"))).toBe(false);
    vi.stubEnv("PATH", "/usr/bin:/bin");
    expect(await f.runner.build(f)).toEqual({ checks: WEB_CHECKS });
    expect(await rd(j(f.sourceRoot, "chosen"))).toBe(f.bundledPnpmEntry);
    expect(await rd(j(f.outputRoot, "web/dist/app.js"))).toBe("window.new=true;");
    await noExec(f.dataDir);

    const f2 = await runnerFx({ bundledPnpm: true });
    await fsp.unlink(f2.bundledPnpmEntry!);
    await fsp.symlink(f2.hostPnpm, f2.bundledPnpmEntry!);
    await failCode(f2.runner.build(f2), "customization_toolchain_unavailable");
    expect(fs.existsSync(j(f2.sourceRoot, "chosen"))).toBe(false);
    const explicit = createLocalCustomizationRunner({
      nodePath: process.execPath, dataDir: f2.dataDir, trustedRoot: f2.trustedRoot, pnpmPath: f2.hostPnpm,
    });
    expect(await explicit.build(f2)).toEqual({ checks: WEB_CHECKS });
    expect(await rd(j(f2.sourceRoot, "chosen"))).toBe(f2.hostPnpm);

    const fS = await runnerFx({ shim: true });
    vi.stubEnv("KULO_CUSTOMIZATION_FIXTURE_SECRET", "not-inherited");
    expect(await fS.runner.build(fS)).toEqual({ checks: WEB_CHECKS });
    expect(await rd(j(fS.sourceRoot, "phases.log"))).toBe("install\ntypecheck\n--filter\n--filter\ntest\n");
    const lims = (await rd(j(fS.sourceRoot, "lims.jsonl"))).trim().split("\n").map((l) => JSON.parse(l));
    expect(lims.every((p) => p.wc === "2")).toBe(true);
    expect(lims.some((p) => p.c === "build")).toBe(false);
    expect(lims.find((p) => p.c === "test").a).toEqual(WEB_TEST_ARGS);
    expect(lims.find((p) => p.c === "typecheck").a).toEqual([]);
    expect(lims.filter((p) => p.c === "--filter").map((p) => p.a)).toEqual([["@kulo/protocol", "build"], ["@kulo/web", "build"]]);
    expect(await rdJson(j(fS.sourceRoot, "os.json"))).toEqual([true, true, true, true]);
    expect(await rdJson(j(fS.sourceRoot, "iso.json"))).toEqual([1, 1, 1, 1, 0]);
    const prS = await fS.runner.probe({ workRoot: fS.workRoot, payloadRoot: fS.outputRoot, runtimeEntry: "dist/runtime.js", webDir: "web/dist" });
    expect(prS).toMatchObject({ checks: PROBE_CHECKS });
    expect(await rd(fS.secret)).toBe("fixture-private-value");
    expect(await rd(fS.stable)).toBe("unchanged");
    await noExec(fS.dataDir);

    const fDef = await runnerFx({ defaultProbe: true });
    await fDef.runner.build(fDef);
    const managed = j(fDef.dataDir, "versions/managed-custom");
    await fsp.mkdir(path.dirname(managed), { recursive: true });
    await fsp.rename(fDef.outputRoot, managed);
    const prDef = await fDef.runner.probe({ workRoot: fDef.workRoot, payloadRoot: managed, runtimeEntry: "dist/runtime.js", webDir: "web/dist" });
    expect(prDef).toMatchObject({ checks: PROBE_CHECKS });
    await noExec(fDef.dataDir);

    const fB = await runnerFx({ basePayload: true });
    expect(await fB.runner.build(fB)).toEqual({ checks: WEB_CHECKS });
    expect(await rd(j(fB.outputRoot, "broker"))).toBe("fixture-broker");
    expect(await rd(j(fB.basePayloadRoot, "broker"))).toBe("fixture-broker");
    expect(await rdJson(j(fB.workRoot, "base-iso.json"))).toEqual([fB.basePayloadRoot, 1, 1, 1]);
    await noExec(fB.dataDir);
  });

  it.each<ControlTamper>(["npmrc-symlink", "npmrc-hardlink", "home-link", "tmp-link", "wrapper-symlink", "wrapper-hardlink", "toolchain-link"])(
    "refuses control tamper %s without rewriting external targets",
    async (tamper) => {
      const f = await runnerFx({ tamper });
      if (tamper.startsWith("wrapper-") || tamper === "toolchain-link") await failCode(f.runner.build(f), "customization_command_failed");
      const code = tamper.includes("npmrc") || tamper.startsWith("wrapper-") ? "customization_control_invalid" : "customization_directory_invalid";
      await failCode(f.runner.build(f), code);
      expect(await rd(j(f.sourceRoot, "phases.log"))).toBe("install\n");
      expect(await rd(f.sentinel)).toBe("outside-sentinel");
      for (const n of ["gitconfig", "npmrc", "pnpm"]) expect(await rd(j(f.externalControls, n))).toBe("outside-" + n);
      await noExec(f.dataDir);
    },
  );

  it("rejects linked workspace roots, cleans detached daemons, and recovers killed owners", async () => {
    const fL = await runnerFx();
    const moved = j(fL.trustedRoot, "moved-ws");
    await fsp.rename(fL.workRoot, moved);
    await fsp.symlink(moved, fL.workRoot);
    await failCode(fL.runner.build(fL), "customization_directory_invalid");
    expect(fs.existsSync(j(moved, ".toolchain"))).toBe(false);
    expect(fs.existsSync(j(moved, ".home"))).toBe(false);

    const waitPid = async (file: string) => {
      await waitFor(() => fs.existsSync(file), 10_000);
      const pid = Number(await rd(file));
      ownedPids.add(pid);
      return pid;
    };
    const runDaemon = async (opts: RunnerFxOpts, run: (f: Awaited<ReturnType<typeof runnerFx>>) => Promise<void>) => {
      const f = await runnerFx({ daemon: true, ...opts });
      await run(f);
      await noExec(f.dataDir);
    };
    for (const inheritedPipes of [false, true]) {
      await runDaemon({ inheritedPipes }, async (f) => {
        const op = f.runner.build(f);
        const pid = await waitPid(f.daemonFile);
        await op;
        expect(pidAlive(pid)).toBe(false);
      });
    }
    await runDaemon({ inheritedPipes: true, holdParent: true }, async (f) => {
      const ctrl = new AbortController();
      const rej = expect(f.runner.build({ ...f, signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
      const pid = await waitPid(f.daemonFile);
      ctrl.abort();
      await rej;
      expect(pidAlive(pid)).toBe(false);
    });
    await runDaemon({ inheritedPipes: false, holdParent: true, timeoutMs: 600 }, async (f) => {
      const rej = failCode(f.runner.build(f), "customization_timeout");
      const pid = await waitPid(f.daemonFile);
      await rej;
      expect(pidAlive(pid)).toBe(false);
    });

    const fRec = await runnerFx();
    const control = j(fRec.dataDir, "customizations/executions", randomUUID());
    await fsp.mkdir(control, { recursive: true, mode: 0o700 });
    const identity = {
      marker: "kulo.customization." + randomBytes(24).toString("hex"),
      negative: "kulo.unowned." + randomBytes(24).toString("hex"),
    };
    const cleanupCmd = createMacSandboxCleanupCommand(control, identity.marker, identity.negative);
    const profile = buildWorkerSandboxProfile({
      writablePaths: [fRec.workRoot], readOnlyPaths: [path.dirname(process.execPath)],
      protectedPaths: [...defaultProtectedPaths(), fRec.dataDir], executable: process.execPath,
      workspaceRoot: fRec.workRoot, sandboxIdentity: identity,
    });
    const ownerScript = j(fRec.trustedRoot, "owner.cjs");
    const lock = j(fRec.dataDir, "customizations/.mutation-lock");
    const childBody = `require('node:fs').writeFileSync(${JSON.stringify(fRec.daemonFile)},String(process.pid));setInterval(()=>{},1000)`;
    const sbArgs = JSON.stringify(["-p", profile, process.execPath, "-e", childBody]);
    const ownMeta = JSON.stringify({ ownerPid: 0, workRoot: fRec.workRoot, cleanupCommand: cleanupCmd, state: "running" });
    await wr(
      ownerScript,
      [
        "const fs=require('node:fs'),cp=require('node:child_process');",
        `fs.mkdirSync(${JSON.stringify(lock)},{mode:448});`,
        `fs.writeFileSync(${JSON.stringify(lock + "/")}+process.pid+'-${randomUUID()}.owner','');`,
        `fs.writeFileSync(${JSON.stringify(j(control, "owner.json"))},JSON.stringify({...${ownMeta},ownerPid:process.pid}));`,
        `cp.spawn('/usr/bin/sandbox-exec',${sbArgs},{cwd:${JSON.stringify(fRec.workRoot)},detached:true,stdio:'ignore'}).unref();`,
        "setInterval(()=>{},1000);",
      ].join("\n"),
    );
    const owner = spawn(process.execPath, [ownerScript], { stdio: "ignore" });
    ownedPids.add(owner.pid!);
    const desc = await waitPid(fRec.daemonFile);
    const stopped = once(owner, "exit");
    owner.kill("SIGKILL");
    await stopped;
    expect(pidAlive(desc)).toBe(true);
    expect(await cleanupLocalCustomizationExecutions(fRec.dataDir)).toEqual({ recovered: 1, pending: [] });
    expect(pidAlive(desc)).toBe(false);
    expect(fs.existsSync(lock)).toBe(false);
    expect(await fRec.runner.build(fRec)).toEqual({ checks: WEB_CHECKS });
    await noExec(fRec.dataDir);
  });
});

describe("customization env/output, Web payload overlay, and personal appearance", () => {
  const KEY = "kulo:appearance";
  const storage = new Map<string, string>();
  const getS = () => storage.get(KEY);
  const impApp = () => import("../packages/web/src/kulo-appearance");
  const stubStore = (setItem?: (k: string, v: string) => void) =>
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: setItem ?? ((k: string, v: string) => storage.set(k, v)),
    });
  beforeEach(() => {
    vi.resetModules();
    storage.clear();
    stubStore();
  });

  async function chmodWr(dir: string): Promise<void> {
    const st = await fsp.lstat(dir).catch(() => null);
    if (!st || !st.isDirectory() || st.isSymbolicLink()) return;
    await fsp.chmod(dir, 0o700);
    for (const e of await fsp.readdir(dir)) await chmodWr(j(dir, e));
  }

  async function payloadFx() {
    const root = useTempDir("kulo-wp-");
    registerCleanup(() => chmodWr(root));
    const workRoot = j(root, "work");
    const basePayloadRoot = j(root, "base");
    const sourceRoot = j(workRoot, "source");
    const outputRoot = j(workRoot, "payload");
    await wrTree(basePayloadRoot, {
      "package.json": ['{"type":"module"}', 0o600],
      "dist/runtime.js": ["export {value} from '../node_modules/fixture-dep/index.js';", 0o600],
      "node_modules/fixture-dep/package.json": ['{"type":"module"}', 0o600],
      "node_modules/fixture-dep/index.js": ["export const value='preserved-production-dependency';", 0o600],
      "native/helper": ["#!/bin/sh\nprintf 'preserved-native'\n", 0o700],
      "web/dist/index.html": ['<div id="root">old</div><script src="/app.js"></script>', 0o600],
      "web/dist/app.js": ["window.old=true;", 0o600],
      "kulo-source.json": ['{"fixture":"src"}', 0o600],
      "kulo-source.json.gz": ["src-archive", 0o600],
    });
    await fsp.symlink("fixture-dep", j(basePayloadRoot, "node_modules/fixture-dep-alias"));
    await wrTree(sourceRoot, {
      "packages/web/dist/index.html": ['<div id="root">new</div><script src="/app.js"></script>', 0o600],
      "packages/web/dist/app.js": ["window.new=true;", 0o600],
      "packages/hub/dist/runtime.js": ["throw new Error('no backend');", 0o600],
      "packages/desktop/scripts/package.mjs": ["throw new Error('no packager');", 0o600],
      "node_modules/fixture-dep/index.js": ["export const value='candidate';", 0o600],
    });
    await fsp.symlink("app.js", j(sourceRoot, "packages/web/dist/app-alias.js"));
    const manifest = await createReleaseManifest(basePayloadRoot, { kind: "official", version: "0.1.0" });
    writeReleaseManifest(basePayloadRoot, manifest);
    return {
      root, workRoot, sourceRoot, outputRoot, basePayloadRoot, manifest,
      opts: { workRoot, sourceRoot, basePayloadRoot, baseReleaseId: manifest.id },
    };
  }

  it("filters env, bounds output, preserves 0500 payload overlay, rejects tampered/linked inputs", async () => {
    const root = useTempDir("kulo-ce-");
    const env = customizationEnvironment(root, {
      PATH: "/usr/bin", OPENAI_API_KEY: "k", NODE_OPTIONS: "--x",
      KULO_RUNTIME_TOKEN: "t", HTTPS_PROXY: "http://127.0.0.1:7890", LANG: "en_US.UTF-8",
    });
    expect(env.OPENAI_API_KEY ?? env.NODE_OPTIONS ?? env.KULO_RUNTIME_TOKEN).toBeUndefined();
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.HOME).toBe(j(root, ".home"));
    const cmdJs =
      "process.stderr.write('FATAL: uv_os_uname denied; Bearer fixture-private-token\\n'+'日志'.repeat(40000)+'\\nlast-stack-frame\\napi_key=fixture-private-key');process.exitCode=1;";
    const err = await customizationCommand(process.execPath, ["-e", cmdJs], { cwd: root, workRoot: root }).catch((e: Error) => e);
    expect(err).toMatchObject({ code: "customization_command_failed" });
    const msg = (err as Error).message;
    expect(msg).toContain("FATAL: uv_os_uname denied");
    expect(msg).toContain("last-stack-frame");
    expect(msg).not.toMatch(/fixture-private-(?:token|key)/);
    expect(Buffer.byteLength(msg)).toBeLessThanOrEqual(6000);

    const f = await payloadFx();
    for (const rel of ["", "dist", "node_modules", "node_modules/fixture-dep", "native", "web", "web/dist"]) {
      await fsp.chmod(j(f.basePayloadRoot, rel), 0o500);
    }
    await prepPay(f.outputRoot, f.opts);
    expect(await rd(j(f.outputRoot, "web/dist/app.js"))).toBe("window.new=true;");
    expect(await fsp.readlink(j(f.outputRoot, "web/dist/app-alias.js"))).toBe("app.js");
    expect(await fsp.readlink(j(f.outputRoot, "node_modules/fixture-dep-alias"))).toBe("fixture-dep");
    const res = await createReleaseManifest(f.outputRoot, { kind: "custom", version: "0.1.0" });
    await verifyRelease(f.outputRoot, res, { full: true });
    const baseNonWeb = f.manifest.files.filter((e) => !e.path.startsWith("web/dist/") && !e.path.startsWith("kulo-source.json"));
    expect(res.files.filter((e) => !e.path.startsWith("web/dist/"))).toEqual(baseNonWeb);
    expect(execFileSync(j(f.outputRoot, "native/helper"), { encoding: "utf8" })).toBe("preserved-native");
    const modUrl = JSON.stringify(new URL("file://" + j(f.outputRoot, "dist/runtime.js")).href);
    const depVal = execFileSync(process.execPath, ["--input-type=module", "-e", `const m=await import(${modUrl});console.log(m.value);`], { encoding: "utf8" }).trim();
    expect(depVal).toBe("preserved-production-dependency");
    for (const meta of ["kulo-release.json", "kulo-release.identity.json", "kulo-source.json", "kulo-source.json.gz"]) {
      await failCode(fsp.lstat(j(f.outputRoot, meta)), "ENOENT");
    }
    await verifyRelease(f.basePayloadRoot, f.manifest, { full: true });

    const fBad = await payloadFx();
    await failCode(prepPay(fBad.outputRoot, { ...fBad.opts, baseReleaseId: "release_" + "0".repeat(24) }), "customization_payload_invalid");
    await wr(j(fBad.root, "external"), "outside", 0o600);
    await fsp.symlink("../../external", j(fBad.basePayloadRoot, "node_modules/escape"));
    await failCode(prepPay(fBad.outputRoot, fBad.opts), "unsafe_release_link");
    await failCode(fsp.lstat(fBad.outputRoot), "ENOENT");

    for (const target of ["source", "web-parent", "output"] as const) {
      const fd = await payloadFx();
      const ext = j(fd.root, "out-dir");
      await fsp.mkdir(ext);
      const loc = target === "source" ? fd.sourceRoot : target === "web-parent" ? j(fd.sourceRoot, "packages/web") : fd.outputRoot;
      if (target !== "output") await fsp.rename(loc, j(fd.workRoot, "mv-" + target));
      await fsp.symlink(ext, loc);
      await failCode(prepPay(fd.outputRoot, fd.opts), "customization_payload_invalid");
      expect(await fsp.readdir(ext)).toEqual([]);
    }
    for (const kind of ["symlink", "hardlink", "special"] as const) {
      if (kind === "special" && process.platform === "win32") continue;
      const ff = await payloadFx();
      const out = j(ff.root, "out-file");
      const tgt = j(ff.sourceRoot, "packages/web/dist/unsafe");
      await wr(out, "untouched", 0o600);
      if (kind === "symlink") await fsp.symlink(out, tgt);
      else if (kind === "hardlink") await fsp.link(out, tgt);
      else execFileSync("mkfifo", [tgt]);
      await failCode(prepPay(ff.outputRoot, ff.opts), "customization_payload_invalid");
      expect(await rd(out)).toBe("untouched");
      await failCode(fsp.lstat(ff.outputRoot), "ENOENT");
    }
  });

  it("validates appearance fonts/contrast/tokens and persists/previews/applies CSS vars", async () => {
    const first = valApp({ name: "R", fonts: { chat: "Noto Sans CJK SC" } });
    const next = valApp({ fonts: { code: "JetBrains Mono" } }, first);
    expect(next).toMatchObject({
      name: "R", fonts: { ui: "system-ui", chat: "Noto Sans CJK SC", code: "JetBrains Mono" },
      palettes: DEFAULT_APPEARANCE_CUSTOMIZATION.palettes, useDefaultColors: true,
    });
    expect(first.fonts.code).toBe("ui-monospace");
    expect(appearanceContrast("#000000", "#ffffff")).toBe(21);
    expect(appVars(next, "light")).not.toHaveProperty("--background");

    const valid = valApp({});
    const bgs = {
      fieldForeground: "fieldBackground", fieldPlaceholder: "fieldBackground", defaultForeground: "default",
      segmentForeground: "segment", accentForeground: "accent", successForeground: "success",
      warningForeground: "warning", dangerForeground: "danger",
    } as const;
    const fgKeys = [
      "foreground", "muted", "fieldForeground", "fieldPlaceholder", "defaultForeground",
      "segmentForeground", "accentForeground", "successForeground", "warningForeground", "dangerForeground", "focus",
    ] as const;
    for (const mode of ["light", "dark"] as const) {
      for (const c of fgKeys) {
        const bg = c in bgs ? bgs[c as keyof typeof bgs] : "surface";
        expect(() => valApp({ palettes: { [mode]: { [c]: valid.palettes[mode][bg] } } })).toThrow(/对比不足/);
      }
    }
    const badApps = [
      { palettes: { light: { background: "url(https://example.com)" } } }, { palettes: { light: { background: "#fff" } } },
      { palettes: { light: { background: "#ffffff;display:none" } } }, { palettes: { light: { fontSize: "80px" } } },
      { palettes: { custom: {} } }, { fonts: { ui: 'Arial";color:red' } }, { fonts: { ui: "url(https://example.com/font)" } },
      { fonts: { ui: "Arial, sans-serif" } }, { fonts: { ui: "var(--x)" } }, { fonts: { ui: "" } },
      { fonts: { file: "/tmp/font.ttf" } }, { css: "body{display:none}" }, { version: 2 },
    ];
    for (const bad of badApps) expect(() => valApp(bad)).toThrow();

    const custom = valApp({ fonts: { ui: "苹方 SC" }, useDefaultColors: false });
    const vars = appVars(custom, "dark");
    expect(vars["--kulo-ui-font"]).toContain('"苹方 SC", system-ui');
    expect(appearanceFontStack("monospace", "code")).toMatch(/^monospace, ui-monospace/);
    expect(vars["--surface"]).toBe(custom.palettes.dark.surface);
    expect(Object.keys(vars).sort()).toEqual([...Object.values(APPEARANCE_COLOR_TOKENS), "--kulo-ui-font", "--kulo-chat-font", "--kulo-code-font"].sort());

    storage.set(KEY, JSON.stringify({ mode: "system", chatFontSize: 17 }));
    const m1 = await impApp();
    const saved = valApp({ name: "A", fonts: { ui: "Arial" } });
    m1.setAppearanceCustomization(saved);
    expect(JSON.parse(getS()!)).toEqual({ mode: "system", chatFontSize: 17, customization: saved });
    vi.resetModules();
    const m2 = await impApp();
    expect(m2.getAppearanceCustomization()).toEqual(saved);
    m2.resetAppearanceCustomization();
    expect(JSON.parse(getS()!)).toEqual({ mode: "system", chatFontSize: 17 });

    const orig = valApp({ name: "O" });
    const cand = valApp({ name: "C", fonts: { code: "Menlo" } });
    m2.setAppearanceCustomization(orig);
    const before = getS();
    const closePrev = m2.previewAppearanceCustomization(cand, "dark");
    expect(getS()).toBe(before);
    expect(m2.getAppearanceCustomization()).toEqual(orig);
    m2.setAppearanceCustomization(cand);
    closePrev();
    expect(m2.getAppearanceCustomization()).toEqual(cand);

    m2.setAppearanceCustomization(orig);
    stubStore(() => {
      throw new Error("quota");
    });
    expect(() => m2.setAppearanceCustomization(valApp({ name: "X" }))).toThrow("无法保存");
    expect(m2.getAppearanceCustomization()).toEqual(orig);

    stubStore();
    const prop = valApp({ name: "P", fonts: { chat: "Georgia" } });
    m2.saveAppearanceCustomizationProposal(prop, orig);
    vi.resetModules();
    const m3 = await impApp();
    const snapSaved = getS();
    stubStore(() => {
      throw new Error("no repeat");
    });
    expect(() => m3.saveAppearanceCustomizationProposal(prop, orig)).not.toThrow();
    expect(getS()).toBe(snapSaved);

    stubStore();
    const newer = valApp({ name: "N", fonts: { ui: "Arial" } });
    m3.setAppearanceCustomization(newer);
    expect(() => m3.saveAppearanceCustomizationProposal(prop, orig)).toThrow("外观已在其他操作中修改");
    expect(m3.getAppearanceCustomization()).toEqual(newer);

    const props = new Map<string, string>([["--kulo-chat-font-size", "17px"]]);
    const el = {
      dataset: {} as Record<string, string>,
      style: { setProperty: (k: string, v: string) => props.set(k, v), removeProperty: (k: string) => props.delete(k) },
    } as unknown as HTMLElement;
    const themed = valApp({ fonts: { chat: "Georgia" }, useDefaultColors: false });
    m3.applyAppearanceCustomizationToRoot(themed, "dark", el);
    expect(el.dataset.customAppearance).toBe("true");
    expect(props.get("--surface")).toBe(themed.palettes.dark.surface);
    expect(props.get("--font-sans")).toContain("system-ui");
    m3.applyAppearanceCustomizationToRoot(themed, "light", el);
    expect(props.get("--surface")).toBe(themed.palettes.light.surface);
    m3.applyAppearanceCustomizationToRoot(null, "light", el);
    expect(el.dataset.customAppearance).toBeUndefined();
    expect([...props]).toEqual([["--kulo-chat-font-size", "17px"]]);
  });
});
