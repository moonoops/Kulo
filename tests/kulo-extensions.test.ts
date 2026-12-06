import fs from "node:fs";
import path from "node:path";
import { execFileSync, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { CapabilitiesWorkspaceSnapshot, ExtensionOperation, ExtensionOperationRequest, ExtensionWorkspaceSnapshot, SettingsAssistantContext } from "@kulo/protocol";
import { ContextCompactionDoc } from "../packages/hub/src/context-compaction.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { ExtensionsDoc, KuloExtensions, analyzeExtensionSource, createExtensionsExtension } from "../packages/hub/src/extensions.js";
import { BILLION_CONTEXT_KERNEL_VERSION as KV, ExtensionPackageError, discoverExtensionPackages, extensionInstallEnvironment,
  inspectAvailableBillionContextPackage as inspAvail, inspectBillionContextPackage as inspPkg,
  inspectBundledBillionContextPackage as inspBun, installBillionContextPackage as instPkg,
  loadAvailableBillionContextPackage as loadAvail, loadBillionContextPackage as loadPkg,
  loadBundledBillionContextPackage as loadBun, removeBillionContextPackage as rmPkg,
  resolveExtensionNpmCommand, summarizeExtensionInstallFailure, terminateExtensionInstaller, type ExtensionPackageInfo,
} from "../packages/hub/src/extension-packages.js";
import { createExtensionSetupExtension } from "../packages/hub/src/tools-capability-setup.js";
import * as webContent from "../packages/hub/src/web-content.js";
import { createHubFixture, sendAndWait, textTurn, toolTurn, type ScriptedReply } from "./helpers/hub-harness.js";
import { createGate, readJson, registerCleanup, stubEnv, useTempDir, waitFor, writeFile, writeJson } from "./helpers/temp-env.js";

const j = path.join;
const rd = (p: string) => fs.readFileSync(p, "utf8");
const pkDir = (d: string) => j(d, "extensions/packages");
const ID = "billion-context";
const KRN = "acp-kernel";
const API_EXT = "/api/extensions";
const OPS = `${API_EXT}/${ID}/operations`;
const ENV_TOK = "node-ext-tok";
const SYS_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const STOP = { enabled: false, status: "stopped", installedVersion: KV };
const RUN = { enabled: true, status: "running" };
const NONE = { enabled: false, status: "not_installed" };
const EXT_RUN = "extension_running";
const UNMANAGED = "extension_directory_unmanaged";
const INST_FAIL = "extension_install_failed";
const A_CTX: SettingsAssistantContext = { module: "capabilities", appearance: "light", hasUnsavedChanges: false, clientId: "ext-c" };
const PKG: ExtensionPackageInfo = { id: ID, packageName: KRN, version: KV, adapterVersion: "0.1.0",
  sourceUrl: "https://github.com/ranxianglei/acp-kernel", directory: `/syn/ext/${ID}`,
  digest: "d".repeat(64), kernelDigest: "e".repeat(64), installedAt: 1,
};
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const called = (fn: unknown, n = 1) => expect(fn).toHaveBeenCalledTimes(n);
const failCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const runSeq = async <T>(xs: readonly T[], fn: (x: T) => Promise<unknown>) => {
  for (const x of xs) {
    await fn(x);
  }
};
const fail = (m: string | Error): never => {
  throw typeof m === "string" ? new Error(m) : m;
};
const throwErr = () => fail(new DOMException("cancelled", "AbortError"));
const assess = (src: string, opts: Omit<Parameters<typeof analyzeExtensionSource>[1], "builtinVersion"> = {}) =>
  analyzeExtensionSource(src, { builtinVersion: "0.0.101", ...opts });
const withLoad = async <T extends { close(): Promise<void> }>(p: Promise<T>, fn?: (x: T) => void) => {
  const x = await p;
  try {
    fn?.(x);
  } finally {
    await x.close();
  }
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function svcFx(opts: { installed?: boolean; bundled?: boolean; holdInstall?: Promise<void>; holdEnable?: Promise<void>;
  failInstall?: boolean; failEnable?: boolean; failRemove?: boolean;
  sqliteFile?: string; customPackages?: ConstructorParameters<typeof KuloExtensions>[0]["packages"];
} = {}) {
  let installed = Boolean(opts.installed);
  let enabled = false;
  let svc!: KuloExtensions;
  const reg = createRegistry();
  const ext = createExtensionsExtension(() => svc);
  reg.install(ext);
  const storage = opts.sqliteFile ? await openNodeSqliteStorage(opts.sqliteFile) : new MemoryStorage();
  const harness = await Harness.open(storage, { models: createModels(), registry: reg }, ctx);
  await harness.root(ctx);
  registerCleanup(() => harness.close(ctx));
  const packages = opts.customPackages ?? {
    inspect: vi.fn(async (o?: { includeBundled?: boolean }) =>
      installed ? { ...PKG } : opts.bundled && o?.includeBundled !== false ? { ...PKG, bundled: true } : null),
    install: vi.fn(async () => {
      await opts.holdInstall;
      opts.failInstall && fail("npm raw token=syn-priv");
      installed = true;
      return { ...PKG };
    }), remove: vi.fn(async () => {
      enabled && fail("removed before stop");
      opts.failRemove && fail("disk failure");
      installed = false;
    }),
  };
  const compaction = { enable: vi.fn(async () => {
      await opts.holdEnable;
      opts.failEnable && fail("model key=syn-priv");
      enabled = true;
    }), stop: vi.fn(async () => void (enabled = false)),
  };
  const onChange = vi.fn();
  svc = new KuloExtensions({ harness, operationTask: ext.operationTask, stateDir: "/syn", packages, compaction, onChange });
  await svc.initialize();
  let seq = 0;
  const item = async () => (await svc.snapshot()).items[0]!;
    const req = async (op: ExtensionOperation, extra: Partial<ExtensionOperationRequest> = {}) =>
      svc.request({ id: (await item()).id, operation: op, expectedRevision: (await item()).revision, commandId: `op-${++seq}`, clientId: "b-a", ...extra });
    const settle = async () => (
      await Promise.all((await svc.snapshot()).jobs.flatMap((job) => (job.taskId === undefined ? [] : [harness.waitForTask(job.taskId as TaskId, ctx)]))),
      svc.snapshot()
    );
  const run = async (op: ExtensionOperation, exp?: object) => {
    await req(op);
    const st = await settle();
    exp && mo(st.items[0], exp);
    return st;
  };
  const editDoc = (fn: (st: any) => void) => harness.commit(async (tx) => fn(await tx.doc(ExtensionsDoc)), ctx);
  const seedJob = (id: string, operation: ExtensionOperation, patch: Record<string, unknown>) => editDoc((st) => {
    const itm = st.items[ID]!;
    Object.assign(itm, { revision: itm.revision + 1, ...patch });
    st.jobs[id] = {
      fingerprint: "s", expectedRevision: itm.revision,
      view: { id, extensionId: ID, clientId: "b-a", operation, status: "running", stage: "s", createdAt: 1, updatedAt: 1 },
    };
  });
  const reinit = async (exp?: object) => {
    await svc.initialize();
    const cur = await item();
    exp && mo(cur, exp);
    return cur;
  };
  return { svc, harness, packages, compaction, onChange, req, settle, run, item, editDoc, seedJob, reinit, installed: () => installed, enabled: () => enabled };
}

function npmStub(opts: { version?: string; fail?: boolean; failStderr?: string; hang?: boolean; realKernel?: boolean } = {}) {
  const stateDir = useTempDir("kulo-ep-");
  const log = j(stateDir, "install.json");
  const npm = j(stateDir, "npm.cjs");
  const kSrc = JSON.stringify(fs.realpathSync(path.resolve("node_modules/acp-kernel")));
  const fake = "export const createCore=()=>({fixture:true}),createInitialState=()=>({}),defaultConfig=()=>({}),collectBlockContent=()=>[];";
  const body = ["const fs=require('node:fs'),p=require('node:path'),args=process.argv.slice(2);",
    "if(!args.includes('--ignore-scripts'))process.exit(17);",
    `fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({args,secret:process.env.KULO_EXT_SEC,home:process.env.HOME,userconfig:process.env.NPM_CONFIG_USERCONFIG,globalconfig:process.env.NPM_CONFIG_GLOBALCONFIG}));`,
    opts.failStderr ? `process.stderr.write(${JSON.stringify(opts.failStderr)});` : "", opts.fail ? "process.exit(19);" : "",
    opts.hang ? "setInterval(()=>{},1000);return;" : "",
    "const dir=p.join(process.cwd(),'node_modules/acp-kernel');fs.mkdirSync(p.join(dir,'dist'),{recursive:true});",
    opts.realKernel ? `fs.cpSync(${kSrc},dir,{recursive:true});`
      : `fs.writeFileSync(p.join(dir,'package.json'),JSON.stringify({name:'acp-kernel',version:${JSON.stringify(opts.version ?? KV)},type:'module'}));fs.writeFileSync(p.join(dir,'LICENSE'),'F');fs.writeFileSync(p.join(dir,'dist/index.js'),${JSON.stringify(fake)});`,
    `fs.writeFileSync('package-lock.json',JSON.stringify({packages:{'node_modules/acp-kernel':{integrity:'sha512-zKqi1mW+oTcpSY79lKkQXdz9AXFrmRj7JL6Mfpuo6JXM0WqRebXHBkQUZz9VGGi1SsOOjK0D9NghZ1/mIakdAA=='}}}));`,
  ].filter(Boolean).join("\n");
  fs.writeFileSync(npm, body);
  return { stateDir, log, npmCommand: [process.execPath, npm] };
}

function assertFold(raw: unknown, code: string) {
  const k = raw as typeof import("acp-kernel");
  const core = k.createCore();
  const cfg = k.defaultConfig(32_000, { preserveRecentMessages: 0, preserveRecentTokens: 0 });
  const msgs: import("acp-kernel").CoreMessage[] = [
    { id: "m1", role: "user", contentType: "text", text: `Code is ${code}.` },
    { id: "m2", role: "assistant", contentType: "text", text: "Prior work. ".repeat(440) },
    { id: "m3", role: "user", contentType: "text", text: "Continue." },];
  const turn = core.processTurn({ state: k.createInitialState(), messages: msgs, config: cfg, tokenCount: 2000, renderTags: "none" });
  const [sRef, eRef] = [turn.state.messageRefs.byRaw.m1, turn.state.messageRefs.byRaw.m2];
  expect(sRef && eRef).toBeTruthy();
  const res = core.applyCompression({
    state: turn.state, messages: msgs, config: cfg,
    ranges: [{ startRef: sRef!, endRef: eRef!, summary: `Verification code ${code} preserved across prior compressed turns.` }],
  });
  mo(res.result, { errors: [], blocksCreated: 1 });
}

describe("extensions state machine, sources & tools", () => {
  it("handles lifecycle, dedup/conflict, redacted failures, stale overwrites & cancel", async () => {
    const f = await svcFx();
    mo(await f.item(), { ...NONE, name: "Billion Context 上下文压缩", availableVersion: KV });
    await failCode(f.req("enable"), "extension_not_installed");
    eq((await f.svc.snapshot()).jobs, []);
    const inst = await f.run("install", { ...STOP, adapterVersion: "0.1.0" });
    mo(inst.jobs[0], { operation: "install", status: "completed", clientId: "b-a" });
    called(f.packages.install);
    called(f.compaction.enable, 0);
    expect(f.onChange).toHaveBeenCalled();
    await f.run("enable", RUN);
    eq(f.enabled(), true);
    await failCode(f.req("install"), EXT_RUN);
    await f.run("stop", STOP);
    const conv = await f.harness.root(ctx);
    await conv.submit({ type: "write", entry: { kind: "test.hist", data: { text: "keep" } } }, ctx);
    const beforeH = await conv.entries({}, 100, undefined, ctx);
    await f.run("enable");
    const rem = await f.run("remove", NONE);
    eq([rem.items[0]?.installedVersion, f.installed(), f.enabled()], [undefined, false, false]);
    called(f.packages.remove);
    eq((await conv.entries({}, 100, undefined, ctx)).items, beforeH.items);
    await failCode(f.req("install", { id: "unknown" }), "extension_not_supported");
    await failCode(f.svc.request({ id: ID, operation: "install", expectedRevision: 1, commandId: "bad", secret: "syn-priv" } as never), "invalid_extension_request");

    const gLock = createGate();
    const fL = await svcFx({ holdInstall: gLock.promise });
    const r0: ExtensionOperationRequest = { id: ID, operation: "install", expectedRevision: (await fL.item()).revision, commandId: "same", clientId: "b-a" };
    const reqL = (over: Partial<ExtensionOperationRequest> = {}) => fL.svc.request({ ...r0, ...over });
    const t1 = await reqL();
    const t2 = await reqL();
    eq([t1, t2, (await fL.svc.snapshot()).jobs.length], [t1, t1, 1]);
    await runSeq([[reqL({ clientId: "b-b" }), "extension_command_conflict"],
      [reqL({ commandId: "stale" }), "extension_revision_conflict"], [fL.req("stop"), "extension_busy"],
    ] as const, ([p, code]) => failCode(p, code));
    gLock.resolve();
    await fL.settle();
    called(fL.packages.install);

    await runSeq([[{ failInstall: true }, "install", undefined, /syn-priv|npm raw/, false],
      [{ installed: true, failEnable: true }, "enable", KV, /syn-priv/, false],
      [{ installed: true, failRemove: true }, "remove", KV, null, true],
    ] as const, async ([cfg, op, ver, re, preEn]) => {
      const fx = await svcFx(cfg);
      preEn && await fx.run("enable");
      const st = await fx.run(op, { enabled: false, status: "error" });
      eq([st.jobs.at(-1)?.status, st.items[0]?.installedVersion, fx.enabled(), fx.installed()], ["failed", ver, false, ver !== undefined]);
      re && expect(JSON.stringify(st)).not.toMatch(re);
      op === "enable" && eq((await fx.harness.waitForTask(st.jobs[0]!.taskId as TaskId, ctx)).state.outcome.status, "failed");
    });

    const rGate = createGate();
    const fRace = await svcFx({ holdInstall: rGate.promise });
    await fRace.req("install");
    await vi.waitFor(() => called(fRace.packages.install));
    await fRace.editDoc((st) => Object.assign(st.items[ID]!, { revision: st.items[ID]!.revision + 1, status: "stopped", error: "newer" }));
    rGate.resolve();
    await fRace.settle();
    mo(await fRace.item(), { status: "stopped", error: "newer" });

    const cGate = createGate();
    const fC = await svcFx({ installed: true, holdEnable: cGate.promise });
    await fC.req("enable");
    await vi.waitFor(() => called(fC.compaction.enable));
    const tid = (await fC.svc.snapshot()).jobs[0]!.taskId as TaskId;
    const ab = fC.harness.abortTask(tid, ctx);
    await vi.waitFor(async () => eq((await fC.harness.getTask(tid, ctx))?.abortRequested, true));
    cGate.resolve();
    await ab;
    await fC.harness.waitForTask(tid, ctx);
    eq([fC.enabled(), (await fC.svc.snapshot()).jobs[0]?.status, (await fC.item()).enabled], [false, "cancelled", false]);
  });

  it("reconciles interrupted installs, fences removals, heals states & resumes SQLite jobs", async () => {
    const fInt = await svcFx({ installed: true });
    await fInt.seedJob("int", "install", { status: "installing" });
    await fInt.reinit();
    await fInt.svc.execute("int");
    eq((await fInt.svc.snapshot()).jobs[0]?.status, "completed");
    called(fInt.packages.install, 0);
    mo(await fInt.item(), STOP);

    const fFence = await svcFx({ installed: true });
    await fFence.seedJob("pend", "remove", { enabled: true, status: "removing" });
    const rev = (await fFence.item()).revision;
    eq((await fFence.reinit()).revision, rev);
    called(fFence.compaction.stop);
    called(fFence.compaction.enable, 0);
    await fFence.svc.execute("pend");
    eq((await fFence.item()).status, "not_installed");

    const fInit = await svcFx({ installed: true });
    await fInit.editDoc((st) => Object.assign(st.items[ID]!, RUN));
    called(fInit.compaction.enable, 0);
    await fInit.reinit();
    called(fInit.compaction.enable);
    vi.mocked(fInit.packages.inspect).mockRejectedValueOnce(new ExtensionPackageError("extension_integrity_mismatch", "扩展内容改变"));
    await fInit.reinit({ enabled: false, status: "error", error: "扩展内容改变" });
    vi.mocked(fInit.packages.inspect).mockResolvedValueOnce(null);
    eq((await fInit.reinit(NONE)).installedVersion, undefined);

    const fBun = await svcFx({ bundled: true });
    await fBun.editDoc((st) => Object.assign(st.items[ID]!, { status: "error", error: "安装失败" }));
    eq((await fBun.reinit(STOP)).error, undefined);
    await fBun.run("remove", NONE);
    await fBun.reinit(NONE);
    await fBun.run("install", STOP);
    called(fBun.packages.install);

    const sqliteFile = j(useTempDir("kulo-er-"), "s.sqlite");
    let onDisk = false;
    const install = vi.fn((sig: AbortSignal) => {
      onDisk = true;
      return new Promise<ExtensionPackageInfo>((_r, rej) =>
        sig.aborted ? rej(sig.reason) : sig.addEventListener("abort", () => rej(sig.reason), { once: true }));
    });
    const openSql = () => svcFx({
      sqliteFile, customPackages: { inspect: async () => (onDisk ? { ...PKG } : null), install, remove: async () => {} }, });
    const first = await openSql();
    await first.svc.request({ id: ID, operation: "install", expectedRevision: 1, commandId: "res-i" });
    await vi.waitFor(() => called(install));
    first.svc.close();
    await first.harness.close(ctx);
    const next = await openSql();
    const before = await next.svc.snapshot();
    eq(before.jobs[0]?.status, "running");
    await next.harness.waitForTask(before.jobs[0]!.taskId as TaskId, ctx);
    eq((await next.svc.snapshot()).jobs[0]?.status, "completed");
    mo(await next.item(), STOP);
    called(install);
  });

  it("assesses sources safely and gates settings tools on capabilities context", async () => {
    const unused = vi.fn();
    mo(await assess("https://github.com/ranxianglei/billion-context", { fetch: unused }), {
      installable: true, compatibility: "ready", extensionId: ID, version: "0.0.101",
    });
    called(unused, 0);
    await runSeq([
      [{ name: "@d/p", version: "1.0.0", chord: { plugins: ["."] } }, "chord"],
      [{ name: "d-pi", pi: { extensions: ["index.ts"] } }, "coding-agent"],
      [{ name: "d-mcp", dependencies: { "@modelcontextprotocol/sdk": "1.0.0" } }, "mcp"],
      [{ name: "d-lib", version: "2.0.0" }, "library"],
    ] as const, async ([man, route]) => {
      const ft = vi.fn(async (inp: string | URL | Request) => String(inp).endsWith("/contents/package.json")
        ? new Response(JSON.stringify({ encoding: "base64", content: Buffer.from(JSON.stringify(man)).toString("base64") }))
        : new Response(JSON.stringify({ name: "d", description: "d", license: { spdx_id: "MIT" } })));
      mo(await assess("https://github.com/example/demo", { fetch: ft }), { route, compatibility: "needs_adapter", installable: false, license: "MIT" });
      called(ft, 2);
    });
    await runSeq(["https://u:p@github.com/e/d", "https://github.com/e/d?token=priv", "file:///tmp/p", "http://127.0.0.1/p",
      "npm:--pkg", "https://registry.npmjs.org/d", "https://api.github.com/repos/e/d",
      "https://github.com.evil.example/e/d", "https://github.com:8443/e/d"], (src) => failCode(assess(src, { fetch: unused }), "invalid_extension_source"));
    called(unused, 0);
    await runSeq([[() => new Response("no", { status: 503 }), "extension_source_unavailable"],
      [() => new Response("[]"), "extension_source_invalid"], [() => new Response(" ".repeat(256_001)), "extension_source_unavailable"],
    ] as const, ([resp, code]) => failCode(assess("npm:demo", { fetch: vi.fn(async () => resp()) }), code));

    const redir = vi.fn(async () => new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/int" } }));
    await failCode(assess("https://github.com/example/demo/tree/main", { fetch: redir }), "extension_source_unavailable");
    eq(String(redir.mock.calls[0]![0]), "https://api.github.com/repos/example/demo");
    mo(redir.mock.calls[0]![1], { redirect: "error", credentials: "omit" });

    const pinned = vi.spyOn(webContent, "safeWebRequest").mockRejectedValue(new Error("Fake-IP"));
    const svcF = vi.spyOn(webContent, "serviceApiFetch").mockResolvedValue(new Response(JSON.stringify({ name: "@earendil-works/chord", version: "1.5.2" })));
    mo(await assess("npm:@earendil-works/chord"), { name: "@earendil-works/chord", version: "1.5.2", compatibility: "needs_adapter", installable: false });
    called(pinned, 0);
    const [u, init, lim] = svcF.mock.calls[0]!;
    eq([String(u), new Headers(init.headers).has("authorization"), lim], ["https://registry.npmjs.org/%40earendil-works%2Fchord/latest", false, { timeoutMs: 20_000, maxResponseBytes: 256_000 }]);
    mo(init, { method: "GET", redirect: "error", credentials: "omit", signal: expect.any(AbortSignal) });

    const ctrl = new AbortController();
    ctrl.abort();
    const abF: typeof fetch = vi.fn(async (_u, i) => {
      i?.signal?.throwIfAborted();
      return new Response("{}");
    });
    await expect(assess("npm:demo", { fetch: abF, signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });

    const fT = await svcFx({ installed: true });
    const wsAct = vi.fn(async () => ({ action: { id: "remove" } }));
    const mkSetup = (capabilityContext: () => Promise<any>) =>
      createExtensionSetupExtension(() => ({ extensions: fT.svc, settingsAssistant: { capabilityContext, workspaceAction: wsAct as never } }));
    const blk = mkSetup(() => Promise.reject(new Error("wrong module")));
    await runSeq(blk.tools ?? [], (tool) =>
      expect(tool.execute({ source: `npm:${KRN}`, id: ID, action: "install", expected_revision: 1 } as never, { callId: "t" } as never, ctx)).rejects.toThrow("wrong module"));
    called(wsAct, 0);
    const ok = mkSetup(async () => ({ clientId: "b-a" }));
    await ok.tools!.find((t) => t.name === "kulo_extension_manage")!.execute({ id: ID, action: "remove", expected_revision: 1 } as never, { callId: "rm" } as never, ctx);
    called(wsAct);
    mo(wsAct.mock.calls[0]?.[4], { kind: "extension-remove", id: ID });
    called(fT.packages.remove, 0);
    eq((await fT.svc.snapshot()).jobs, []);
  });
});

describe("extension package foundation", () => {
  it("installs, loads, folds, cancels, cleans staging, handles aliases/bundled & security guards", async () => {
    const f = npmStub();
    vi.stubEnv("KULO_EXT_SEC", "priv-val");
    eq(await inspPkg(f.stateDir), null);
    const info = await instPkg(f);
    mo(info, { id: ID, packageName: KRN, version: KV, adapterVersion: "0.1.0" });
    eq([/^[a-f0-9]{64}$/.test(info.digest), /^[a-f0-9]{64}$/.test(info.kernelDigest), await inspPkg(f.stateDir), await instPkg(f)], [true, true, info, info]);
    const cmd = readJson<any>(f.log);
    eq([cmd.secret, cmd.home !== process.env.HOME, cmd.userconfig !== cmd.globalconfig], [undefined, true, true]);
    expect(cmd.args).toEqual(expect.arrayContaining(["install", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"]));
    const disc = await discoverExtensionPackages(path.dirname(info.directory));
    eq([disc.problems, disc.plugins.map((p) => p.name)], [[], ["@kulo/billion-context-adapter"]]);
    const loaded = await loadPkg(f.stateDir);
    eq((loaded.kernel.createCore as () => unknown)(), { fixture: true });
    await failCode(rmPkg(f.stateDir), EXT_RUN);
  await Promise.all([loaded.close(), loaded.close()]);
  writeFile(j(f.stateDir, "conv.sqlite"), "keep");
  await Promise.all([rmPkg(f.stateDir), rmPkg(f.stateDir)]);
    eq([await inspPkg(f.stateDir), rd(j(f.stateDir, "conv.sqlite"))], [null, "keep"]);

    const fR = npmStub({ realKernel: true });
    eq((await instPkg(fR)).version, KV);
    await withLoad(loadPkg(fR.stateDir), (x) => assertFold(x.kernel, "cobalt-47"));

    const fH = npmStub({ hang: true });
    const ctrl = new AbortController();
    const ab = expect(instPkg({ ...fH, signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
    await waitFor(() => fs.existsSync(fH.log), 4000);
    ctrl.abort();
    await ab;
    eq([await inspPkg(fH.stateDir), fs.readdirSync(pkDir(fH.stateDir))], [null, []]);

    const fS = npmStub();
    const [dead, unown, act] = ["dead", "user", "act"].map((n) => j(pkDir(fS.stateDir), `.billion-context-${n}`)) as [string, string, string];
    const mk = { kind: "kulo-extension-install", version: KV, ownerPid: 2147483647, installerPid: null };
    fs.mkdirSync(unown, { recursive: true });
    writeJson(j(dead, ".kulo-extension-staging.json"), mk);
    writeJson(j(act, ".kulo-extension-staging.json"), { ...mk, ownerPid: process.pid });
    await instPkg(fS);
    eq([fs.existsSync(dead), fs.existsSync(unown), fs.existsSync(act)], [false, true, true]);

    const fAl = npmStub();
    const alias = j(fAl.stateDir, "alias");
    fs.symlinkSync(fAl.stateDir, alias, "dir");
    eq((await instPkg({ ...fAl, stateDir: alias })).directory, j(pkDir(fAl.stateDir), ID));
    const alLoad = await loadPkg(alias);
    await failCode(rmPkg(fAl.stateDir), EXT_RUN);
    await alLoad.close();
    await rmPkg(fAl.stateDir);

    const bunD = useTempDir("kulo-eb-");
    const bundled = await inspBun();
    mo(bundled, { id: ID, packageName: KRN, version: KV, bundled: true });
    eq([await inspAvail(bunD), await inspAvail(bunD, { includeBundled: false })], [bundled, null]);
    await withLoad(loadBun(), (x) => eq(x.info.bundled, true));
    await withLoad(loadAvail(bunD), (x) => assertFold(x.kernel, "alpha-19"));
    vi.stubEnv("PATH", SYS_PATH);
    const offI = await instPkg({ stateDir: bunD });
    mo(offI, { id: ID, version: KV, adapterVersion: "0.1.0" });
    eq(await inspPkg(bunD), offI);
    await withLoad(loadPkg(bunD));
    const badD = useTempDir("kulo-eu-");
    fs.mkdirSync(j(pkDir(badD), ID), { recursive: true });
    await failCode(inspAvail(badD), UNMANAGED);

    await runSeq([[{ fail: true }, INST_FAIL], [{ version: "9.9.9" }, "extension_version_mismatch"]] as const, async ([opts, code]) => {
      const fx = npmStub(opts);
      await failCode(instPkg(fx), code);
      eq(await inspPkg(fx.stateDir), null);
      opts.fail && eq(fs.readdirSync(pkDir(fx.stateDir)), []);
    });

    const modUrl = pathToFileURL(path.resolve("packages/hub/src/extension-packages.ts")).href;
    await runSeq(["worker.ts", `node_modules/${KRN}/dist/index.js`] as const, async (rel) => {
      const ft = npmStub();
      const ti = await instPkg(ft);
      const side = j(ft.stateDir, "exec");
      fs.appendFileSync(j(ti.directory, rel), `\nimport fs from 'node:fs';fs.writeFileSync(${JSON.stringify(side)},'no');\n`);
      const code = `import {loadBillionContextPackage} from ${JSON.stringify(modUrl)};try{await loadBillionContextPackage(${JSON.stringify(ft.stateDir)});process.exitCode=8}catch(e){if(e.code!=='extension_integrity_mismatch')throw e}`;
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
        cwd: path.resolve("."), env: extensionInstallEnvironment(process.env, ft.stateDir), stdio: ["ignore", "pipe", "pipe"],
      });
      eq(fs.existsSync(side), false);
    });

    await runSeq(["extensions", "packages", ID, "node_modules", "engine"] as const, async (lvl) => {
      const fsym = npmStub();
      const out = j(fsym.stateDir, "ret");
      writeFile(j(out, "k"), "own");
      lvl === "packages" && fs.mkdirSync(j(fsym.stateDir, "extensions"));
      const si = lvl !== "extensions" && lvl !== "packages" ? await instPkg(fsym) : undefined;
      const tgt = lvl === "extensions" ? j(fsym.stateDir, "extensions") : lvl === "packages" ? pkDir(fsym.stateDir)
        : lvl === ID ? si!.directory : lvl === "node_modules" ? j(si!.directory, "node_modules") : j(si!.directory, `node_modules/${KRN}`);
      si && fs.rmSync(tgt, { recursive: true });
      fs.symlinkSync(out, tgt, "dir");
      await failCode(rmPkg(fsym.stateDir), UNMANAGED);
      eq(rd(j(out, "k")), "own");
    });

    const fUn = npmStub();
    const unF = j(pkDir(fUn.stateDir), ID, "u");
    writeFile(unF, "keep");
    await Promise.all([failCode(instPkg(fUn), UNMANAGED), failCode(rmPkg(fUn.stateDir), UNMANAGED)]);
    eq(rd(unF), "keep");

    const env = extensionInstallEnvironment({ PATH: "/f/bin", HTTPS_PROXY: "http://127.0.0.1:1080", SECRET_TEST: "x", NODE_OPTIONS: "--x", NPM_TOKEN: "x" }, "/f/home");
    mo(env, { PATH: "/f/bin", HTTPS_PROXY: "http://127.0.0.1:1080", HOME: "/f/home", NPM_CONFIG_IGNORE_SCRIPTS: "true" });
    eq([env.SECRET_TEST, env.NODE_OPTIONS, env.NPM_TOKEN], [undefined, undefined, undefined]);

    const killer = new EventEmitter();
    const launch = vi.fn(() => killer as ChildProcess) as unknown as typeof spawn;
    let done = false;
    const stopWin = terminateExtensionInstaller(4321, { platform: "win32", systemRoot: "C:\\Windows", launch }).then(() => void (done = true));
    expect(launch).toHaveBeenCalledWith("C:\\Windows\\System32\\taskkill.exe", ["/PID", "4321", "/T", "/F"], expect.objectContaining({ shell: false, windowsHide: true }));
    await Promise.resolve();
    eq(done, false);
    killer.emit("close", 0);
    await stopWin;
    eq(done, true);

    const execPath = "/Applications/Kulo Dev.app/Contents/Resources/runtime/node";
    const resolved = await resolveExtensionNpmCommand({ PATH: SYS_PATH, HOME: "/Users/e" }, undefined,
      { platform: "darwin", execPath, checkExecutable: async (p) => p === "/opt/homebrew/bin/npm" },);
    eq([resolved.command, resolved.extraPathDirs], [["/opt/homebrew/bin/npm"], ["/Applications/Kulo Dev.app/Contents/Resources/runtime", "/opt/homebrew/bin"]]);
    await expect(resolveExtensionNpmCommand({ PATH: SYS_PATH }, undefined, { platform: "darwin", execPath, checkExecutable: async () => false }))
      .rejects.toMatchObject({ code: INST_FAIL, message: expect.stringContaining("未找到 npm 命令") });
    ([
      ["Error: spawn npm ENOENT", "未找到 npm 命令"], ["npm error code ENOTFOUND\ngetaddrinfo ENOTFOUND registry.npmjs.org", "无法连接 npm 源"],
      ["npm error code SELF_SIGNED_CERT_IN_CHAIN", "TLS 证书校验失败"], ["npm error code EACCES", "安装目录权限不足"], ["npm error code E404", "E404"],
    ] as const).forEach(([stderr, exp]) => expect(summarizeExtensionInstallFailure(1, stderr)).toContain(exp));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fRed = npmStub({ fail: true, failStderr: "npm error code ENOTFOUND http://user:proxy-sec@127.0.0.1:7890 token=npm-sec\n" });
    await expect(instPkg(fRed)).rejects.toMatchObject({ code: INST_FAIL, message: expect.stringContaining("无法连接 npm 源") });
    expect(errSpy).toHaveBeenCalled();
    expect(errSpy.mock.calls.flat().join("\n")).not.toMatch(/npm-sec|proxy-sec/);
  });
});

describe("extensions via real Hub and HTTP", () => {
  beforeEach(() => {
    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
  });

  async function httpFx(useBundled = false) {
    let respond: () => ScriptedReply = () => textTurn("已记录");
    const stub = useBundled ? undefined : npmStub({ realKernel: true });
    const stateDir = stub ? stub.stateDir : useTempDir("kulo-eh-");
    const install = stub ? vi.fn((signal: AbortSignal) => instPkg({ stateDir, signal, npmCommand: stub.npmCommand })) : undefined;
    const fx = await createHubFixture({
      modelId: "ext-http", withTitleRouter: true, respond: () => respond(), enableLocalEnv: false, http: true,
      hubInit: stub ? { extensionPackages: { inspect: () => inspPkg(stateDir), install: install!, remove: () => rmPkg(stateDir) } } : undefined,
      config: { stateDir, envTokens: { node: ENV_TOK }, workerEnvIds: ["node"], model: { defaultProvider: "openai", defaultModel: "ext-http", thinkingLevel: "off", apiKey: "" } },
    });
    const snap = () => fx.hub.extensions.snapshot();
    const settle = (cmdId: string) => waitFor(async () => {
        const st = await snap();
        return st.jobs.find((job) => job.id === cmdId)?.status === "completed" ? st : false;
      }, { timeoutMs: 10_000, intervalMs: 20 });
    const comp = (t?: { conversationId: number }) =>
      fx.hub.harness.snapshot(ContextCompactionDoc, (t?.conversationId ?? fx.hub.rootConversation.id) as ConversationId, ctx);
    const postOp = (body: Record<string, unknown>, token?: string | null) =>
      fx.api!.post(OPS, body, token === undefined ? undefined : { token });
    const op = async (operation: ExtensionOperation, commandId: string, itemExp?: object, compExp?: object) => {
      eq((await postOp({ operation, commandId, expectedRevision: (await snap()).items[0]!.revision })).status, 200);
      const st = await settle(commandId);
      itemExp && mo(st.items[0], itemExp);
      compExp && mo(await comp(), compExp);
      return st;
    };
    const setDel = (ids: string[], deleted: boolean) => fx.hub.harness.commit(async (tx) => {
      const topics = (await tx.doc(KuloStateDoc)).topics!;
      ids.forEach((id) => deleted
        ? (topics[id]!.deletedAt = Date.now())
        : (delete topics[id]!.deletedAt, delete topics[id]!.deletionId));
    }, ctx);
    return { hub: fx.hub, api: fx.api!, stateDir, install, snap, settle, postOp, op, comp, setDel, respond: (fn: () => ScriptedReply) => void (respond = fn) };
  }

  it("enforces auth, assistant install, toggles, history, restored alignment & bundled default", async () => {
    const f = await httpFx();
    await runSeq([null, ENV_TOK], async (token) =>
      eq([(await f.api.get(API_EXT, { token })).status, (await f.postOp({ operation: "install", expectedRevision: 1, commandId: "u" }, token)).status], [401, 401]));
    const cat = await f.api.get<ExtensionWorkspaceSnapshot>(API_EXT);
    eq([cat.status, cat.data.jobs], [200, []]);
    mo(cat.data.items[0], { ...NONE, id: ID, name: "Billion Context 上下文压缩", availableVersion: KV });
    const cap = await f.api.get<CapabilitiesWorkspaceSnapshot>("/api/capabilities?clientId=b-a");
    eq([cap.status, cap.data.extensions, (await f.comp())?.enabled ?? false], [200, cat.data, false]);
    const rev = cat.data.items[0]!.revision;
    eq([(await f.postOp({ operation: "enable", expectedRevision: rev, commandId: "ni" })).status, (await f.postOp({ operation: "install", expectedRevision: rev, commandId: "ex", shell: "u" })).status], [409, 400]);
    called(f.install, 0);

    await sendAndWait(f.hub, "代号 cobalt-47", { requestId: "hist" });
    const rootId = Number(f.hub.rootConversation.id);
    const orig = await f.hub.history.search(rootId, { query: "cobalt-47" });
    eq(orig.matches.length, 1);
    const entryId = orig.matches[0]!.entryId;
    const origText = await f.hub.history.read(rootId, { entryId });

    let ph = 0;
    f.respond(() => (++ph === 1 ? toolTurn("kulo_settings_read", { section: "extensions" }) : ph === 2 ? toolTurn("kulo_extension_manage", { id: ID, action: "install", expected_revision: 1 }) : textTurn("已提交安装")));
    await f.hub.settingsAssistant.send("安装 Billion Context", A_CTX, "a-inst");
    await waitFor(async () => !(await f.hub.settingsAssistant.getSnapshot()).live.busy && (await f.snap()).jobs.length === 1, 10_000);
    const job = (await f.snap()).jobs[0]!;
    const inst = await f.settle(job.id);
    const actual = await inspPkg(f.stateDir);
    eq(actual?.version, KV);
    mo(inst.items[0], { ...STOP, adapterVersion: actual!.adapterVersion });
    eq([job.clientId, (await f.hub.settingsAssistant.getSnapshot()).actions, (await f.comp())?.enabled ?? false], [A_CTX.clientId, [], false]);
    called(f.install);

    await f.op("enable", "h-en", RUN, { enabled: true, kernelVersion: KV });
    const topic = await f.hub.createTopic("新");
    mo(await f.comp(topic), { enabled: true, kernelVersion: KV });
    eq((await f.postOp({ operation: "stop", commandId: "st-s", expectedRevision: inst.items[0]!.revision })).status, 409);
    await f.op("stop", "h-st", STOP, { enabled: false });
    mo(await f.comp(topic), { enabled: false });
    eq(await f.hub.history.read(rootId, { entryId }), origText);
    const rem = await f.op("remove", "h-rm", NONE);
    eq([rem.items[0]?.installedVersion, await inspPkg(f.stateDir), await f.hub.history.read(rootId, { entryId })], [undefined, null, origText]);
    eq([(await f.hub.history.search(rootId, { query: "cobalt-47" })).matches, (await f.hub.getTopicView("root")).messages.some((m) => JSON.stringify(m).includes("cobalt-47"))], [orig.matches, true]);

    const fR = await httpFx();
    fR.respond(() => fail("no model"));
    const topics = [await fR.hub.createTopic("缓"), await fR.hub.createTopic("重")];
    const [cached, uncached] = topics as [typeof topics[0], typeof topics[0]];
    await fR.hub.deleteTopic(uncached.id);
    await fR.setDel([cached.id], true);
    await fR.op("install", "r-i");
    await fR.op("enable", "r-e");
    const chkTopics = (fn: (c: Awaited<ReturnType<typeof fR.comp>>) => void) => runSeq(topics, async (t) => fn(await fR.comp(t)));
    await chkTopics((c) => eq(c?.enabled ?? false, false));
    await fR.setDel(topics.map((t) => t.id), false);
    await fR.hub.getTopicView(cached.id);
    await fR.hub.getTopicHistory(uncached.id, 1);
    await chkTopics((c) => mo(c, { enabled: true, kernelVersion: KV }));
    await fR.setDel(topics.map((t) => t.id), true);
    await fR.op("stop", "t-s");
    await chkTopics((c) => mo(c, { enabled: false }));

    vi.stubEnv("PATH", SYS_PATH);
    const fB = await httpFx(true);
    mo((await fB.api.get<ExtensionWorkspaceSnapshot>(API_EXT)).data.items[0], { ...STOP, id: ID, availableVersion: KV });
    eq((await fB.comp())?.enabled ?? false, false);
    await fB.op("enable", "b-e", { ...RUN, installedVersion: KV }, { enabled: true, kernelVersion: KV });
    await fB.op("stop", "b-s", STOP);
    eq((await fB.op("remove", "b-r", NONE)).items[0]?.installedVersion, undefined);
    await fB.hub.extensions.initialize();
    mo((await fB.snap()).items[0], NONE);
    await fB.op("install", "b-i", STOP);
    eq((await inspPkg(fB.stateDir))?.version, KV);
  });

  it.each([false, true])("waits for restored-topic alignment before stopping (cancelled=%s)", async (cancelled) => {
    const f = await httpFx();
    const topic = await f.hub.createTopic("恢");
    await f.setDel([topic.id], true);
    await f.op("install", "a-i");
    await f.op("enable", "a-e");
    await f.setDel([topic.id], false);
    const held = createGate();
    let blocked = false;
    const origSnap = f.hub.harness.snapshot.bind(f.hub.harness);
    const spy = vi.spyOn(f.hub.harness, "snapshot").mockImplementation(async (...args) => {
      if (!blocked && args[0] === ContextCompactionDoc && args[1] === topic.conversationId) {
        blocked = true;
        await held.promise;
        cancelled && throwErr();
      }
      return origSnap(...args);
    });
    const restoring = f.hub.getTopicView(topic.id).then(() => ({ error: null }), (error: unknown) => ({ error }));
    try {
      await waitFor(() => blocked, { timeoutMs: 2000, intervalMs: 10 });
      eq((await f.postOp({ operation: "stop", commandId: "a-s", expectedRevision: (await f.snap()).items[0]!.revision })).status, 200);
      await waitFor(async () => (await f.snap()).jobs.find((job) => job.id === "a-s")?.status === "running", { timeoutMs: 2000, intervalMs: 10 });
      await new Promise((r) => setTimeout(r, 100));
      mo((await f.snap()).jobs.find((job) => job.id === "a-s"), { status: "running" });
    } finally {
      held.resolve();
      await restoring;
      spy.mockRestore();
    }
    const out = await restoring;
    cancelled ? mo(out.error, { name: "AbortError" }) : eq(out.error, null);
    await f.settle("a-s");
    mo(await f.comp(topic), { enabled: false });
    await f.op("remove", "a-r");
    eq(await inspPkg(f.stateDir), null);
  });
});
