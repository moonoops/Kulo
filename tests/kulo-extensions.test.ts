import fs from "node:fs";
import path from "node:path";
import { execFileSync, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { CapabilitiesWorkspaceSnapshot, ExtensionOperation, ExtensionOperationRequest, ExtensionWorkspaceSnapshot, SettingsAssistantContext } from "@kulo/protocol";
import { ContextCompactionDoc } from "../packages/hub/src/context-compaction.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { ExtensionsDoc, KuloExtensions, createExtensionsExtension } from "../packages/hub/src/extensions.js";
import {
  BILLION_CONTEXT_KERNEL_VERSION as KV, ExtensionPackageError, discoverExtensionPackages, extensionInstallEnvironment,
  inspectAvailableBillionContextPackage as inspAvail, inspectBillionContextPackage as inspPkg,
  inspectBundledBillionContextPackage as inspBun, installBillionContextPackage as instPkg,
  loadAvailableBillionContextPackage as loadAvail, loadBillionContextPackage as loadPkg,
  loadBundledBillionContextPackage as loadBun, removeBillionContextPackage as rmPkg,
  resolveExtensionNpmCommand, summarizeExtensionInstallFailure, terminateExtensionInstaller, type ExtensionPackageInfo,
} from "../packages/hub/src/extension-packages.js";
import { analyzeExtensionSource } from "../packages/hub/src/extension-sources.js";
import { createExtensionSetupExtension } from "../packages/hub/src/tools-extensions.js";
import * as webContent from "../packages/hub/src/web-content.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const ID = "billion-context";
const OPS = `/api/extensions/${ID}/operations`;
const ENV_TOK = "node-ext-tok";
const A_CTX: SettingsAssistantContext = { module: "capabilities", appearance: "light", hasUnsavedChanges: false, clientId: "ext-c" };
const PKG: ExtensionPackageInfo = {
  id: ID, packageName: "acp-kernel", version: KV, adapterVersion: "0.1.0",
  sourceUrl: "https://github.com/ranxianglei/acp-kernel", directory: `/syn/ext/${ID}`,
  digest: "d".repeat(64), kernelDigest: "e".repeat(64), installedAt: 1,
};
const failCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const assess = (src: string, opts: Omit<Parameters<typeof analyzeExtensionSource>[1], "builtinVersion"> = {}) =>
  analyzeExtensionSource(src, { builtinVersion: "0.0.101", ...opts });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function svcFx(opts: {
  installed?: boolean; bundled?: boolean; holdInstall?: Promise<void>; holdEnable?: Promise<void>;
  failInstall?: boolean; failEnable?: boolean; failRemove?: boolean;
} = {}) {
  let installed = Boolean(opts.installed);
  let enabled = false;
  let svc!: KuloExtensions;
  const reg = createRegistry();
  const ext = createExtensionsExtension(() => svc);
  reg.install(ext);
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: reg }, ctx);
  await harness.root(ctx);
  registerCleanup(() => harness.close(ctx));
  const packages = {
    inspect: vi.fn(async (o?: { includeBundled?: boolean }) =>
      installed ? { ...PKG } : opts.bundled && o?.includeBundled !== false ? { ...PKG, bundled: true } : null,
    ),
    install: vi.fn(async () => {
      await opts.holdInstall;
      if (opts.failInstall) throw new Error("npm raw token=syn-priv");
      installed = true;
      return { ...PKG };
    }),
    remove: vi.fn(async () => {
      if (enabled) throw new Error("removed before stop");
      if (opts.failRemove) throw new Error("disk failure");
      installed = false;
    }),
  };
  const compaction = {
    enable: vi.fn(async () => {
      await opts.holdEnable;
      if (opts.failEnable) throw new Error("model key=syn-priv");
      enabled = true;
    }),
    stop: vi.fn(async () => {
      enabled = false;
    }),
  };
  const onChange = vi.fn();
  svc = new KuloExtensions({ harness, operationTask: ext.operationTask, stateDir: "/syn", packages, compaction, onChange });
  await svc.initialize();
  let seq = 0;
  const req = async (op: ExtensionOperationRequest["operation"], extra: Partial<ExtensionOperationRequest> = {}) => {
    const cur = (await svc.snapshot()).items[0]!;
    return svc.request({ id: cur.id, operation: op, expectedRevision: cur.revision, commandId: `op-${++seq}`, clientId: "b-a", ...extra });
  };
  const settle = async () => {
    const st = await svc.snapshot();
    await Promise.all(st.jobs.flatMap((j) => (j.taskId === undefined ? [] : [harness.waitForTask(j.taskId as TaskId, ctx)])));
    return svc.snapshot();
  };
  const item = async () => (await svc.snapshot()).items[0]!;
  const run = async (op: ExtensionOperationRequest["operation"]) => {
    await req(op);
    return settle();
  };
  const editDoc = (fn: (st: any) => void) => harness.commit(async (tx) => fn(await tx.doc(ExtensionsDoc)), ctx);
  return { svc, harness, packages, compaction, onChange, req, settle, run, item, editDoc, installed: () => installed, enabled: () => enabled };
}

function npmStub(stateDir: string, opts: { version?: string; fail?: boolean; failStderr?: string; hang?: boolean; realKernel?: boolean } = {}) {
  const log = path.join(stateDir, "install.json");
  const npm = path.join(stateDir, "npm.cjs");
  const kSrc = JSON.stringify(fs.realpathSync(path.resolve("node_modules/acp-kernel")));
  const body = [
    "const fs=require('node:fs'),path=require('node:path'),args=process.argv.slice(2);",
    "if(!args.includes('--ignore-scripts'))process.exit(17);",
    [
      `fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({`,
      "args,secret:process.env.KULO_EXT_SEC,home:process.env.HOME,",
      "userconfig:process.env.NPM_CONFIG_USERCONFIG,globalconfig:process.env.NPM_CONFIG_GLOBALCONFIG",
      "}));",
    ].join(""),
    opts.failStderr ? `process.stderr.write(${JSON.stringify(opts.failStderr)});` : "",
    opts.fail ? "process.exit(19);" : "",
    opts.hang ? "setInterval(()=>{},1000);return;" : "",
    "const dir=path.join(process.cwd(),'node_modules/acp-kernel');fs.mkdirSync(path.join(dir,'dist'),{recursive:true});",
    opts.realKernel ? `fs.cpSync(${kSrc},dir,{recursive:true});`
      : [
          `fs.writeFileSync(path.join(dir,'package.json'),`,
          `JSON.stringify({name:'acp-kernel',version:${JSON.stringify(opts.version ?? KV)},type:'module'}));`,
          "fs.writeFileSync(path.join(dir,'LICENSE'),'F');",
          "fs.writeFileSync(path.join(dir,'dist/index.js'),",
          "'export function createCore(){return {fixture:true}};",
          "export function createInitialState(){return {}};",
          "export function defaultConfig(){return {}};",
          "export function collectBlockContent(){return []};');",
        ].join(""),
    [
      "fs.writeFileSync('package-lock.json',JSON.stringify({packages:{'node_modules/acp-kernel':{",
      "integrity:'sha512-zKqi1mW+oTcpSY79lKkQXdz9AXFrmRj7JL6Mfpuo6JXM0WqRebXHBkQUZz9VGGi1SsOOjK0D9NghZ1/mIakdAA=='",
      "}}}));",
    ].join(""),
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
    { id: "m3", role: "user", contentType: "text", text: "Continue." },
  ];
  const turn = core.processTurn({ state: k.createInitialState(), messages: msgs, config: cfg, tokenCount: 2000, renderTags: "none" });
  const [sRef, eRef] = [turn.state.messageRefs.byRaw.m1, turn.state.messageRefs.byRaw.m2];
  expect(sRef && eRef).toBeTruthy();
  const res = core.applyCompression({
    state: turn.state, messages: msgs, config: cfg,
    ranges: [{ startRef: sRef!, endRef: eRef!, summary: `Verification code ${code} preserved across prior compressed turns.` }],
  });
  expect(res.result).toMatchObject({ errors: [], blocksCreated: 1 });
}

describe("managed extensions state machine, source assessment, and settings tools", () => {
  it("handles lifecycle, dedup/conflict, redacted failures, stale overwrites, and cancel", async () => {
    const f = await svcFx();
    expect(await f.item()).toMatchObject({ name: "Billion Context 上下文压缩", enabled: false, status: "not_installed", availableVersion: KV });
    await failCode(f.req("enable"), "extension_not_installed");
    expect((await f.svc.snapshot()).jobs).toEqual([]);

    const inst = await f.run("install");
    expect(inst.items[0]).toMatchObject({ installedVersion: KV, adapterVersion: "0.1.0", status: "stopped", enabled: false });
    expect(inst.jobs[0]).toMatchObject({ operation: "install", status: "completed", clientId: "b-a" });
    expect(f.packages.install).toHaveBeenCalledOnce();
    expect(f.compaction.enable).not.toHaveBeenCalled();
    expect(f.onChange).toHaveBeenCalled();

    expect((await f.run("enable")).items[0]).toMatchObject({ enabled: true, status: "running" });
    expect(f.enabled()).toBe(true);
    await failCode(f.req("install"), "extension_running");
    expect((await f.run("stop")).items[0]).toMatchObject({ enabled: false, status: "stopped", installedVersion: KV });

    const conv = await f.harness.root(ctx);
    await conv.submit({ type: "write", entry: { kind: "test.hist", data: { text: "keep" } } }, ctx);
    const beforeH = await conv.entries({}, 100, undefined, ctx);
    await f.run("enable");
    const rem = await f.run("remove");
    expect(rem.items[0]).toMatchObject({ enabled: false, status: "not_installed" });
    expect([rem.items[0]?.installedVersion, f.installed(), f.enabled()]).toEqual([undefined, false, false]);
    expect(f.packages.remove).toHaveBeenCalledOnce();
    expect((await conv.entries({}, 100, undefined, ctx)).items).toEqual(beforeH.items);
    await failCode(f.req("install", { id: "unknown" }), "extension_not_supported");
    await failCode(f.svc.request({ id: ID, operation: "install", expectedRevision: 1, commandId: "bad", secret: "syn-priv" } as never), "invalid_extension_request");

    const gLock = Promise.withResolvers<void>();
    const fL = await svcFx({ holdInstall: gLock.promise });
    const r0: ExtensionOperationRequest = { id: ID, operation: "install", expectedRevision: (await fL.item()).revision, commandId: "same", clientId: "b-a" };
    try {
      await fL.svc.request(r0);
      await fL.svc.request(r0);
      expect((await fL.svc.snapshot()).jobs).toHaveLength(1);
      await failCode(fL.svc.request({ ...r0, clientId: "b-b" }), "extension_command_conflict");
      await failCode(fL.svc.request({ ...r0, commandId: "stale" }), "extension_revision_conflict");
      await failCode(fL.req("stop"), "extension_busy");
    } finally {
      gLock.resolve();
    }
    await fL.settle();
    expect(fL.packages.install).toHaveBeenCalledOnce();

    const failSt = await (await svcFx({ failInstall: true })).run("install");
    expect([failSt.jobs[0]?.status, failSt.items[0]?.enabled, failSt.items[0]?.status, failSt.items[0]?.installedVersion]).toEqual(["failed", false, "error", undefined]);
    expect(JSON.stringify(failSt)).not.toMatch(/syn-priv|npm raw/);

    const fEn = await svcFx({ installed: true, failEnable: true });
    const enSt = await fEn.run("enable");
    expect(enSt.items[0]).toMatchObject({ enabled: false, status: "error", installedVersion: KV });
    expect(enSt.jobs[0]?.status).toBe("failed");
    expect(JSON.stringify(enSt)).not.toContain("syn-priv");
    expect((await fEn.harness.waitForTask(enSt.jobs[0]!.taskId as TaskId, ctx)).state.outcome.status).toBe("failed");

    const fRm = await svcFx({ installed: true, failRemove: true });
    await fRm.run("enable");
    const rmSt = await fRm.run("remove");
    expect(rmSt.jobs.at(-1)?.status).toBe("failed");
    expect(rmSt.items[0]).toMatchObject({ enabled: false, status: "error", installedVersion: KV });
    expect([fRm.enabled(), fRm.installed()]).toEqual([false, true]);

    const rGate = Promise.withResolvers<void>();
    const fRace = await svcFx({ holdInstall: rGate.promise });
    await fRace.req("install");
    await vi.waitFor(() => expect(fRace.packages.install).toHaveBeenCalledOnce());
    await fRace.editDoc((st) => Object.assign(st.items[ID]!, { revision: st.items[ID]!.revision + 1, status: "stopped", error: "newer" }));
    rGate.resolve();
    await fRace.settle();
    expect(await fRace.item()).toMatchObject({ status: "stopped", error: "newer" });

    const cGate = Promise.withResolvers<void>();
    const fC = await svcFx({ installed: true, holdEnable: cGate.promise });
    await fC.req("enable");
    await vi.waitFor(() => expect(fC.compaction.enable).toHaveBeenCalledOnce());
    const tid = (await fC.svc.snapshot()).jobs[0]!.taskId as TaskId;
    const ab = fC.harness.abortTask(tid, ctx);
    await vi.waitFor(async () => expect((await fC.harness.getTask(tid, ctx))?.abortRequested).toBe(true));
    cGate.resolve();
    await ab;
    await fC.harness.waitForTask(tid, ctx);
    expect([fC.enabled(), (await fC.svc.snapshot()).jobs[0]?.status, (await fC.item()).enabled]).toEqual([false, "cancelled", false]);
  });

  it("reconciles interrupted installs, stop-fences removals, heals states, and resumes SQLite jobs", async () => {
    const fInt = await svcFx({ installed: true });
    await fInt.editDoc((st) => {
      const itm = st.items[ID]!;
      itm.revision++;
      itm.status = "installing";
      st.jobs.int = {
        fingerprint: "s", expectedRevision: itm.revision,
        view: { id: "int", extensionId: ID, clientId: "b-a", operation: "install", status: "running", stage: "安装", createdAt: 1, updatedAt: 1 },
      };
    });
    await fInt.svc.initialize();
    await fInt.svc.execute("int");
    expect((await fInt.svc.snapshot()).jobs[0]?.status).toBe("completed");
    expect(fInt.packages.install).not.toHaveBeenCalled();
    expect(await fInt.item()).toMatchObject({ enabled: false, status: "stopped", installedVersion: KV });

    const fFence = await svcFx({ installed: true });
    await fFence.editDoc((st) => {
      const itm = st.items[ID]!;
      Object.assign(itm, { enabled: true, status: "removing", revision: itm.revision + 1 });
      st.jobs.pend = {
        fingerprint: "s", expectedRevision: itm.revision,
        view: { id: "pend", extensionId: ID, clientId: "b-a", operation: "remove", status: "running", stage: "删", createdAt: 1, updatedAt: 1 },
      };
    });
    const rev = (await fFence.item()).revision;
    await fFence.svc.initialize();
    expect(fFence.compaction.stop).toHaveBeenCalledOnce();
    expect(fFence.compaction.enable).not.toHaveBeenCalled();
    expect((await fFence.item()).revision).toBe(rev);
    await fFence.svc.execute("pend");
    expect((await fFence.item()).status).toBe("not_installed");

    const fInit = await svcFx({ installed: true });
    await fInit.editDoc((st) => Object.assign(st.items[ID]!, { enabled: true, status: "running" }));
    expect(fInit.compaction.enable).not.toHaveBeenCalled();
    await fInit.svc.initialize();
    expect(fInit.compaction.enable).toHaveBeenCalledOnce();
    fInit.packages.inspect.mockRejectedValueOnce(new ExtensionPackageError("extension_integrity_mismatch", "扩展内容改变"));
    await fInit.svc.initialize();
    expect(await fInit.item()).toMatchObject({ enabled: false, status: "error", error: "扩展内容改变" });
    fInit.packages.inspect.mockResolvedValueOnce(null);
    await fInit.svc.initialize();
    expect(await fInit.item()).toMatchObject({ enabled: false, status: "not_installed" });
    expect((await fInit.item()).installedVersion).toBeUndefined();

    const fBun = await svcFx({ bundled: true });
    await fBun.editDoc((st) => Object.assign(st.items[ID]!, { status: "error", error: "安装失败" }));
    await fBun.svc.initialize();
    expect(await fBun.item()).toMatchObject({ status: "stopped", enabled: false, installedVersion: KV });
    expect((await fBun.item()).error).toBeUndefined();
    await fBun.run("remove");
    expect(await fBun.item()).toMatchObject({ status: "not_installed", enabled: false });
    await fBun.svc.initialize();
    expect(await fBun.item()).toMatchObject({ status: "not_installed", enabled: false });
    await fBun.run("install");
    expect(await fBun.item()).toMatchObject({ status: "stopped", enabled: false, installedVersion: KV });
    expect(fBun.packages.install).toHaveBeenCalledOnce();

    const dir = useTempDir("kulo-er-");
    let onDisk = false;
    const install = vi.fn(async (sig: AbortSignal) => {
      onDisk = true;
      return new Promise<ExtensionPackageInfo>((_r, rej) => {
        const ab = () => rej(sig.reason);
        sig.addEventListener("abort", ab, { once: true });
        if (sig.aborted) ab();
      });
    });
    const openSql = async () => {
      let svc!: KuloExtensions;
      const reg = createRegistry();
      const ext = createExtensionsExtension(() => svc);
      reg.install(ext);
      const h = await Harness.open(await openNodeSqliteStorage(path.join(dir, "s.sqlite")), { models: createModels(), registry: reg }, ctx);
      await h.root(ctx);
      registerCleanup(() => h.close(ctx));
      svc = new KuloExtensions({
        harness: h, operationTask: ext.operationTask, stateDir: "/syn",
        compaction: { enable: vi.fn(), stop: vi.fn() },
        packages: { inspect: async () => (onDisk ? { ...PKG } : null), install, remove: async () => {} },
      });
      await svc.initialize();
      return { svc, h };
    };
    const first = await openSql();
    await first.svc.request({ id: ID, operation: "install", expectedRevision: 1, commandId: "res-i" });
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    first.svc.close();
    await first.h.close(ctx);
    const next = await openSql();
    const before = await next.svc.snapshot();
    expect(before.jobs[0]?.status).toBe("running");
    await next.h.waitForTask(before.jobs[0]!.taskId as TaskId, ctx);
    expect((await next.svc.snapshot()).jobs[0]?.status).toBe("completed");
    expect((await next.svc.snapshot()).items[0]).toMatchObject({ enabled: false, status: "stopped", installedVersion: KV });
    expect(install).toHaveBeenCalledOnce();
  });

  it("assesses sources safely and gates settings tools on capabilities context", async () => {
    const unused = vi.fn();
    expect(await assess("https://github.com/ranxianglei/billion-context", { fetch: unused })).toMatchObject({
      installable: true, compatibility: "ready", extensionId: ID, version: "0.0.101",
    });
    expect(unused).not.toHaveBeenCalled();

    for (const [man, route] of [
      [{ name: "@d/p", version: "1.0.0", chord: { plugins: ["."] } }, "chord"],
      [{ name: "d-pi", pi: { extensions: ["index.ts"] } }, "coding-agent"],
      [{ name: "d-mcp", dependencies: { "@modelcontextprotocol/sdk": "1.0.0" } }, "mcp"],
      [{ name: "d-lib", version: "2.0.0" }, "library"],
    ] as const) {
      const ft = vi.fn(async (inp: string | URL | Request) =>
        String(inp).endsWith("/contents/package.json")
          ? new Response(JSON.stringify({ encoding: "base64", content: Buffer.from(JSON.stringify(man)).toString("base64") }))
          : new Response(JSON.stringify({ name: "d", description: "d", license: { spdx_id: "MIT" } })),
      );
      expect(await assess("https://github.com/example/demo", { fetch: ft })).toMatchObject({ route, compatibility: "needs_adapter", installable: false, license: "MIT" });
      expect(ft).toHaveBeenCalledTimes(2);
    }

    for (const src of [
      "https://u:p@github.com/e/d", "https://github.com/e/d?token=priv", "file:///tmp/p", "http://127.0.0.1/p",
      "npm:--pkg", "https://registry.npmjs.org/d", "https://api.github.com/repos/e/d",
      "https://github.com.evil.example/e/d", "https://github.com:8443/e/d",
    ]) await failCode(assess(src, { fetch: unused }), "invalid_extension_source");
    expect(unused).not.toHaveBeenCalled();

    await failCode(assess("npm:demo", { fetch: vi.fn(async () => new Response("no", { status: 503 })) }), "extension_source_unavailable");
    await failCode(assess("npm:demo", { fetch: vi.fn(async () => new Response("[]")) }), "extension_source_invalid");
    await failCode(assess("npm:demo", { fetch: vi.fn(async () => new Response(" ".repeat(256_001))) }), "extension_source_unavailable");

    const redir = vi.fn(async () => new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/int" } }));
    await failCode(assess("https://github.com/example/demo/tree/main", { fetch: redir }), "extension_source_unavailable");
    expect(String(redir.mock.calls[0]![0])).toBe("https://api.github.com/repos/example/demo");
    expect(redir.mock.calls[0]![1]).toMatchObject({ redirect: "error", credentials: "omit" });

    const pinned = vi.spyOn(webContent, "safeWebRequest").mockRejectedValue(new Error("Fake-IP"));
    const svcF = vi.spyOn(webContent, "serviceApiFetch").mockResolvedValue(new Response(JSON.stringify({ name: "@earendil-works/chord", version: "1.5.2" })));
    expect(await assess("npm:@earendil-works/chord")).toMatchObject({ name: "@earendil-works/chord", version: "1.5.2", compatibility: "needs_adapter", installable: false });
    expect(pinned).not.toHaveBeenCalled();
    expect(String(svcF.mock.calls[0]![0])).toBe("https://registry.npmjs.org/%40earendil-works%2Fchord/latest");
    expect(svcF.mock.calls[0]![1]).toMatchObject({ method: "GET", redirect: "error", credentials: "omit", signal: expect.any(AbortSignal) });
    expect(new Headers(svcF.mock.calls[0]![1].headers).has("authorization")).toBe(false);
    expect(svcF.mock.calls[0]![2]).toEqual({ timeoutMs: 20_000, maxResponseBytes: 256_000 });

    const ctrl = new AbortController();
    ctrl.abort();
    const abF: typeof fetch = vi.fn(async (_u, init) => {
      init?.signal?.throwIfAborted();
      return new Response("{}");
    });
    await expect(assess("npm:demo", { fetch: abF, signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });

    const fT = await svcFx({ installed: true });
    const wsAct = vi.fn(async () => ({ action: { id: "remove" } }));
    const blk = createExtensionSetupExtension(() => ({
      extensions: fT.svc,
      settingsAssistant: {
        capabilityContext: async () => {
          throw new Error("wrong module");
        },
        workspaceAction: wsAct,
      },
    }));
    for (const tool of blk.tools ?? []) {
      await expect(tool.execute({ source: "npm:acp-kernel", id: ID, action: "install", expected_revision: 1 } as never, { callId: "t" } as never, ctx)).rejects.toThrow("wrong module");
    }
    expect(wsAct).not.toHaveBeenCalled();

    const ok = createExtensionSetupExtension(() => ({
      extensions: fT.svc,
      settingsAssistant: { capabilityContext: async () => ({ clientId: "b-a" } as never), workspaceAction: wsAct as never },
    }));
    await ok.tools!.find((t) => t.name === "kulo_extension_manage")!.execute({ id: ID, action: "remove", expected_revision: 1 } as never, { callId: "rm" } as never, ctx);
    expect(wsAct).toHaveBeenCalledOnce();
    expect(wsAct.mock.calls[0]?.[4]).toMatchObject({ kind: "extension-remove", id: ID });
    expect(fT.packages.remove).not.toHaveBeenCalled();
    expect((await fT.svc.snapshot()).jobs).toEqual([]);
  });
});

describe("official Chord extension package foundation", () => {
  it("installs, loads, folds, cancels, cleans staging, handles aliases/bundled, and enforces security guards", async () => {
    const f = npmStub(useTempDir("kulo-ep-"));
    vi.stubEnv("KULO_EXT_SEC", "priv-val");
    expect(await inspPkg(f.stateDir)).toBeNull();
    const info = await instPkg(f);
    expect(info).toMatchObject({ id: ID, packageName: "acp-kernel", version: KV, adapterVersion: "0.1.0" });
    expect([/^[a-f0-9]{64}$/.test(info.digest), /^[a-f0-9]{64}$/.test(info.kernelDigest)]).toEqual([true, true]);
    expect([await inspPkg(f.stateDir), await instPkg(f)]).toEqual([info, info]);
    const cmd = JSON.parse(fs.readFileSync(f.log, "utf8"));
    expect(cmd.secret).toBeUndefined();
    expect(cmd.args).toEqual(expect.arrayContaining(["install", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"]));
    expect([cmd.home !== process.env.HOME, cmd.userconfig !== cmd.globalconfig]).toEqual([true, true]);
    const disc = await discoverExtensionPackages(path.dirname(info.directory));
    expect([disc.problems, disc.plugins.map((p) => p.name)]).toEqual([[], ["@kulo/billion-context-adapter"]]);
    const loaded = await loadPkg(f.stateDir);
    expect((loaded.kernel.createCore as () => unknown)()).toEqual({ fixture: true });
    await failCode(rmPkg(f.stateDir), "extension_running");
    await loaded.close();
    await loaded.close();
    fs.writeFileSync(path.join(f.stateDir, "conv.sqlite"), "keep");
    await rmPkg(f.stateDir);
    await rmPkg(f.stateDir);
    expect([await inspPkg(f.stateDir), fs.readFileSync(path.join(f.stateDir, "conv.sqlite"), "utf8")]).toEqual([null, "keep"]);

    const fR = npmStub(useTempDir("kulo-er-"), { realKernel: true });
    const rInfo = await instPkg(fR);
    const rLoad = await loadPkg(fR.stateDir);
    try {
      assertFold(rLoad.kernel, "cobalt-47");
      expect(rInfo.version).toBe(KV);
    } finally {
      await rLoad.close();
    }

    const fH = npmStub(useTempDir("kulo-eh-"), { hang: true });
    const ctrl = new AbortController();
    const ab = expect(instPkg({ ...fH, signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
    await waitFor(() => fs.existsSync(fH.log), 4000);
    ctrl.abort();
    await ab;
    expect([await inspPkg(fH.stateDir), fs.readdirSync(path.join(fH.stateDir, "extensions/packages"))]).toEqual([null, []]);

    const fS = npmStub(useTempDir("kulo-es-"));
    const pkgR = path.join(fS.stateDir, "extensions/packages");
    const [dead, unown, act] = [".billion-context-dead", ".billion-context-user", ".billion-context-act"].map((n) => path.join(pkgR, n)) as [string, string, string];
    for (const d of [dead, unown, act]) fs.mkdirSync(d, { recursive: true });
    const mk = { kind: "kulo-extension-install", version: KV, ownerPid: 2147483647, installerPid: null };
    fs.writeFileSync(path.join(dead, ".kulo-extension-staging.json"), JSON.stringify(mk));
    fs.writeFileSync(path.join(act, ".kulo-extension-staging.json"), JSON.stringify({ ...mk, ownerPid: process.pid }));
    await instPkg(fS);
    expect([fs.existsSync(dead), fs.existsSync(unown), fs.existsSync(act)]).toEqual([false, true, true]);

    const fAl = npmStub(useTempDir("kulo-ea-"));
    const alias = path.join(fAl.stateDir, "alias");
    fs.symlinkSync(fAl.stateDir, alias, "dir");
    expect((await instPkg({ ...fAl, stateDir: alias })).directory).toBe(path.join(fAl.stateDir, `extensions/packages/${ID}`));
    const alLoad = await loadPkg(alias);
    await failCode(rmPkg(fAl.stateDir), "extension_running");
    await alLoad.close();
    await rmPkg(fAl.stateDir);

    const bunD = useTempDir("kulo-eb-");
    const bundled = await inspBun();
    expect(bundled).toMatchObject({ id: ID, packageName: "acp-kernel", version: KV, bundled: true });
    expect([await inspAvail(bunD), await inspAvail(bunD, { includeBundled: false })]).toEqual([bundled, null]);
    const dirBun = await loadBun();
    expect(dirBun.info.bundled).toBe(true);
    await dirBun.close();
    const avBun = await loadAvail(bunD);
    try {
      assertFold(avBun.kernel, "alpha-19");
    } finally {
      await avBun.close();
    }
    vi.stubEnv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    const offI = await instPkg({ stateDir: bunD });
    expect(offI).toMatchObject({ id: ID, version: KV, adapterVersion: "0.1.0" });
    expect(await inspPkg(bunD)).toEqual(offI);
    await (await loadPkg(bunD)).close();
    const badD = useTempDir("kulo-eu-");
    fs.mkdirSync(path.join(badD, `extensions/packages/${ID}`), { recursive: true });
    await failCode(inspAvail(badD), "extension_directory_unmanaged");

    const fF = npmStub(useTempDir("kulo-ef-"), { fail: true });
    await failCode(instPkg(fF), "extension_install_failed");
    expect([await inspPkg(fF.stateDir), fs.readdirSync(path.join(fF.stateDir, "extensions/packages"))]).toEqual([null, []]);

    const fV = npmStub(useTempDir("kulo-ev-"), { version: "9.9.9" });
    await failCode(instPkg(fV), "extension_version_mismatch");
    expect(await inspPkg(fV.stateDir)).toBeNull();

    for (const tgt of ["wrapper", "kernel"] as const) {
      const ft = npmStub(useTempDir("kulo-et-"));
      const ti = await instPkg(ft);
      const side = path.join(ft.stateDir, "exec");
      const file = tgt === "wrapper" ? path.join(ti.directory, "worker.ts") : path.join(ti.directory, "node_modules/acp-kernel/dist/index.js");
      fs.appendFileSync(file, `\nimport fs from 'node:fs';fs.writeFileSync(${JSON.stringify(side)},'no');\n`);
      const u = pathToFileURL(path.resolve("packages/hub/src/extension-packages.ts")).href;
      const code = [
        `import {loadBillionContextPackage} from ${JSON.stringify(u)};`,
        `try{await loadBillionContextPackage(${JSON.stringify(ft.stateDir)});process.exitCode=8}`,
        "catch(e){if(e.code!=='extension_integrity_mismatch')throw e}",
      ].join("");
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
        cwd: path.resolve("."), env: extensionInstallEnvironment(process.env, ft.stateDir), stdio: ["ignore", "pipe", "pipe"],
      });
      expect(fs.existsSync(side)).toBe(false);
    }

    for (const lvl of ["extensions", "packages", ID, "node_modules", "engine"] as const) {
      const fsym = npmStub(useTempDir("kulo-ey-"));
      const out = path.join(fsym.stateDir, "ret");
      fs.mkdirSync(out);
      fs.writeFileSync(path.join(out, "k"), "own");
      let tgt: string;
      if (lvl === "extensions") tgt = path.join(fsym.stateDir, "extensions");
      else if (lvl === "packages") {
        fs.mkdirSync(path.join(fsym.stateDir, "extensions"));
        tgt = path.join(fsym.stateDir, "extensions/packages");
      } else {
        const si = await instPkg(fsym);
        tgt = lvl === ID ? si.directory : lvl === "node_modules" ? path.join(si.directory, "node_modules") : path.join(si.directory, "node_modules/acp-kernel");
        fs.rmSync(tgt, { recursive: true });
      }
      fs.symlinkSync(out, tgt, "dir");
      await failCode(rmPkg(fsym.stateDir), "extension_directory_unmanaged");
      expect(fs.readFileSync(path.join(out, "k"), "utf8")).toBe("own");
    }

    const fUn = npmStub(useTempDir("kulo-en-"));
    const unD = path.join(fUn.stateDir, `extensions/packages/${ID}`);
    fs.mkdirSync(unD, { recursive: true });
    fs.writeFileSync(path.join(unD, "u"), "keep");
    await failCode(instPkg(fUn), "extension_directory_unmanaged");
    await failCode(rmPkg(fUn.stateDir), "extension_directory_unmanaged");
    expect(fs.readFileSync(path.join(unD, "u"), "utf8")).toBe("keep");

    const env = extensionInstallEnvironment({ PATH: "/f/bin", HTTPS_PROXY: "http://127.0.0.1:1080", SECRET_TEST: "x", NODE_OPTIONS: "--x", NPM_TOKEN: "x" }, "/f/home");
    expect(env).toMatchObject({ PATH: "/f/bin", HTTPS_PROXY: "http://127.0.0.1:1080", HOME: "/f/home", NPM_CONFIG_IGNORE_SCRIPTS: "true" });
    expect([env.SECRET_TEST, env.NODE_OPTIONS, env.NPM_TOKEN]).toEqual([undefined, undefined, undefined]);

    const killer = new EventEmitter();
    const launch = vi.fn(() => killer as ChildProcess) as unknown as typeof spawn;
    let done = false;
    const stopWin = terminateExtensionInstaller(4321, { platform: "win32", systemRoot: "C:\\Windows", launch }).then(() => {
      done = true;
    });
    expect(launch).toHaveBeenCalledWith("C:\\Windows\\System32\\taskkill.exe", ["/PID", "4321", "/T", "/F"], expect.objectContaining({ shell: false, windowsHide: true }));
    await Promise.resolve();
    expect(done).toBe(false);
    killer.emit("close", 0);
    await stopWin;
    expect(done).toBe(true);

    const execPath = "/Applications/Kulo Dev.app/Contents/Resources/runtime/node";
    const resolved = await resolveExtensionNpmCommand(
      { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/Users/e" },
      undefined,
      { platform: "darwin", execPath, checkExecutable: async (p) => p === "/opt/homebrew/bin/npm" },
    );
    expect([resolved.command, resolved.extraPathDirs]).toEqual([["/opt/homebrew/bin/npm"], ["/Applications/Kulo Dev.app/Contents/Resources/runtime", "/opt/homebrew/bin"]]);
    await expect(resolveExtensionNpmCommand({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, undefined, { platform: "darwin", execPath, checkExecutable: async () => false }))
      .rejects.toMatchObject({ code: "extension_install_failed", message: expect.stringContaining("未找到 npm 命令") });

    for (const [stderr, exp] of [
      ["Error: spawn npm ENOENT", "未找到 npm 命令"],
      ["npm error code ENOTFOUND\ngetaddrinfo ENOTFOUND registry.npmjs.org", "无法连接 npm 源"],
      ["npm error code SELF_SIGNED_CERT_IN_CHAIN", "TLS 证书校验失败"],
      ["npm error code EACCES", "安装目录权限不足"],
      ["npm error code E404", "E404"],
    ] as const) expect(summarizeExtensionInstallFailure(1, stderr)).toContain(exp);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fRed = npmStub(useTempDir("kulo-ed-"), { fail: true, failStderr: "npm error code ENOTFOUND http://user:proxy-sec@127.0.0.1:7890 token=npm-sec\n" });
    await expect(instPkg(fRed)).rejects.toMatchObject({ code: "extension_install_failed", message: expect.stringContaining("无法连接 npm 源") });
    expect(errSpy).toHaveBeenCalled();
    expect(errSpy.mock.calls.flat().join("\n")).not.toMatch(/npm-sec|proxy-sec/);
  });
});

describe("managed extensions through real Hub and HTTP", () => {
  beforeEach(() => {
    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
    for (const k of ["KULO_MODEL", "KULO_DEFAULT_PROVIDER", "KULO_API_KEY", "OPENAI_API_KEY", "KULO_HINDSIGHT_API_KEY"]) vi.stubEnv(k, "");
  });

  async function httpFx(useBundled = false) {
    const stateDir = useTempDir("kulo-eh-");
    const prov = fauxProvider({ provider: "openai", models: [{ id: "ext-http" }] });
    const models = createModels();
    models.setProvider(routeSettingsTitleRequests(prov));
    let respond: FauxResponseFactory = () => fauxAssistantMessage([fauxText("已记录")]);
    prov.setResponses(Array.from({ length: 30 }, () => (t) => respond(t)));
    let install: ReturnType<typeof vi.fn> | undefined;
    let hubInit: Parameters<typeof createHubFixture>[0]["hubInit"];
    if (!useBundled) {
      const stub = npmStub(stateDir, { realKernel: true });
      install = vi.fn((signal: AbortSignal) => instPkg({ stateDir, signal, npmCommand: stub.npmCommand }));
      hubInit = { extensionPackages: { inspect: () => inspPkg(stateDir), install, remove: () => rmPkg(stateDir) } };
    }
    const fx = await createHubFixture({
      models, modelId: "ext-http", enableLocalEnv: false, http: true, hubInit,
      config: { stateDir, envTokens: { node: ENV_TOK }, workerEnvIds: ["node"], model: { defaultProvider: "openai", defaultModel: "ext-http", thinkingLevel: "off", apiKey: "" } },
    });
    const settle = async (cmdId: string) => {
      let st!: ExtensionWorkspaceSnapshot;
      await vi.waitFor(async () => {
        st = await fx.hub.extensions.snapshot();
        expect(st.jobs.find((j) => j.id === cmdId)?.status).toBe("completed");
      }, { timeout: 10_000, interval: 20 });
      return st;
    };
    const op = async (operation: ExtensionOperation, commandId: string) => {
      const rev = (await fx.hub.extensions.snapshot()).items[0]!.revision;
      expect((await fx.api!.post(OPS, { operation, commandId, expectedRevision: rev })).status).toBe(200);
      return settle(commandId);
    };
    const comp = (id: ConversationId = fx.hub.rootConversation.id) => fx.hub.harness.snapshot(ContextCompactionDoc, id, ctx);
    const setDel = (ids: string[], deleted: boolean) =>
      fx.hub.harness.commit(async (tx) => {
        const topics = (await tx.doc(KuloStateDoc)).topics!;
        for (const id of ids) {
          if (deleted) topics[id]!.deletedAt = Date.now();
          else {
            delete topics[id]!.deletedAt;
            delete topics[id]!.deletionId;
          }
        }
      }, ctx);
    return {
      hub: fx.hub, api: fx.api!, stateDir, install, settle, op, comp, setDel,
      respond: (fn: FauxResponseFactory) => {
        respond = fn;
      },
    };
  }

  it("enforces HTTP auth, assistant install, toggles, history preservation, restored alignment, and bundled default", async () => {
    const f = await httpFx();
    for (const token of [null, ENV_TOK]) {
      expect((await f.api.get("/api/extensions", { token })).status).toBe(401);
      expect((await f.api.post(OPS, { operation: "install", expectedRevision: 1, commandId: "u" }, { token })).status).toBe(401);
    }
    const cat = await f.api.get<ExtensionWorkspaceSnapshot>("/api/extensions");
    expect(cat.status).toBe(200);
    expect(cat.data.items).toEqual([expect.objectContaining({ id: ID, name: "Billion Context 上下文压缩", enabled: false, status: "not_installed", availableVersion: KV })]);
    expect(cat.data.jobs).toEqual([]);
    const cap = await f.api.get<CapabilitiesWorkspaceSnapshot>("/api/capabilities?clientId=b-a");
    expect([cap.status, cap.data.extensions, (await f.comp())?.enabled ?? false]).toEqual([200, cat.data, false]);
    const rev = cat.data.items[0]!.revision;
    expect((await f.api.post(OPS, { operation: "enable", expectedRevision: rev, commandId: "ni" })).status).toBe(409);
    expect((await f.api.post(OPS, { operation: "install", expectedRevision: rev, commandId: "ex", shell: "u" })).status).toBe(400);
    expect(f.install).not.toHaveBeenCalled();

    await (await f.hub.sendUserMessage("代号 cobalt-47", { requestId: "hist" })).wait(ctx);
    const rootId = Number(f.hub.rootConversation.id);
    const orig = await f.hub.history.search(rootId, { query: "cobalt-47" });
    expect(orig.matches).toHaveLength(1);
    const entryId = orig.matches[0]!.entryId;
    const origText = await f.hub.history.read(rootId, { entryId });

    let ph = 0;
    f.respond(() => {
      if (++ph === 1) return fauxAssistantMessage([fauxToolCall("kulo_settings_read", { section: "extensions" })], { stopReason: "toolUse" });
      if (ph === 2) return fauxAssistantMessage([fauxToolCall("kulo_extension_manage", { id: ID, action: "install", expected_revision: 1 })], { stopReason: "toolUse" });
      return fauxAssistantMessage([fauxText("已提交安装")]);
    });
    await f.hub.settingsAssistant.send("安装 Billion Context", A_CTX, "a-inst");
    await vi.waitFor(async () => {
      expect((await f.hub.settingsAssistant.getSnapshot()).live.busy).toBe(false);
      expect((await f.hub.extensions.snapshot()).jobs).toHaveLength(1);
    }, { timeout: 10_000, interval: 20 });
    const job = (await f.hub.extensions.snapshot()).jobs[0]!;
    const inst = await f.settle(job.id);
    const actual = await inspPkg(f.stateDir);
    expect(actual?.version).toBe(KV);
    expect(inst.items[0]).toMatchObject({ enabled: false, status: "stopped", installedVersion: KV, adapterVersion: actual!.adapterVersion });
    expect([job.clientId, (await f.hub.settingsAssistant.getSnapshot()).actions, (await f.comp())?.enabled ?? false]).toEqual([A_CTX.clientId, [], false]);
    expect(f.install).toHaveBeenCalledOnce();

    expect((await f.op("enable", "h-en")).items[0]).toMatchObject({ enabled: true, status: "running" });
    expect(await f.comp()).toMatchObject({ enabled: true, kernelVersion: KV });
    const topic = await f.hub.createTopic("新");
    expect(await f.comp(topic.conversationId as ConversationId)).toMatchObject({ enabled: true, kernelVersion: KV });
    expect((await f.api.post(OPS, { operation: "stop", commandId: "st-s", expectedRevision: inst.items[0]!.revision })).status).toBe(409);

    expect((await f.op("stop", "h-st")).items[0]).toMatchObject({ enabled: false, status: "stopped", installedVersion: KV });
    expect(await f.comp()).toMatchObject({ enabled: false });
    expect(await f.comp(topic.conversationId as ConversationId)).toMatchObject({ enabled: false });
    expect(await f.hub.history.read(rootId, { entryId })).toEqual(origText);

    const rem = await f.op("remove", "h-rm");
    expect(rem.items[0]).toMatchObject({ enabled: false, status: "not_installed" });
    expect([rem.items[0]?.installedVersion, await inspPkg(f.stateDir)]).toEqual([undefined, null]);
    expect(await f.hub.history.read(rootId, { entryId })).toEqual(origText);
    expect((await f.hub.history.search(rootId, { query: "cobalt-47" })).matches).toEqual(orig.matches);
    expect((await f.hub.getTopicView("root")).messages.some((m) => JSON.stringify(m).includes("cobalt-47"))).toBe(true);

    const fR = await httpFx();
    fR.respond(() => {
      throw new Error("no model");
    });
    const [cached, uncached] = [await fR.hub.createTopic("缓"), await fR.hub.createTopic("重")];
    await fR.hub.deleteTopic(uncached.id);
    await fR.setDel([cached.id], true);
    const topics = [cached, uncached];
    await fR.op("install", "r-i");
    await fR.op("enable", "r-e");
    for (const t of topics) expect((await fR.comp(t.conversationId as ConversationId))?.enabled ?? false).toBe(false);
    await fR.setDel(topics.map((t) => t.id), false);
    await fR.hub.getTopicView(cached.id);
    await fR.hub.getTopicHistory(uncached.id, 1);
    for (const t of topics) expect(await fR.comp(t.conversationId as ConversationId)).toMatchObject({ enabled: true, kernelVersion: KV });
    await fR.setDel(topics.map((t) => t.id), true);
    await fR.op("stop", "t-s");
    for (const t of topics) expect(await fR.comp(t.conversationId as ConversationId)).toMatchObject({ enabled: false });

    vi.stubEnv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    const fB = await httpFx(true);
    const init = await fB.api.get<ExtensionWorkspaceSnapshot>("/api/extensions");
    expect(init.data.items).toEqual([expect.objectContaining({ id: ID, enabled: false, status: "stopped", installedVersion: KV, availableVersion: KV })]);
    expect((await fB.comp())?.enabled ?? false).toBe(false);
    expect((await fB.op("enable", "b-e")).items[0]).toMatchObject({ enabled: true, status: "running", installedVersion: KV });
    expect(await fB.comp()).toMatchObject({ enabled: true, kernelVersion: KV });
    expect((await fB.op("stop", "b-s")).items[0]).toMatchObject({ enabled: false, status: "stopped", installedVersion: KV });
    const bRem = await fB.op("remove", "b-r");
    expect(bRem.items[0]).toMatchObject({ enabled: false, status: "not_installed" });
    expect(bRem.items[0]?.installedVersion).toBeUndefined();
    await fB.hub.extensions.initialize();
    expect((await fB.hub.extensions.snapshot()).items[0]).toMatchObject({ enabled: false, status: "not_installed" });
    expect((await fB.op("install", "b-i")).items[0]).toMatchObject({ enabled: false, status: "stopped", installedVersion: KV });
    expect((await inspPkg(fB.stateDir))?.version).toBe(KV);
  });

  it.each([false, true])("waits for restored-topic alignment before stopping (cancelled=%s)", async (cancelled) => {
    const f = await httpFx();
    const topic = await f.hub.createTopic("恢");
    await f.setDel([topic.id], true);
    await f.op("install", "a-i");
    await f.op("enable", "a-e");
    await f.setDel([topic.id], false);

    const held = Promise.withResolvers<void>();
    let blocked = false;
    const origSnap = f.hub.harness.snapshot.bind(f.hub.harness);
    const spy = vi.spyOn(f.hub.harness, "snapshot").mockImplementation(async (...args) => {
      if (!blocked && args[0] === ContextCompactionDoc && args[1] === topic.conversationId) {
        blocked = true;
        await held.promise;
        if (cancelled) throw new DOMException("cancelled", "AbortError");
      }
      return origSnap(...args);
    });
    const restoring = f.hub.getTopicView(topic.id).then(() => ({ error: null }), (error: unknown) => ({ error }));
    try {
      await vi.waitFor(() => expect(blocked).toBe(true), { timeout: 2000, interval: 10 });
      const rev = (await f.hub.extensions.snapshot()).items[0]!.revision;
      expect((await f.api.post(OPS, { operation: "stop", commandId: "a-s", expectedRevision: rev })).status).toBe(200);
      await vi.waitFor(async () => expect((await f.hub.extensions.snapshot()).jobs.find((j) => j.id === "a-s")).toMatchObject({ status: "running" }), { timeout: 2000, interval: 10 });
      await new Promise((r) => setTimeout(r, 100));
      expect((await f.hub.extensions.snapshot()).jobs.find((j) => j.id === "a-s")).toMatchObject({ status: "running" });
    } finally {
      held.resolve();
      try {
        await restoring;
      } finally {
        spy.mockRestore();
      }
    }
    const out = await restoring;
    if (cancelled) expect(out.error).toMatchObject({ name: "AbortError" });
    else expect(out.error).toBeNull();
    await f.settle("a-s");
    expect(await f.comp(topic.conversationId as ConversationId)).toMatchObject({ enabled: false });
    await f.op("remove", "a-r");
    expect(await inspPkg(f.stateDir)).toBeNull();
  });
});
