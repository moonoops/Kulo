import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type Credential, type CredentialStore, type TranscriptContext } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { Harness, MemoryStorage, createRegistry, type Storage, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type {
  HindsightMemoryConfig, HindsightProbeResult, MemoryConnectionUpdateRequest,
  MemoryServicePrepareRequest, MemoryServiceSnapshot, TicketRecord,
} from "@kulo/protocol";
import { MEMORY_LLM_BRIDGE_FILENAME, MEMORY_LLM_BRIDGE_OWNER, MEMORY_LLM_BRIDGE_PATH } from "../packages/hub/src/memory-llm-bridge.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { executeHindsightTool, memoryDocumentId, probeHindsightConnection, resolveHindsightToken } from "../packages/hub/src/hindsight.js";
import {
  diagnoseHindsightStartupFailure, HindsightLocalService, HindsightServiceError, type HindsightProcessRunner,
} from "../packages/hub/src/hindsight-service.js";
import { buildAugmentedHostPath, findHostExecutable } from "../packages/hub/src/host-path.js";
import { createMemoryLifecycleExtension, MemoryContextEntry, MemoryLifecycleDoc } from "../packages/hub/src/memory-lifecycle.js";
import {
  KuloMemoryService, MemoryServiceDoc, createMemoryServiceExtension, type LocalMemoryExecutor,
} from "../packages/hub/src/memory-service.js";
import {
  KuloSettingsDoc, SettingsUpdateError, applySettingsBlockUpdate, hydrateSettingsFromConfig,
  normalizeMemoryConfig, rollbackSettingsToSnapshot, toPublicSettingsView, type KuloDurableSettings,
} from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createWorkerExtension } from "../packages/hub/src/tools-worker.js";
import { makeHindsightConfig } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubFixture, createScriptedModels, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { createDeferred as deferred, registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const BG = BACKGROUND_CONTEXT;
const ROUTER = "router-mem-" + "r".repeat(40);
const WORKER = "worker-mem-" + "w".repeat(40);
const READ_K = "read-mem-" + "s".repeat(40);
const MOD_K = "model-key-" + "0".repeat(25);
const NODE_T = "node-memory-http-test-only";
const PROBE_OK: HindsightProbeResult = { healthy: true, isolationVerified: true, endpoints: [], checkedAt: 1 };
const BASE_M = { provider: "openai" as const, model: "test-model", baseUrl: "https://api.example.test/v1" };
const OLLAMA = { provider: "ollama" as const, model: "llama3.2" };
const BANKS = { private: "private", shared: "shared" };
const MEM_URL = "https://memory.example.test";
const L_RES = {
  endpoint: "http://127.0.0.1:18888", routerApiKey: ROUTER, workerApiKey: WORKER,
  banks: { private: "kulo-core", shared: "kulo-shared" },
};
const L_ABS = { installed: false, running: false, platform: "darwin" as const, deviceName: "主脑" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function hsFx(opts: {
  pending?: boolean;
  limit?: number;
  installFail?: boolean;
  platform?: "darwin" | "linux";
  delay?: number;
  stuck?: boolean;
  crash?: boolean;
} = {}) {
  const dir = useTempDir("kulo-hs-");
  const stateDir = path.join(dir, "state");
  const homeDir = path.join(dir, "user");
  const root = path.join(stateDir, "managed-hindsight");
  const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const reqs: string[] = [];
  const st = { run: false, reg: false, rem: 0, now: 0, marker: "", subs: 0, crash: Boolean(opts.crash) };

  const run: HindsightProcessRunner = async (command, args, po) => {
    calls.push({ command, args, env: po.env });
    if (command === "uv" && args[0] === "pip") {
      await fsp.mkdir(path.join(root, "venv", "bin"), { recursive: true });
      await fsp.writeFile(path.join(root, "venv", "bin", "python"), "py");
      if (opts.installFail) return { code: 1 };
    }
    if (command === path.join(root, "venv", "bin", "python") && opts.installFail) return { code: 1 };
    if (command === "launchctl") {
      if (args[0] === "bootstrap") {
        if (st.reg) return { code: 5 };
        st.reg = true;
        st.run = !st.crash;
        if (st.crash) {
          await fsp.appendFile(
            path.join(root, "service.log"),
            "NO_SUCHFILE : /p/onnx/model.onnx\nApplication startup failed. Exiting.\n",
          );
        }
      } else if (args[0] === "bootout") {
        st.run = false;
        if (st.reg) st.rem = opts.delay ?? 0;
        if (!st.rem && !opts.stuck) st.reg = false;
      } else if (args[0] === "print") {
        if (!st.reg) return { code: 113 };
        if (st.rem > 0 && --st.rem === 0 && !opts.stuck) st.reg = false;
        return { code: 0, stdout: "launchd" };
      }
    }
    if (command === "systemctl") {
      if (["enable", "restart"].some((op) => args.includes(op))) st.run = true;
      else if (["disable", "stop"].some((op) => args.includes(op))) st.run = false;
    }
    return { code: 0, stdout: "ok", stderr: "" };
  };

  const fetchMock: typeof fetch = async (input, init) => {
    if (!st.run) throw new Error("not listening");
    const rawRt = await fsp.readFile(path.join(root, "runtime.json"), "utf8");
    const env = (JSON.parse(rawRt) as { env: Record<string, string> }).env;
    const p = new URL(String(input)).pathname;
    const tok = new Headers(init?.headers).get("authorization")!.slice(7);
    const m = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    reqs.push(`${m} ${p}`);
    const j = (v: unknown, status = 200) =>
      new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
    if (p === "/v1/kulo/access") return j({ policyVersion: 1 });
    if (tok === env.KULO_HINDSIGHT_WORKER_API_KEY && p.includes("/kulo-core/")) return j({}, 403);
    if (tok === env.KULO_HINDSIGHT_ROUTER_API_KEY && m === "POST" && p.endsWith("/memories")) return j({}, 403);
    if (p.endsWith("/config")) return j({});
    if (m === "POST" && p.endsWith("/memories")) {
      st.subs++;
      st.marker = body.items[0].document_id;
      return j({ operation_id: body.operation_id });
    }
    if (p.includes("/operations/")) {
      const s = m === "DELETE"
        ? "cancelled"
        : env.HINDSIGHT_API_LLM_MODEL === "bad-model"
          ? "failed"
          : opts.pending ? "pending" : "completed";
      return j({ status: s });
    }
    if (p.endsWith("/memories/recall")) return j({ results: [{ text: st.marker }] });
    if (p.endsWith("/reflect")) return j({ text: st.marker });
    if (m === "DELETE" && p.includes("/documents/")) return j({ status: "deleted" });
    return j({}, 404);
  };

  const svc = new HindsightLocalService({
    stateDir, homeDir, platform: opts.platform ?? "darwin", deviceName: "Test Mac",
    run, fetch: fetchMock, now: () => st.now,
    sleep: async (ms) => {
      st.now += ms;
    },
    readinessTimeoutMs: opts.limit ?? 5000, verificationTimeoutMs: opts.limit ?? 5000,
  });
  const deploy = () => svc.deploy({ commandId: "i1", model: BASE_M, apiKey: MOD_K });
  const envOf = async () => (JSON.parse(await fsp.readFile(path.join(root, "runtime.json"), "utf8")) as { env: Record<string, string> }).env;
  const plistOf = async () => {
    const d = path.join(homeDir, "Library", "LaunchAgents");
    return fsp.readFile(path.join(d, (await fsp.readdir(d))[0]!), "utf8");
  };
  return { dir, root, homeDir, calls, reqs, st, svc, deploy, envOf, plistOf };
}

describe("Kulo-owned HindsightLocalService & host path", () => {
  it("isolates secrets/toolchain/PATH, deploys wheels, polls ops & replays", async () => {
    stubEnv({ PATH: "/usr/bin:/bin", RUSTUP_HOME: "/h/rust", CARGO_HOME: "/h/cargo" });
    const f = await hsFx();
    expect(await f.svc.inspect()).toMatchObject({ installed: false, phase: "absent", deviceName: "Test Mac" });
    expect([f.calls.length, f.reqs.length]).toEqual([0, 0]);
    const c = await f.deploy();
    expect(c).toMatchObject({ installed: true, running: true, phase: "ready", model: { model: "test-model" } });
    expect(c.routerApiKey).not.toEqual(c.workerApiKey);
    const pub = JSON.stringify(await f.svc.inspect());
    for (const s of [c.routerApiKey, c.workerApiKey, MOD_K]) expect(pub).not.toContain(s);
    expect([(await fsp.stat(f.root)).mode & 0o777, (await fsp.stat(path.join(f.root, "runtime.json"))).mode & 0o777])
      .toEqual([0o700, 0o600]);

    const env = await f.envOf();
    const maxS = Number(env.HINDSIGHT_API_WORKER_MAX_SLOTS);
    expect(maxS).toBeGreaterThan(Number(env.HINDSIGHT_API_WORKER_CONSOLIDATION_RESERVED_SLOTS));
    expect([JSON.stringify(f.calls).includes(MOD_K), f.calls.some((x) => ["rustc", "cargo"].includes(x.command))])
      .toEqual([false, false]);
    expect(f.calls.some((x) => x.command === "uv" && x.args.includes("hindsight-api-slim[local-onnx,embedded-db]==1.2.1")))
      .toBe(true);
    for (const u of f.calls.filter((x) => x.command === "uv")) {
      expect([u.env.HOME, u.env.RUSTUP_HOME, u.env.CARGO_HOME])
        .toEqual([path.join(f.root, "home"), "/h/rust", "/h/cargo"]);
      expect((u.env.PATH ?? "").split(":")).toEqual(expect.arrayContaining([
        "/opt/homebrew/bin", "/usr/local/bin", path.posix.join(f.homeDir, ".local", "bin"), "/h/cargo/bin",
      ]));
    }
    for (const l of f.calls.filter((x) => x.command === "launchctl")) {
      expect([l.env.RUSTUP_HOME, l.env.CARGO_HOME]).toEqual([undefined, undefined]);
    }
    const plist = await f.plistOf();
    expect(plist).toContain("kulo_hindsight.managed");
    for (const s of [MOD_K, "/h/rust", "/h/cargo"]) expect(plist).not.toContain(s);

    const rIdx = f.reqs.findIndex((v) => v.endsWith("/memories/recall"));
    expect([f.reqs.slice(0, rIdx).some((v) => v.includes("/operations/")), f.reqs.findIndex((v) => v.endsWith("/reflect")) > rIdx])
      .toEqual([true, true]);
    expect(f.reqs.some((v) => v.startsWith("DELETE ") && v.includes("/documents/"))).toBe(true);
    const n0 = f.calls.length;
    await f.deploy();
    expect([f.calls.length, f.st.subs]).toEqual([n0, 1]);
  });

  it("handles uv errors, PATH discovery, failed installs, missing units, timeout, rollback & repair", async () => {
    const dir = useTempDir("kulo-hp-");
    for (const [code, rx] of [["ENOENT", /未检测到 uv.*brew install uv/], ["EACCES", /无法启动 uv.*执行权限/]] as const) {
      const s = new HindsightLocalService({
        stateDir: path.join(dir, code), homeDir: path.join(dir, "u"), platform: "darwin", deviceName: "M",
        run: async () => {
          throw Object.assign(new Error(code), { code });
        },
      });
      await expect(s.deploy({ commandId: code, model: OLLAMA })).rejects.toThrow(rx);
    }
    const home = path.join(dir, "h");
    const b1 = path.join(dir, "b1");
    const lb = path.join(home, ".local", "bin");
    await fsp.mkdir(path.join(b1, "uv"), { recursive: true });
    await fsp.mkdir(lb, { recursive: true });
    const uv = path.join(lb, "uv");
    await fsp.writeFile(uv, "#!/bin/sh\necho uv\n", { mode: 0o755 });
    const hpOpts = { basePath: `${b1}:/usr/bin`, homeDir: home, platform: "darwin" as const };
    const seg = buildAugmentedHostPath(hpOpts).split(":");
    expect([seg.indexOf(b1), seg.indexOf(lb) < seg.indexOf("/usr/bin"), findHostExecutable("uv", hpOpts)])
      .toEqual([0, true, uv]);

    for (const del of [false, true]) {
      const f = await hsFx({ installFail: true });
      await expect(f.deploy()).rejects.toThrow("uv 操作未完成");
      if (!del) await fsp.unlink(path.join(f.root, "runtime.json"));
      expect(await f.svc.uninstall({ commandId: "cl", deleteData: del })).toMatchObject({ phase: "absent" });
      await expect(fsp.access(path.join(f.root, "venv"))).rejects.toThrow();
    }
    for (const platform of ["darwin", "linux"] as const) {
      const f = await hsFx({ platform });
      await f.deploy();
      const uDir = platform === "darwin"
        ? path.join(f.homeDir, "Library", "LaunchAgents")
        : path.join(f.homeDir, ".config", "systemd", "user");
      await fsp.unlink(path.join(uDir, (await fsp.readdir(uDir))[0]!));
      const n0 = f.calls.length;
      await f.svc.uninstall({ commandId: "mu", deleteData: true });
      const cl = f.calls.slice(n0);
      expect(cl.some((c) => (platform === "darwin" ? c.args[0] === "bootout" : c.args[1] === "stop"))).toBe(true);
      expect(cl.some((c) => c.args.includes("--stop-database"))).toBe(true);
    }

    const p = await hsFx({ pending: true });
    await expect(p.deploy()).rejects.toThrow("提取验证超时");
    expect(p.reqs.filter((r) => r.startsWith("DELETE ")))
      .toEqual([expect.stringContaining("/operations/"), expect.stringContaining("/documents/")]);

    const rb = await hsFx({ delay: 3 });
    await rb.deploy();
    const rt0 = await fsp.readFile(path.join(rb.root, "runtime.json"), "utf8");
    const ci = rb.calls.length;
    await expect(rb.svc.configure({ commandId: "bad", model: { ...BASE_M, model: "bad-model" } }))
      .rejects.toThrow("未完成记忆提取");
    expect(await fsp.readFile(path.join(rb.root, "runtime.json"), "utf8")).toBe(rt0);
    expect(rb.calls.slice(ci).filter((c) => c.command === "launchctl").map((c) => c.args[0])).toEqual([
      "bootout", "print", "print", "print", "print", "bootstrap",
      "bootout", "print", "print", "print", "print", "bootstrap",
    ]);
    await expect(rb.svc.configure({ commandId: "o2", model: { provider: "openai", model: "t", baseUrl: "https://other.test/v1" } }))
      .rejects.toThrow("API Key");
    await expect(rb.svc.configure({ commandId: "s2", model: { provider: "openai", model: "t2", baseUrl: "https://api.example.test/api/v1" } }))
      .resolves.toMatchObject({ phase: "ready" });
    expect((await rb.envOf()).HINDSIGHT_API_LLM_API_KEY).toBe(MOD_K);

    const st = await hsFx({ stuck: true });
    await st.deploy();
    await expect(st.svc.uninstall({ commandId: "st", deleteData: true })).rejects.toThrow("系统服务尚未停止");
    await fsp.access(path.join(st.root, "runtime.json"));

    const rep = await hsFx();
    await expect(rep.svc.deploy({ commandId: "f1", model: { provider: "openai", model: "bad-model" }, apiKey: MOD_K }))
      .rejects.toThrow("未完成记忆提取");
    const oldK = (await rep.envOf()).KULO_HINDSIGHT_ROUTER_API_KEY;
    const fixed = await rep.svc.deploy({ commandId: "r1", model: { provider: "openai", model: "fixed" }, apiKey: "r-" + "0".repeat(30) });
    expect(fixed).toMatchObject({ phase: "ready", routerApiKey: oldK });
    await expect(rep.svc.deploy({ commandId: "u", model: OLLAMA })).rejects.toThrow("已由 Kulo 部署");
  });

  it("handles keep-data reinstall, deletion races, symlinks, bridge/ONNX & startup crashes", async () => {
    const f = await hsFx();
    const d1 = await f.deploy();
    await fsp.mkdir(path.join(f.root, "home", ".pg0"), { recursive: true });
    await fsp.writeFile(path.join(f.root, "home", ".pg0", "d"), "keep");
    await f.svc.uninstall({ commandId: "u1" });
    const ret = await fsp.readFile(path.join(f.root, "runtime.json"), "utf8");
    for (const s of [d1.routerApiKey, d1.workerApiKey, MOD_K]) expect(ret).not.toContain(s);
    const d2 = await f.svc.deploy({ commandId: "re", model: { provider: "openai", model: "test-model" }, apiKey: MOD_K });
    expect([d2.routerApiKey !== d1.routerApiKey, await fsp.readFile(path.join(f.root, "home", ".pg0", "d"), "utf8")])
      .toEqual([true, "keep"]);

    const origRm = fsp.rm;
    const origRead = fsp.readFile;
    vi.spyOn(fsp, "rm").mockImplementationOnce(async (file, o) => {
      if (String(file) === f.root) throw Object.assign(new Error("deny"), { code: "EACCES" });
      return origRm(file, o);
    });
    await expect(f.svc.uninstall({ commandId: "er", deleteData: true })).rejects.toMatchObject({ code: "EACCES" });
    expect(await f.svc.inspect()).toMatchObject({ installed: true, phase: "stopped" });

    for (const abs of [false, true]) {
      const r = await hsFx();
      await r.deploy();
      if (abs) await r.svc.uninstall({ commandId: "k" });
      const ent = deferred();
      const rel = deferred();
      vi.spyOn(fsp, "rm").mockImplementation(async (file, o) => {
        if (String(file) === r.root) {
          await fsp.unlink(path.join(r.root, "manifest.json"));
          ent.resolve();
          await rel.promise;
        }
        return origRm(file, o);
      });
      const u = r.svc.uninstall({ commandId: "d", deleteData: true });
      await ent.promise;
      try {
        expect(await r.svc.inspect()).toMatchObject({ installed: !abs, phase: abs ? "absent" : "stopped" });
      } finally {
        rel.resolve();
      }
      await expect(u).resolves.toMatchObject({ phase: "absent" });
      vi.restoreAllMocks();
    }
    for (const name of ["manifest.json", "runtime.json"]) {
      const r = await hsFx();
      await r.deploy();
      const ent = deferred();
      const rel = deferred();
      let once = true;
      vi.spyOn(fsp, "readFile").mockImplementation((async (...a: Parameters<typeof fsp.readFile>) => {
        if (once && String(a[0]) === path.join(r.root, name)) {
          once = false;
          ent.resolve();
          await rel.promise;
        }
        return origRead(...a);
      }) as typeof fsp.readFile);
      const insp = r.svc.inspect();
      await ent.promise;
      try {
        await r.svc.uninstall({ commandId: "dr", deleteData: true });
      } finally {
        rel.resolve();
      }
      await expect(insp).resolves.toMatchObject({ phase: "absent" });
      vi.restoreAllMocks();
    }

    const unk = await hsFx();
    await fsp.mkdir(unk.root, { recursive: true });
    await fsp.writeFile(path.join(unk.root, "u"), "k");
    await expect(unk.deploy()).rejects.toThrow("不是可识别");
    await fsp.rm(unk.root, { recursive: true });
    const oDir = path.join(unk.dir, "o");
    await fsp.mkdir(oDir);
    await fsp.symlink(oDir, unk.root);
    await expect(unk.deploy()).rejects.toThrow("符号链接");
    expect(unk.calls).toHaveLength(0);

    const br = await hsFx();
    await br.svc.deploy({
      commandId: "br", model: { provider: "kulo", connectionId: "api-vertex", model: "gemini-3.8-flash" },
      embeddings: { provider: "openai", model: "text-embedding-3-large", baseUrl: "https://e.test/v1", dimensions: 1536 },
      reranker: { provider: "siliconflow", model: "BAAI/bge-reranker-v2-m3", baseUrl: "https://sf.test/v1" },
      embeddingsApiKey: "e-" + "0".repeat(20), rerankerApiKey: "r-" + "0".repeat(20),
    });
    expect(await br.envOf()).toMatchObject({
      HINDSIGHT_API_LLM_PROVIDER: "kulo_hindsight.bridge:KuloBridgeLLM", KULO_HINDSIGHT_MODEL_PROVIDER_ID: "api-vertex",
      HINDSIGHT_API_EMBEDDINGS_PROVIDER: "openai", HINDSIGHT_API_RERANKER_PROVIDER: "siliconflow",
    });
    const onx = await br.svc.configure({
      commandId: "ox", model: { provider: "kulo", connectionId: "openai-codex", model: "gpt-5.4" },
      embeddings: { provider: "onnx", model: "BAAI/bge-small-zh-v1.5", dimensions: 512 },
      reranker: { provider: "onnx", model: "BAAI/bge-reranker-v2-m3" },
    });
    expect([onx.embeddings?.model, onx.reranker?.model])
      .toEqual(["Xenova/bge-small-zh-v1.5", "onnx-community/bge-reranker-v2-m3-ONNX"]);
    const e2 = await br.envOf();
    expect(e2).toMatchObject({
      HINDSIGHT_API_EMBEDDINGS_ONNX_POOLING: "cls", HINDSIGHT_API_EMBEDDINGS_ONNX_QUERY_PREFIX: "",
      HINDSIGHT_API_RERANKER_ONNX_MODEL_ID: "onnx-community/bge-reranker-v2-m3-ONNX",
    });
    expect([e2.HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY, e2.HINDSIGHT_API_RERANKER_SILICONFLOW_API_KEY])
      .toEqual([undefined, undefined]);

    await br.svc.configure({
      commandId: "e5", model: OLLAMA, reranker: { provider: "rrf" },
      embeddings: { provider: "onnx", model: "intfloat/multilingual-e5-small", dimensions: 384 },
    });
    expect((await br.envOf()).HINDSIGHT_API_EMBEDDINGS_ONNX_POOLING).toBeUndefined();
    await br.svc.configure({
      commandId: "gc", model: { provider: "kulo", connectionId: "openai-codex", model: "gpt-5.4" },
      embeddings: { provider: "google", model: "gemini-embedding-001" },
      reranker: { provider: "cohere", model: "rerank-multilingual-v3.0" },
      embeddingsApiKey: "g-" + "0".repeat(20), rerankerApiKey: "c-" + "0".repeat(20),
    });
    await br.svc.uninstall({ commandId: "kd", deleteData: false });
    const e4 = await br.envOf();
    expect([e4.HINDSIGHT_API_EMBEDDINGS_GEMINI_API_KEY, e4.HINDSIGHT_API_RERANKER_COHERE_API_KEY])
      .toEqual([undefined, undefined]);

    const cr = await hsFx({ crash: true, limit: 600_000 });
    await expect(cr.svc.deploy({ commandId: "rc", model: OLLAMA, reranker: { provider: "onnx", model: "c/m" } }))
      .rejects.toThrow("缺少 onnx/model.onnx");
    expect([cr.st.now < 10_000, cr.st.reg]).toEqual([true, false]);
    cr.st.crash = false;
    const rcOk = await cr.svc.deploy({ commandId: "rc", model: OLLAMA, reranker: { provider: "onnx", model: "BAAI/bge-reranker-v2-m3" } });
    expect(rcOk).toMatchObject({ phase: "ready" });
    const failLine = "Application startup failed. Exiting.";
    expect(diagnoseHindsightStartupFailure(failLine)).toBeUndefined();
    expect(diagnoseHindsightStartupFailure(`${failLine}\n${failLine}`)).toContain("启动失败并提前退出");
  });
});

type UpstreamFailure = { status: number; path: string; role?: string; method?: string };
type PageEntry = { id: string; name: string; source_query: string; tags: string[]; body: string };

async function mockHsApi(opts: {
  loseFirst?: boolean; scoped?: boolean; privateStatus?: number; policy?: boolean;
  failure?: UpstreamFailure; step6?: boolean; staticRecall?: boolean;
} = {}) {
  type Item = { content: string; tags: string[]; document_id: string };
  const retained = new Map<string, Item>();
  const writes: Array<Record<string, unknown>> = [];
  const reads: Array<Record<string, unknown>> = [];
  const requests: Array<{ path: string; role: string; method: string }> = [];
  const pages = new Map<string, PageEntry>();
  const invalidated: Array<{ memoryId: string; body: Record<string, unknown> }> = [];
  const mentalModels = new Map([
    ["mm-alpha", { id: "mm-alpha", name: "Alpha Model", source_query: "Alpha", content: "Alpha summary", tags: ["project:proj-alpha"] }],
    ["mm-beta", { id: "mm-beta", name: "Beta Model", source_query: "Beta", content: "Beta summary", tags: ["project:proj-beta"] }],
  ]);
  const st = { done: false, lost: false, accepts: true };
  const srv = await createMockHttpServer((req) => {
    const tok = req.headers.authorization?.replace("Bearer ", "");
    const role = !st.accepts ? "anonymous" : tok === ROUTER ? "router" : tok === WORKER ? "worker" : tok === READ_K ? "reader" : "anonymous";
    requests.push({ path: req.pathname, role, method: req.method });
    const f = opts.failure;
    if (f && req.pathname === f.path && (!f.role || role === f.role) && (!f.method || req.method === f.method)) {
      return { status: f.status, body: {} };
    }
    if (role === "anonymous") return { status: 401, body: {} };
    if (req.pathname === "/v1/kulo/access") {
      if (opts.scoped || opts.policy === false) return { status: 404, body: {} };
      return {
        status: 200,
        body: {
          policyVersion: 1, role,
          banks: {
            private: { id: "private-bank", read: role === "router", write: role === "router" },
            shared: { id: "shared-bank", read: true, write: role === "worker" },
          },
        },
      };
    }
    if (req.pathname === "/v1/version") return { status: 200, body: { version: "1.2.1" } };
    const shared = req.pathname.includes("/shared-bank/");
    const sharedPost = shared && req.method === "POST" && !req.pathname.endsWith("/recall") && !req.pathname.endsWith("/reflect");
    if (opts.scoped && !shared && role === "reader") return { status: 403, body: {} };
    if (opts.scoped && shared && role === "router") return { status: 403, body: {} };
    if (opts.scoped && sharedPost && role === "reader") return { status: 403, body: {} };
    if (!shared && role === "worker") return { status: opts.privateStatus ?? 403, body: {} };
    if (!shared && role !== "router") return { status: 403, body: {} };
    if (sharedPost && role !== "worker") return { status: 403, body: {} };
    if (req.pathname.endsWith("/documents")) return { status: 200, body: { items: [] } };
    const b = req.text ? req.json<Record<string, unknown>>() : {};
    if (req.pathname.endsWith("/memories/recall")) {
      reads.push(b);
      if (opts.step6) {
        return {
          status: 200,
          body: {
            results: [{ id: "m-1", text: "windowed fact", type: "world", document_id: "d-1", tags: b.tags ?? [], chunk_id: "c-1" }],
            chunks: { "c-1": { text: "verbatim source chunk" } },
          },
        };
      }
      if (opts.staticRecall) {
        return { status: 200, body: { results: [{ text: role === "router" ? "private-canary" : "shared-fact" }] } };
      }
      const tags = (b.tags ?? []) as string[];
      const results = [...retained.values()]
        .filter((x) => tags.every((t) => x.tags.includes(t)))
        .map((x) => ({ id: x.document_id, document_id: x.document_id, text: x.content, tags: x.tags, type: "experience" }));
      return { status: 200, body: { results } };
    }
    if (req.pathname.endsWith("/memories") && req.method === "POST") {
      if (opts.staticRecall && !opts.step6) return { status: 404, body: {} };
      writes.push(b);
      const id = String(b.operation_id);
      if (Array.isArray(b.items) && !retained.has(id)) retained.set(id, (b.items as Item[])[0]!);
      if (opts.loseFirst && !st.lost) {
        st.lost = true;
        req.raw.socket.destroy();
        return undefined;
      }
      return { status: 202, body: { operation_id: id, async: true, success: true, bank_id: "shared-bank", items_count: 1 } };
    }
    if (req.pathname.includes("/operations/")) {
      return { status: 200, body: { operation_id: req.pathname.split("/").at(-1), status: st.done ? "completed" : "processing" } };
    }
    if (!opts.step6) return { status: 404, body: {} };
    const tail = decodeURIComponent(req.pathname.split("/").at(-1)!);
    if (/\/private-bank\/memories\/[^/]+$/.test(req.pathname) && req.method === "PATCH") {
      invalidated.push({ memoryId: tail, body: b });
      return { id: tail, state: b.state };
    }
    if (req.pathname.endsWith("/pages") && req.method === "POST") {
      const id = `page-${pages.size + 1}`;
      const entry: PageEntry = {
        id, name: String(b.name), source_query: String(b.source_query),
        tags: Array.isArray(b.tags) ? (b.tags as string[]) : [], body: `Synthesized ${String(b.name)}`,
      };
      pages.set(id, entry);
      return { status: 201, body: entry };
    }
    if (/\/pages\/nodes\/[^/]+$/.test(req.pathname) && req.method === "PATCH") {
      const existing = pages.get(tail);
      if (!existing) return { status: 404, body: {} };
      if (typeof b.name === "string") existing.name = b.name;
      if (Array.isArray(b.tags)) existing.tags = b.tags as string[];
      return { status: 200, body: existing };
    }
    if (/\/pages\/[^/]+$/.test(req.pathname) && req.method === "GET" && !req.pathname.endsWith("/pages/tree") && !req.pathname.endsWith("/pages/search")) {
      const existing = pages.get(tail);
      return existing ? { status: 200, body: existing } : { status: 404, body: {} };
    }
    if (req.pathname.endsWith("/mental-models") && req.method === "GET") return { items: [...mentalModels.values()] };
    if (req.pathname.endsWith("/mental-models") && req.method === "POST") {
      return { status: 201, body: { id: "mm-priv-1", name: b.name, source_query: b.source_query } };
    }
    if (/\/mental-models\/[^/]+$/.test(req.pathname) && req.method === "GET") {
      return mentalModels.get(tail) ?? { status: 404, body: {} };
    }
    return { status: 404, body: {} };
  });
  const config = makeHindsightConfig(srv.url, { routerApiKey: ROUTER, workerApiKey: WORKER });
  return { srv, endpoint: srv.origin, config, writes, reads, retained, st, requests, pages, invalidated };
}

async function lifeApp(config: HindsightMemoryConfig, storage: Storage = new MemoryStorage()) {
  const sc = createScriptedModels({ modelId: "m" });
  let h!: Harness;
  const mem = createMemoryLifecycleExtension({ getHarness: () => h, getMemoryConfig: () => config });
  const wrk = createWorkerExtension({ getIdentityDir: () => "/nonexistent", getMemoryConfig: () => config });
  const reg = createRegistry();
  reg.install(wrk);
  reg.install(mem);
  h = await Harness.open(storage, { models: sc.models, registry: reg }, BG);
  registerCleanup(() => h.close(BG));
  const conv = async (id: string, projectId = "project-a") => {
    const c = await h.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "openai", modelId: "m" }, thinkingLevel: "off", extensions: [wrk, mem] },
    }, BG);
    await h.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets[id] = {
        id, commandId: id, title: "t", goal: "g", scope: "s", status: "running",
        role: "checker", readOnly: true, envId: "local", workspaceDir: "/t",
        workerConversationId: Number(c.id), runEpoch: 1, createdAt: 1, updatedAt: 1, projectId,
      } satisfies TicketRecord;
      st.conversationToTicket[String(c.id)] = id;
    }, BG);
    return c;
  };
  const send = async (c: Awaited<ReturnType<typeof conv>>, content: string) => {
    await c.submit({ type: "input", content }, BG);
    await c.waitForIdle(BG);
  };
  const status = async () => Object.values((await h.snapshot(MemoryLifecycleDoc, BG))!.worklogs)[0]?.status;
  return { h, sc, conv, send, status };
}

describe("Worker shared memory lifecycle & wire prefix", () => {
  it("retains reports, recalls monotonically, isolates banks, replays lost ops & resumes SQLite", async () => {
    const api = await mockHsApi();
    const app = await lifeApp(api.config);
    app.sc.setHandlers({ respond: () => toolTurn("kulo_report", { state: "ready", summary: "中文检索需要多语模型。", deliverable: "ok" }) });
    await app.send(await app.conv("A"), "验证");
    await waitFor(() => api.writes.length === 1);
    expect(await app.status()).toBe("pending");
    type WriteItem = { tags: string[]; metadata: Record<string, string>; observation_scopes: string[][] };
    const it0 = (api.writes[0] as { items: WriteItem[] }).items[0]!;
    expect(it0.tags).toEqual(expect.arrayContaining(["project:project-a", "ticket:A", "role:checker"]));
    expect([it0.observation_scopes, it0.metadata.actor]).toEqual([[["project:project-a"]], "worker"]);
    api.st.done = true;
    await waitFor(async () => (await app.status()) === "completed");

    const reqs: TranscriptContext[] = [];
    app.sc.setHandlers({
      respond: (ctx) => {
        reqs.push(structuredClone(ctx));
        return textTurn("采用多语模型。");
      },
    });
    const b = await app.conv("B");
    await app.send(b, "复用");
    await app.send(b, "继续");
    expect([api.reads.length, JSON.stringify(reqs[0]).includes("中文检索需要多语模型")]).toEqual([2, true]);
    expect(reqs[1]!.messages.slice(0, reqs[0]!.messages.length)).toEqual(reqs[0]!.messages);
    expect(JSON.stringify(reqs[0]!.messages.filter((m) => m.role === "system"))).not.toContain("中文检索");
    const memEntries = (await b.entries({}, 50, undefined, BG)).items.filter((e) => e.kind === MemoryContextEntry.kind);
    expect(memEntries).toHaveLength(1);

    type HsCaller = Parameters<typeof executeHindsightTool>[0]["caller"];
    const callHs = (caller: HsCaller, bank: "private" | "shared", toolName: string, args: Record<string, unknown>, cfg = api.config) =>
      executeHindsightTool({ config: cfg, caller, bank, toolName, args });
    const other = await callHs(
      { role: "worker", conversationId: "o", ticketId: "C", projectId: "project-b" },
      "shared", "hindsight_recall", { query: "中文", scope: "global" },
    );
    expect([JSON.parse(other.text).results, api.reads.at(-1)?.tags, "include" in api.reads[0]!])
      .toEqual([[], ["project:project-b"], false]);

    const wA = { role: "worker" as const, conversationId: "wa", ticketId: "A", projectId: "project-a", sourceId: "sa" };
    const r0 = api.reads.length;
    const w0 = api.writes.length;
    const cross = await callHs(wA, "shared", "hindsight_recall", { query: "s", tags: ["project:project-b"] });
    expect(JSON.parse(cross.text).code).toBe("FORBIDDEN");
    expect([api.reads.length, memoryDocumentId(wA, "same") !== memoryDocumentId({ ...wA, ticketId: "B", sourceId: "sb" }, "same")])
      .toEqual([r0, true]);
    expect((await callHs(wA, "private", "hindsight_recall", { query: "p" })).isError).toBe(true);
    const rIng = await callHs({ role: "router", conversationId: "root" }, "shared", "hindsight_ingest_document", { title: "p", content: "p" });
    expect(rIng.isError).toBe(true);
    const initE = await callHs(wA, "shared", "hindsight_capture_initiative", { title: "计划", summary: "s" });
    expect([initE.isError, initE.text.includes('"page_id"'), api.writes.length]).toEqual([true, false, w0]);

    const lost = await mockHsApi({ loseFirst: true });
    lost.st.done = true;
    const la = await lifeApp(lost.config);
    la.sc.setHandlers({ respond: () => toolTurn("kulo_report", { state: "ready", summary: "重放" }) });
    await la.send(await la.conv("A"), "go");
    await waitFor(() => lost.writes.length === 2);
    expect([lost.writes[0]!.operation_id === lost.writes[1]!.operation_id, lost.retained.size]).toEqual([true, 1]);
    await waitFor(async () => (await la.status()) === "completed");

    const file = path.join(useTempDir("kulo-rec-"), "s.sqlite");
    const rec = await mockHsApi();
    const a1 = await lifeApp(rec.config, await openNodeSqliteStorage(file));
    a1.sc.setHandlers({ respond: () => toolTurn("kulo_report", { state: "ready", summary: "重启前" }) });
    await a1.send(await a1.conv("A"), "go");
    await waitFor(async () => (await a1.status()) === "pending");
    await a1.h.close(BG);
    rec.st.done = true;
    const a2 = await lifeApp(rec.config, await openNodeSqliteStorage(file));
    a2.h.resume();
    await waitFor(async () => (await a2.status()) === "completed");
    expect([rec.writes.length, rec.retained.size]).toEqual([1, 1]);

    const sc = await mockHsApi({ scoped: true });
    const priv = { ...sc.config, accessMode: "private-only" as const, workerApiKey: undefined };
    expect(await probeHindsightConnection(priv)).toMatchObject({ healthy: true, privateBankOk: true, sharedBankOk: false });
    const pForb = await callHs({ role: "worker", conversationId: "w", ticketId: "A" }, "shared", "hindsight_recall", { query: "p" }, priv);
    expect(JSON.parse(pForb.text).code).toBe("FORBIDDEN");
    const scoped = { ...sc.config, accessMode: "scoped" as const, sharedReadApiKey: READ_K };
    expect(await probeHindsightConnection(scoped)).toMatchObject({ healthy: true, isolationVerified: true });
    expect(await probeHindsightConnection({ ...scoped, sharedReadApiKey: WORKER })).toMatchObject({ healthy: false });

    const model = {
      id: "p", name: "p", api: "openai-completions" as const, provider: "p",
      baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024,
    };
    const compat = { supportsDeveloperRole: false, supportsMidConvoSystemMessages: false };
    const m1: TranscriptContext = {
      messages: [
        { role: "system", content: "R", timestamp: 0 },
        { role: "user", content: "Q", timestamp: 1 },
        { role: "user", content: "E", timestamp: 2 },
      ],
    };
    const m2: TranscriptContext = { messages: [...m1.messages, textTurn("A"), { role: "user", content: "N", timestamp: 3 }] };
    const w1 = convertMessages(model, m1, compat, {});
    expect(convertMessages(model, m2, compat, {}).slice(0, w1.length)).toEqual(w1);
  });
});

async function svcFx(opts: {
  unhealthy?: boolean;
  hold?: Promise<void>;
  resolveKey?: boolean;
  failFirst?: boolean;
  memory?: Partial<HindsightMemoryConfig>;
  validateMemory?: (v: HindsightMemoryConfig) => void;
  beforeApplied?: (v: KuloDurableSettings) => Promise<void>;
} = {}) {
  const vals = new Map<string, Credential>();
  const credentials: CredentialStore = {
    read: async (id) => vals.get(id),
    delete: async (id) => {
      vals.delete(id);
    },
    modify: async (id, fn) => {
      const v = await fn(vals.get(id));
      if (v === undefined) vals.delete(id);
      else vals.set(id, v);
    },
  };
  let svc!: KuloMemoryService;
  const ext = createMemoryServiceExtension(() => svc);
  const reg = createRegistry();
  reg.install(ext);
  const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: reg }, BG);
  registerCleanup(() => h.close(BG));
  await h.root(BG);
  const box = {
    st: await h.commit(async (tx) => {
      const d = await tx.doc(KuloSettingsDoc);
      hydrateSettingsFromConfig(d, resolveHubConfig({ memory: { enabled: false, ...opts.memory } }));
      return JSON.parse(JSON.stringify(d)) as KuloDurableSettings;
    }, BG),
  };
  let inst = false;
  let tries = 0;
  const local: LocalMemoryExecutor = {
    inspect: async () => ({
      ...L_ABS,
      installed: inst,
      running: inst,
      ...(inst ? { endpoint: L_RES.endpoint, model: { provider: "openai" as const, model: "ex" } } : {}),
    }),
    deploy: vi.fn(async (inp) => {
      await inp.onProgress?.("安装");
      await opts.hold;
      expect(inp.apiKey).toBe(MOD_K);
      if (opts.failFirst && tries++ === 0) throw new Error("transient");
      inst = true;
      return L_RES;
    }),
    configure: vi.fn(async () => L_RES),
    uninstall: vi.fn(async () => {
      inst = false;
      return L_ABS;
    }),
  };
  const probe = vi.fn(async (_c: HindsightMemoryConfig) => ({ ...PROBE_OK, healthy: !opts.unhealthy }));
  svc = new KuloMemoryService({
    harness: h, operationTask: ext.operationTask, local, credentials,
    settings: () => toPublicSettingsView(box.st, "/id"), memory: () => box.st.memory,
    applied: async (next) => {
      if (opts.beforeApplied) await opts.beforeApplied(next);
      box.st = next;
    },
    resolveModelCredential: async () => (opts.resolveKey ? MOD_K : undefined),
    probe, validateMemory: opts.validateMemory,
  });
  const req = (commandId = "d1", over: Partial<MemoryServicePrepareRequest> = {}): MemoryServicePrepareRequest => ({
    commandId, clientId: "a", expectedRevision: box.st.revisions.memory, operation: "deploy",
    model: { provider: "openai", model: "ex", ...(opts.resolveKey ? { connectionId: "api" } : {}) }, ...over,
  });
  const upd = (patch: Partial<MemoryConnectionUpdateRequest> = {}, dry = false) => svc.updateConnection({
    expectedRevision: box.st.revisions.memory, enabled: true, routerApiKey: ROUTER,
    connection: { endpoint: MEM_URL, accessMode: "private-only", banks: BANKS }, ...patch,
  }, dry);
  const settle = async () => {
    const d = await h.snapshot(MemoryServiceDoc, BG);
    const ids = Object.values(d?.jobs ?? []).flatMap((j) => (j.taskId === undefined ? [] : [j.taskId as TaskId]));
    await Promise.all(ids.map((id) => h.waitForTask(id, BG)));
  };
  const decide = async (id = "d1", d: "confirm" | "reject" = "confirm", cl = "a") => {
    const res = await svc.decide(id, cl, d);
    await settle();
    return res;
  };
  const runJob = async (r: MemoryServicePrepareRequest) => {
    await svc.prepare(r);
    await decide(r.commandId, "confirm", r.clientId);
  };
  return { svc, h, local, vals, box, req, upd, settle, decide, runJob, probe };
}

describe("KuloMemoryService direct connection, custody & HTTP management", () => {
  it("normalizes URLs, retains same-origin config, clears mode keys & enforces CAS/busy/validation", async () => {
    const f = await svcFx();
    const s = await f.upd({
      connection: {
        endpoint: " HTTPS://MEMORY.EXAMPLE.TEST:443/api/ ",
        endpoints: ["https://MEMORY.EXAMPLE.TEST:443/bak/"], accessMode: "private-only", banks: BANKS,
      },
    });
    expect(s.settings.blocks.memory.value).toMatchObject({ endpoint: `${MEM_URL}/api`, endpoints: [`${MEM_URL}/bak`] });

    f.probe.mockResolvedValueOnce({ ...PROBE_OK, healthy: false });
    await expect(f.upd()).rejects.toMatchObject({ status: 409, code: "memory_probe_failed" });
    f.probe.mockRejectedValueOnce(new Error(`err ${ROUTER}`));
    await expect(f.upd({}, true)).rejects.toMatchObject({ status: 409, message: "连接检查未完成，原设置已保留。" });
    const dis = await f.upd({ enabled: false, routerApiKey: "", connection: { endpoint: "", accessMode: "kulo", banks: BANKS } });
    expect([dis.settings.blocks.memory.value.endpoint, dis.probe]).toEqual(["http://127.0.0.1:8888", undefined]);

    stubEnv({ KULO_CR: ROUTER });
    const cr = await svcFx({
      memory: {
        enabled: true, accessMode: "private-only", endpoint: "https://old.test",
        routerApiKey: ROUTER, routerApiKeyEnv: "KULO_CR",
      },
    });
    await expect(cr.upd({ routerApiKey: "" })).rejects.toMatchObject({ status: 400, message: "服务地址已变更，请重新填写密钥。" });
    await cr.upd({ enabled: false, routerApiKey: "" });
    expect([cr.box.st.memory.routerApiKey, cr.box.st.memory.routerApiKeyDisabled]).toEqual([undefined, true]);

    const same = await svcFx({
      memory: {
        enabled: true, accessMode: "scoped", endpoint: `${MEM_URL}/old`, endpoints: [`${MEM_URL}/b`],
        routerApiKey: ROUTER, workerApiKey: WORKER, sharedReadApiKey: READ_K, caCertPem: "ca",
        authFile: "/priv", routerApiKeyEnv: "RE", sharedReadApiKeyEnv: "SE", autoAttachTopLevelRouters: false,
      },
    });
    const kept = await same.upd({
      connection: { endpoint: `${MEM_URL}/new`, accessMode: "scoped", banks: BANKS },
      routerApiKey: "", workerApiKey: "", sharedReadApiKey: "",
    });
    expect(same.probe.mock.calls[0]![0]).toMatchObject({
      routerApiKey: ROUTER, workerApiKey: WORKER, sharedReadApiKey: READ_K,
      caCertPem: "ca", endpoints: [`${MEM_URL}/b`], authFile: "/priv",
    });
    for (const k of [ROUTER, WORKER, READ_K]) expect(JSON.stringify(kept)).not.toContain(k);

    const fresh = await svcFx();
    const cur = { endpoint: fresh.box.st.memory.endpoint, accessMode: "private-only" as const, banks: BANKS };
    await expect(fresh.upd({ routerApiKey: "", connection: cur }))
      .rejects.toMatchObject({ status: 400, message: "启用长期记忆前，请填写密钥。" });
    await expect(fresh.upd({ routerApiKey: "", connection: { ...cur, accessMode: "kulo" } }))
      .rejects.toMatchObject({ status: 400, message: "启用长期记忆前，请填写密钥和公开目录密钥。" });
    for (const mode of ["kulo", "private-only"] as const) {
      const m = await svcFx({
        memory: {
          enabled: false, accessMode: "scoped", endpoint: MEM_URL,
          routerApiKey: ROUTER, workerApiKey: WORKER, sharedReadApiKey: READ_K,
        },
      });
      const r = await m.upd({ enabled: false, connection: { endpoint: MEM_URL, accessMode: mode, banks: BANKS } });
      const b = r.settings.blocks.memory;
      expect([m.box.st.memory.sharedReadApiKeyDisabled, b.hasWorkerApiKey, b.hasSharedReadApiKey])
        .toEqual([true, mode === "kulo", false]);
    }

    const v = await svcFx({
      validateMemory: () => {
        throw new SettingsUpdateError(400, "记忆身份不能复用管理身份。");
      },
    });
    await expect(v.upd()).rejects.toMatchObject({ status: 400, message: "记忆身份不能复用管理身份。" });

    const g = deferred();
    fresh.probe.mockImplementationOnce(async () => {
      await g.promise;
      return PROBE_OK;
    });
    const pend = fresh.upd();
    await waitFor(() => fresh.probe.mock.calls.length === 1);
    fresh.box.st = await fresh.h.commit(async (tx) => {
      const d = await tx.doc(KuloSettingsDoc);
      applySettingsBlockUpdate(d, "memory", d.revisions.memory, { ...d.memory, banks: { private: "np", shared: "ns" }, enabled: false });
      return JSON.parse(JSON.stringify(d)) as KuloDurableSettings;
    }, BG);
    g.resolve();
    await expect(pend).rejects.toMatchObject({ status: 409 });

    const busy = deferred();
    const b = await svcFx({ hold: busy.promise, resolveKey: true });
    await b.svc.prepare(b.req());
    await b.svc.decide("d1", "a", "confirm");
    try {
      await waitFor(() => vi.mocked(b.local.deploy).mock.calls.length === 1);
      await expect(b.upd()).rejects.toMatchObject({ status: 409, code: "memory_service_busy" });
    } finally {
      busy.resolve();
    }
    await b.settle();

    const bads = [
      { enabled: "true" }, { expectedRevision: "1" }, { routerApiKey: null }, { clearWorkerApiKey: "true" },
      { caCertPem: 123 }, { secret: ROUTER },
      { connection: { endpoint: MEM_URL, accessMode: "private-only", banks: { ...BANKS, token: ROUTER } } },
      { connection: { endpoint: MEM_URL, accessMode: "private-only", banks: BANKS, endpoints: [false] } },
    ];
    for (const p of bads) {
      let err: unknown;
      try {
        await fresh.upd(p as never);
      } catch (e) {
        err = e;
      }
      expect([(err as { status?: number })?.status, String(err).includes(ROUTER)]).toEqual([400, false]);
    }
  });

  it("enforces secret custody, errors, retries, manifest recovery, provider=kulo & superseding", async () => {
    const hold = deferred();
    const f = await svcFx({ hold: hold.promise });
    let snap = await f.svc.prepare(f.req());
    await expect(f.svc.decide("d1", "a", "confirm")).rejects.toThrow("完成配置输入");
    await expect(f.svc.submitInput(snap.inputs[0]!.id, "b", { secret: MOD_K })).rejects.toThrow("保密输入");
    snap = await f.svc.submitInput(snap.inputs[0]!.id, "a", { secret: MOD_K });
    expect(JSON.stringify(await f.h.snapshot(MemoryServiceDoc, BG))).not.toContain(MOD_K);
    await expect(f.svc.decide("d1", "b", "confirm")).rejects.toThrow("发起操作");
    try {
      await f.svc.decide("d1", "a", "confirm");
      await waitFor(() => vi.mocked(f.local.deploy).mock.calls.length === 1);
      expect([(await f.svc.decide("d1", "a", "reject")).jobs[0]!.status, f.vals.size]).toEqual(["running", 1]);
    } finally {
      hold.resolve();
    }
    await f.settle();
    await f.decide("d1");
    expect([vi.mocked(f.local.deploy).mock.calls.length, f.vals.size, (await f.svc.snapshot()).jobs.length]).toEqual([1, 0, 0]);
    await f.runJob(f.req("dc", { operation: "disconnect", model: undefined }));
    expect([f.box.st.memory.enabled, f.box.st.memory.routerApiKeyDisabled]).toEqual([false, true]);

    const r = await svcFx({ failFirst: true, resolveKey: true });
    await expect(
      r.svc.prepare({ ...r.req(), model: { provider: "openai", model: "t", apiKey: MOD_K } } as never),
    ).rejects.toThrow("保密输入");
    await r.svc.prepare(r.req());
    await expect(r.svc.prepare({ ...r.req(), deleteData: true })).rejects.toThrow("操作标识");
    await r.decide("d1");
    expect((await r.svc.snapshot("a")).jobs[0]!.status).toBe("failed");
    vi.mocked(r.local.deploy).mockRejectedValueOnce(new HindsightServiceError("仅支持 macOS 和 Linux。"));
    await r.decide("d1");
    expect((await r.svc.snapshot("a")).jobs[0]!.error).toBe("仅支持 macOS 和 Linux。");
    vi.mocked(r.local.deploy).mockRejectedValueOnce(new Error(`stderr ${MOD_K}`));
    await r.decide("d1");
    const ev = await r.svc.snapshot("a");
    expect([ev.jobs[0]!.error, JSON.stringify(ev).includes(MOD_K)]).toEqual(["服务操作未完成，请检查本机服务后重试。", false]);
    r.probe.mockResolvedValueOnce({ ...PROBE_OK, healthy: false });
    await r.decide("d1");
    expect([(await r.svc.snapshot("a")).jobs[0]!.status, r.box.st.memory.enabled]).toEqual(["failed", false]);
    await r.decide("d1");
    expect(vi.mocked(r.local.deploy).mock.calls.slice(0, 2).map(([x]) => x.commandId)).toEqual(["d1", "d1"]);
    await r.runJob(r.req("u1", { operation: "uninstall", model: undefined }));
    expect(r.local.uninstall).toHaveBeenCalledWith(expect.objectContaining({ commandId: "u1", deleteData: undefined }));

    await r.svc.prepare(r.req("stale"));
    await r.h.commit(async (tx) => {
      const d = await tx.doc(KuloSettingsDoc);
      applySettingsBlockUpdate(d, "memory", d.revisions.memory, { ...d.memory, enabled: false });
      r.box.st = JSON.parse(JSON.stringify(d)) as KuloDurableSettings;
    }, BG);
    await expect(r.svc.decide("stale", "a", "confirm")).rejects.toThrow("已更新");

    const c3 = await svcFx();
    const th = await c3.svc.prepare(c3.req("c3", {
      operation: "connect", model: undefined, connection: { endpoint: MEM_URL, accessMode: "scoped", banks: BANKS },
    }));
    await c3.svc.submitInput(th.inputs[0]!.id, "a", { secret: ROUTER });
    await c3.svc.submitInput(th.inputs[1]!.id, "a", { cancel: true });
    expect([th.inputs.length, c3.vals.size, (await c3.svc.snapshot("a")).jobs[0]!.status]).toEqual([3, 0, "rejected"]);

    for (const replace of [false, true]) {
      const g = deferred();
      let app = false;
      const m = await svcFx({
        resolveKey: true,
        beforeApplied: replace ? undefined : async (n) => {
          if (!n.memory.routerApiKeyDisabled || !n.memory.workerApiKeyDisabled) return;
          app = true;
          await g.promise;
        },
      });
      await m.runJob(m.req());
      let rm = false;
      vi.spyOn(m.local, "inspect").mockImplementation(async () => ({
        ...L_ABS, installed: !rm, running: !rm, endpoint: rm ? "http://127.0.0.1:8888" : L_RES.endpoint,
      }));
      vi.mocked(m.local.uninstall).mockImplementation(async () => {
        if (!rm) {
          rm = true;
          throw new Error("int");
        }
        return L_ABS;
      });
      await m.runJob(m.req("dn", { operation: "uninstall", deleteData: true, model: undefined }));
      if (replace) {
        await m.upd();
        await expect(m.svc.decide("dn", "a", "confirm")).rejects.toMatchObject({ code: "memory_revision_conflict" });
      } else {
        await m.svc.decide("dn", "a", "confirm");
        try {
          await waitFor(() => app);
          expect(Boolean(m.box.st.memory.routerApiKey)).toBe(true);
          const j = deferred();
          const ow = m.h.waitForTask.bind(m.h);
          vi.spyOn(m.h, "waitForTask").mockImplementation((id, c) => {
            j.resolve();
            return ow(id, c);
          });
          const sP = m.settle();
          expect(await Promise.race([sP.then(() => "done"), j.promise.then(() => "join")])).toBe("join");
          g.resolve();
          await sP;
          expect(m.box.st.memory.workerApiKeyDisabled).toBe(true);
        } finally {
          g.resolve();
        }
      }
      vi.restoreAllMocks();
    }

    const k = await svcFx();
    await expect(k.svc.prepare(k.req("bp", { model: { provider: "google-vertex" as never, model: "g" } })))
      .rejects.toMatchObject({ status: 400, code: "invalid_memory_model", message: expect.stringContaining("不支持的理解模型供应商") });
    vi.mocked(k.local.deploy).mockImplementationOnce(async (inp) => {
      expect([inp.apiKey, inp.embeddingsApiKey, inp.rerankerApiKey]).toEqual([undefined, "e123", "r123"]);
      return L_RES;
    });
    const kp = await k.svc.prepare(k.req("kf", {
      model: { provider: "kulo", connectionId: "api-vertex", model: "gemini-3.8-flash" },
      embeddings: { provider: "openai", model: "text-embedding-3-small" },
      reranker: { provider: "siliconflow", model: "BAAI/bge-reranker-v2-m3" },
    }));
    const ki = kp.inputs.filter((i) => i.jobId === "kf");
    expect(ki.map((i) => i.field).sort()).toEqual(["embeddingsApiKey", "rerankerApiKey"]);
    await k.svc.submitInput(ki.find((i) => i.field === "embeddingsApiKey")!.id, "a", { secret: "e123" });
    await k.svc.submitInput(ki.find((i) => i.field === "rerankerApiKey")!.id, "a", { secret: "r123" });
    await k.decide("kf");
    expect([vi.mocked(k.local.deploy).mock.calls.length, k.vals.size]).toEqual([1, 0]);

    const s = await svcFx();
    const j1 = await s.svc.prepare(s.req("d1"));
    await s.svc.submitInput(j1.inputs[0]!.id, "a", { secret: MOD_K });
    await s.svc.prepare(s.req("db", { clientId: "b" }));
    const j2 = await s.svc.prepare(s.req("d2", {
      model: OLLAMA, embeddings: { provider: "onnx", model: "BAAI/bge-small-zh-v1.5", dimensions: 512 },
      reranker: { provider: "onnx", model: "BAAI/bge-reranker-v2-m3" },
    }));
    expect([j2.jobs.find((j) => j.id === "d1")?.status, j2.jobs.find((j) => j.id === "d2")?.reranker?.model, s.vals.size])
      .toEqual(["rejected", "onnx-community/bge-reranker-v2-m3-ONNX", 0]);
    expect((await s.svc.snapshot("b")).jobs.find((j) => j.id === "db")?.status).toBe("awaiting-input");
    vi.mocked(s.local.deploy).mockRejectedValueOnce(new HindsightServiceError("无 uv"));
    await s.decide("d2");
    expect((await s.svc.decide("d2", "a", "reject")).jobs.find((j) => j.id === "d2")?.error).toBeUndefined();
    vi.spyOn(s.local, "inspect").mockResolvedValue({ ...L_ABS, phase: "failed" });
    await expect(s.svc.prepare(s.req("cf", { operation: "configure", model: OLLAMA })))
      .rejects.toMatchObject({ status: 409, code: "memory_not_managed" });
    const uf = await s.svc.prepare(s.req("uf", { operation: "uninstall", deleteData: false, model: undefined }));
    expect(uf.jobs.find((j) => j.id === "uf")?.status).toBe("awaiting-confirmation");
  });

  it("enforces HTTP auth, unsafe URL/origin/admin-token guards & prepare/direct flows", async () => {
    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : exists(p)));
    stubEnv({
      KULO_MODEL: "", KULO_API_KEY: "", OPENAI_API_KEY: "",
      KULO_HINDSIGHT_API_KEY: "", KULO_HINDSIGHT_ROUTER_API_KEY: "",
    });
    const f = await createHubFixture({
      http: true, prefix: "kulo-mh-", modelId: "mh",
      config: { envTokens: { node: NODE_T }, workerEnvIds: ["node"], enableLocalEnv: false, model: { apiKey: "" } },
    });
    const api = f.api!;
    const pth = (s = "") => `/api/memory/service${s}`;
    const post = <T = unknown>(s: string, body: unknown, token?: string) =>
      api.post<T>(pth(s), body, token ? { token } : {});
    const routes: Array<[string, unknown?]> = [
      [""], ["/prepare", {}], ["/inputs/t", { clientId: "c" }],
      ["/jobs/t/decision", { clientId: "c", decision: "confirm" }],
      ["/enabled", { enabled: true, expectedRevision: 1 }], ["/connection", {}], ["/connection/probe", {}],
    ];
    for (const [r, b] of routes) {
      expect((b === undefined ? await api.get(pth(r), { token: NODE_T }) : await post(r, b, NODE_T)).status).toBe(401);
    }
    expect((await api.get<MemoryServiceSnapshot>(pth())).data).toMatchObject({ installed: false, jobs: [], inputs: [] });

    const before = f.hub.getSettingsView();
    const rev = before.blocks.memory.revision;
    const emb = "emb-url-val";
    const urls = [
      `https://${emb}@m.t`, `https://u:${emb}@m.t`, `https://:${emb}@m.t`,
      `https://m.t?t=${emb}`, `https://m.t#${emb}`, `javascript:${emb}`, `file:///${emb}`, `ftp://m.t/${emb}`,
    ];
    for (const ep of urls) {
      for (const alt of [false, true]) {
        const connection = { endpoint: alt ? "https://m.t" : ep, ...(alt ? { endpoints: [ep] } : {}), accessMode: "private-only", banks: BANKS };
        for (const r of ["/connection", "/connection/probe"]) {
          for (const enabled of [false, true]) {
            const res = await post(r, { expectedRevision: rev, enabled, connection, routerApiKey: ROUTER });
            expect([res.status, res.text.includes(emb), res.text.includes(ROUTER)]).toEqual([400, false, false]);
          }
        }
      }
    }
    expect(f.hub.getSettingsView()).toEqual(before);

    const up = await mockHsApi({ scoped: true });
    const conn = { endpoint: up.srv.url, accessMode: "private-only", banks: { private: "private-bank", shared: "shared-bank" } };
    const prep = await post<MemoryServiceSnapshot>("/prepare", {
      commandId: "cs", clientId: "a", expectedRevision: rev, operation: "connect", connection: conn,
    });
    const inp = prep.data.inputs[0]!;
    expect((await post(`/inputs/${inp.id}`, { clientId: "b", secret: ROUTER })).status).toBe(403);
    const sup = await post(`/inputs/${inp.id}`, { clientId: "a", secret: ROUTER });
    expect([sup.status, sup.text.includes(ROUTER)]).toEqual([200, false]);
    await post("/jobs/cs/decision", { clientId: "a", decision: "confirm" });
    const done = await waitFor(async () => {
      const s = (await api.get<MemoryServiceSnapshot>(pth("?clientId=a"))).data;
      return s.jobs[0]?.status === "succeeded" ? s : false;
    });
    expect(done.connection).toMatchObject({ enabled: true, endpoint: up.srv.url });
    expect(done.jobs[0]!.probe).toMatchObject({ healthy: true, sharedBankOk: false, isolationVerified: false });
    expect(JSON.stringify(done)).not.toContain(ROUTER);

    const p2 = await post<MemoryServiceSnapshot>("/enabled", { enabled: false, expectedRevision: done.revision });
    up.st.accepts = false;
    expect((await post("/enabled", { enabled: true, expectedRevision: p2.data.revision })).status).toBe(409);
    up.st.accepts = true;
    const en = await post<MemoryServiceSnapshot>("/enabled", { enabled: true, expectedRevision: p2.data.revision });
    expect([p2.data.connection.enabled, en.data.connection.enabled]).toEqual([false, true]);

    const rn = en.data.revision;
    type ProbeResp = {
      probe: { healthy: boolean };
      settings: { blocks: { memory: { revision: number } } };
    };
    const pr = await post<ProbeResp>("/connection/probe", {
      expectedRevision: rn, enabled: false, connection: conn, routerApiKey: "",
    });
    expect([pr.status, pr.data.probe.healthy, pr.data.settings.blocks.memory.revision]).toEqual([200, true, rn]);
    expect((await post("/connection", { expectedRevision: rev, enabled: true, connection: conn, routerApiKey: "" })).status).toBe(409);
    const r0 = up.srv.requests.length;
    const other = { ...conn, endpoint: "https://other.test" };
    expect((await post("/connection", { expectedRevision: rn, enabled: true, connection: other, routerApiKey: "" })).status).toBe(400);
    expect((await post("/connection", { expectedRevision: rn, enabled: true, connection: other, routerApiKey: HUB_TEST_ADMIN_TOKEN })).status).toBe(400);
    expect(up.srv.requests).toHaveLength(r0);
  });
});

const WORKER_CALLER = { role: "worker" as const, conversationId: "worker", ticketId: "T-1" };
const ROUTER_CALLER = { role: "router" as const, conversationId: "root" };
const secMem = (patch: Partial<HindsightMemoryConfig> = {}): HindsightMemoryConfig => makeHindsightConfig("http://127.0.0.1:9", {
  routerApiKey: ROUTER, workerApiKey: WORKER,
  routerApiKeyEnv: "KULO_MEMORY_TEST_ROUTER", workerApiKeyEnv: "KULO_MEMORY_TEST_WORKER", ...patch,
});
const secSettings = (value = secMem()): KuloDurableSettings => ({
  initialized: true, rolesMigratedV2: true, rolesMigratedV3: true, globalRevision: 1,
  revisions: { presentation: 1, executor: 1, roles: 1, model: 1, identity: 1, memory: 1 },
  presentation: { agentName: "Kulo", workbenchName: "Table" },
  executor: { paused: false, maxConcurrentWorkers: 1, maxSubagentsPerTicket: 1, watchdogMinutes: 0 },
  roles: {},
  model: { baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-completions", defaultModel: "", thinkingLevel: "off", customProviders: [] },
  identity: { directory: "", directoryRevision: 1 },
  memory: value, expression: null, snapshots: [],
});
const upstream = (opts: Omit<Parameters<typeof mockHsApi>[0], "staticRecall"> = {}) =>
  mockHsApi({ staticRecall: true, ...opts });
const secRecall = (
  config: HindsightMemoryConfig,
  caller: typeof WORKER_CALLER | typeof ROUTER_CALLER = WORKER_CALLER,
  bank: "private" | "shared" = "shared",
) => executeHindsightTool({ toolName: "hindsight_recall", args: { query: "fact" }, config, caller, bank });
const hasRecall = (reqs: Array<{ path: string }>) => reqs.some((r) => r.path.endsWith("/memories/recall"));

describe("separate memory credentials", () => {
  it("migrates legacy keys to Router only, clears identities cleanly, and rejects identical or cross-origin credentials", () => {
    stubEnv({ KULO_HINDSIGHT_API_KEY: ROUTER });
    const legacy = secMem();
    delete legacy.routerApiKey;
    delete legacy.workerApiKey;
    const raw = { ...legacy, apiKey: ROUTER, apiKeyEnv: "KULO_LEGACY_TEST_MEMORY" };
    const normalized = normalizeMemoryConfig(raw);
    expect([resolveHindsightToken(normalized, "router"), resolveHindsightToken(normalized, "worker")]).toEqual([ROUTER, undefined]);
    const view = JSON.stringify(toPublicSettingsView(secSettings(raw), "/test/identity"));
    for (const bad of [ROUTER, WORKER, '"apiKey"']) expect(view).not.toContain(bad);

    stubEnv({ KULO_MEMORY_TEST_WORKER: WORKER });
    const doc1 = secSettings();
    applySettingsBlockUpdate(doc1, "memory", 1, {
      ...doc1.memory, enabled: false, routerApiKey: "", workerApiKey: "", clearWorkerApiKey: true,
    });
    expect([resolveHindsightToken(doc1.memory, "worker"), resolveHindsightToken(doc1.memory, "router")]).toEqual([undefined, ROUTER]);
    hydrateSettingsFromConfig(doc1, resolveHubConfig({ memory: secMem() }));
    expect([resolveHindsightToken(doc1.memory, "worker"), toPublicSettingsView(doc1, "/test/identity").blocks.memory.hasWorkerApiKey])
      .toEqual([undefined, false]);

    const doc2 = secSettings();
    const pub2 = toPublicSettingsView(doc2, "/test/identity").blocks.memory.value;
    applySettingsBlockUpdate(doc2, "memory", 1, { ...pub2, banks: { private: "private-bank", shared: "shared-bank" } });
    expect([doc2.memory.routerApiKey, doc2.memory.workerApiKey]).toEqual([ROUTER, WORKER]);
    expect(() => applySettingsBlockUpdate(doc2, "memory", 2, { ...doc2.memory, workerApiKey: ROUTER })).toThrow("必须不同");
    expect(doc2.revisions.memory).toBe(2);
  });

  it("blocks cross-origin credential forwarding, startup hydration, and settings rollback revival", () => {
    stubEnv({ KULO_MEMORY_TEST_ROUTER: ROUTER, KULO_MEMORY_TEST_WORKER: WORKER });
    const doc1 = secSettings();
    const payload = toPublicSettingsView(doc1, "/test/identity").blocks.memory.value;
    expect(() => applySettingsBlockUpdate(doc1, "memory", 1, { ...payload, endpoint: "http://127.0.0.1:10" })).toThrow("重新填写");
    expect(doc1.memory.endpoint).toBe("http://127.0.0.1:9");
    applySettingsBlockUpdate(doc1, "memory", 1, { ...payload, enabled: false, endpoint: "http://127.0.0.1:10" });
    expect([resolveHindsightToken(doc1.memory, "router"), resolveHindsightToken(doc1.memory, "worker")]).toEqual([undefined, undefined]);

    const savedRouter = "saved-origin-router-key-00000000000001";
    const doc2 = secSettings(secMem({ routerApiKey: savedRouter, workerApiKey: undefined }));
    hydrateSettingsFromConfig(
      doc2,
      resolveHubConfig({ memory: secMem({ endpoint: "http://127.0.0.1:10", routerApiKey: undefined, workerApiKey: undefined }) }),
    );
    expect([resolveHindsightToken(doc2.memory, "router"), resolveHindsightToken(doc2.memory, "worker"), doc2.memory.endpoint])
      .toEqual([savedRouter, undefined, "http://127.0.0.1:9"]);

    const doc3 = secSettings(secMem({ routerApiKey: undefined, workerApiKey: undefined }));
    applySettingsBlockUpdate(doc3, "presentation", 1, { agentName: "Changed", workbenchName: "Table" });
    rollbackSettingsToSnapshot(doc3, 2, 2, secMem({ endpoint: "http://127.0.0.1:10" }));
    expect([resolveHindsightToken(doc3.memory, "router"), resolveHindsightToken(doc3.memory, "worker")]).toEqual([undefined, undefined]);
  });
});

describe("verified Hindsight endpoints", () => {
  it.each([500, 503, 429])("falls back on a temporary policy response without weakening full probe (%i)", async (status) => {
    const primary = await upstream({ failure: { path: "/v1/kulo/access", status } });
    const backup = await upstream();
    const cfg = secMem({ endpoint: primary.endpoint, endpoints: [backup.endpoint] });
    expect(await probeHindsightConnection(cfg)).toMatchObject({ healthy: false, isolationVerified: false, activeEndpoint: backup.endpoint });
    const read = await secRecall(cfg);
    expect([read.isError, hasRecall(primary.requests), hasRecall(backup.requests)]).toEqual([undefined, false, true]);
    expect(read.text).toContain("shared-fact");
  });

  it.each([
    ["kulo", "worker", "shared", "/v1/default/banks/private-bank/documents", "worker"],
    ["scoped", "worker", "shared", "/v1/default/banks/shared-bank/documents", "worker"],
    ["scoped", "worker", "shared", "/v1/default/banks/private-bank/documents", "worker"],
    ["scoped", "worker", "shared", "/v1/default/banks/private-bank/memories", "worker"],
    ["scoped", "router", "private", "/v1/default/banks/shared-bank/memories", "reader"],
    ["private-only", "router", "private", "/v1/default/banks/private-bank/documents", "router"],
    ["private-only", "router", "private", "/v1/default/banks/private-bank/documents", "anonymous"],
  ] as const)("falls back when %s/%s verification is 503 at %s", async (mode, role, bank, failPath, failRole) => {
    const primary = await upstream({ scoped: mode === "scoped", failure: { path: failPath, role: failRole, status: 503 } });
    const backup = await upstream({ scoped: mode === "scoped" });
    const cfg = secMem({ accessMode: mode, endpoint: primary.endpoint, endpoints: [backup.endpoint], sharedReadApiKey: READ_K });
    const read = await secRecall(cfg, role === "worker" ? WORKER_CALLER : ROUTER_CALLER, bank);
    expect([read.isError, hasRecall(primary.requests), hasRecall(backup.requests)]).toEqual([undefined, false, true]);
    expect(read.text).toContain(role === "worker" ? "shared-fact" : "private-canary");
  });

  it.each([401, 403, 404, 200])("does not hide an invalid primary policy by falling back (%i)", async (status) => {
    const primary = await upstream({ failure: { path: "/v1/kulo/access", status } });
    const backup = await upstream();
    const res = await secRecall(secMem({ endpoint: primary.endpoint, endpoints: [backup.endpoint] }));
    expect([res.isError, backup.requests.length]).toEqual([true, 0]);
    expect(res.text).toContain(status === 401 || status === 403 ? "AUTH" : "ISOLATION_UNVERIFIED");
  });

  it.each(["scoped", "private-only"] as const)("does not treat failed expected denial as outage in %s mode", async (mode) => {
    const role = mode === "scoped" ? "worker" : "anonymous";
    const primary = await upstream({ scoped: mode === "scoped", failure: { path: "/v1/default/banks/private-bank/documents", role, status: 200 } });
    const backup = await upstream({ scoped: mode === "scoped" });
    const cfg = secMem({ accessMode: mode, endpoint: primary.endpoint, endpoints: [backup.endpoint], sharedReadApiKey: READ_K });
    const res = await secRecall(cfg, mode === "scoped" ? WORKER_CALLER : ROUTER_CALLER, mode === "scoped" ? "shared" : "private");
    expect([res.isError, backup.requests.length]).toEqual([true, 0]);
    expect(res.text).toContain("ISOLATION_UNVERIFIED");
  });

  it.each(["kulo", "scoped", "private-only"] as const)("keeps writes and operation receipts on primary in %s mode", async (mode) => {
    const bank = mode === "private-only" ? "private" : "shared";
    const caller = bank === "private" ? ROUTER_CALLER : WORKER_CALLER;
    for (const kind of ["write", "receipt"] as const) {
      const target = `/v1/default/banks/${bank}-bank/${kind === "write" ? "memories" : "operations/original-operation"}`;
      const primary = await upstream({ scoped: mode === "scoped", failure: { path: target, status: 503 } });
      const backup = await upstream({ scoped: mode === "scoped" });
      const cfg = secMem({ accessMode: mode, endpoint: primary.endpoint, endpoints: [backup.endpoint], sharedReadApiKey: READ_K });
      const req = kind === "write"
        ? { toolName: "hindsight_ingest_document" as const, args: { title: "verified work", content: "The shared cache was verified." } }
        : { toolName: "hindsight_get_operation" as const, args: { operation_id: "original-operation" } };
      const res = await executeHindsightTool({ ...req, config: cfg, caller, bank });
      expect([res.isError, primary.requests.at(-1)?.path, backup.requests.length]).toEqual([true, target, 0]);
      expect(res.text).toContain("UPSTREAM");
    }
  });

  it("verifies per-identity keys, blocks missing/forbidden/unverified servers, and rejects bad bank mappings", async () => {
    const api = await upstream();
    const cfg = secMem({ endpoint: api.endpoint });
    expect(await probeHindsightConnection(cfg)).toMatchObject({
      healthy: true, isolationVerified: true, workerPrivateDenied: true, routerSharedWriteDenied: true,
    });
    const shared = await secRecall(cfg, WORKER_CALLER, "shared");
    const priv = await secRecall(cfg, ROUTER_CALLER, "private");
    expect([shared.isError, priv.isError]).toEqual([undefined, undefined]);
    expect([shared.text.includes("shared-fact"), priv.text.includes("private-canary")]).toEqual([true, true]);
    expect(api.requests.filter((r) => r.path.endsWith("/memories/recall"))).toEqual([
      { path: "/v1/default/banks/shared-bank/memories/recall", role: "worker", method: "POST" },
      { path: "/v1/default/banks/private-bank/memories/recall", role: "router", method: "POST" },
    ]);

    for (const privateStatus of [200, 404]) {
      const lax = await upstream({ privateStatus });
      const laxCfg = secMem({ endpoint: lax.endpoint });
      expect(await probeHindsightConnection(laxCfg)).toMatchObject({ healthy: false, isolationVerified: false });
      const res = await secRecall(laxCfg);
      expect([res.isError, hasRecall(lax.requests)]).toEqual([true, false]);
      expect(res.text).toContain("ISOLATION_UNVERIFIED");
    }

    const fresh = await upstream();
    expect((await secRecall(secMem({ endpoint: fresh.endpoint, workerApiKey: undefined, workerApiKeyEnv: "" }))).text).toContain("AUTH");
    expect((await secRecall(secMem({ endpoint: fresh.endpoint }), WORKER_CALLER, "private")).text).toContain("FORBIDDEN");
    expect(fresh.requests).toHaveLength(0);

    const p503 = await upstream({ failure: { path: "/v1/kulo/access", status: 503 } });
    const unverified = await upstream({ policy: false });
    const failRes = await secRecall(secMem({ endpoint: p503.endpoint, endpoints: [unverified.endpoint] }));
    expect([failRes.isError, hasRecall(unverified.requests)]).toEqual([true, false]);
    expect(failRes.text).toContain("ISOLATION_UNVERIFIED");

    expect(await probeHindsightConnection(secMem({ endpoint: fresh.endpoint, endpoints: [unverified.endpoint] }))).toMatchObject({
      healthy: false, isolationVerified: false,
    });
    const swapped = await secRecall(secMem({ endpoint: fresh.endpoint, banks: { private: "shared-bank", shared: "private-bank" } }));
    expect(swapped.text).toContain("ISOLATION_UNVERIFIED");
    expect([hasRecall(fresh.requests), hasRecall(unverified.requests)]).toEqual([false, false]);
  });

  it("times out a server that sends policy headers but never finishes the JSON body", async () => {
    const stalled = await createMockHttpServer((req) => {
      req.res.writeHead(200, { "Content-Type": "application/json" });
      req.res.write('{"policyVersion":1,');
      return new Promise(() => {});
    });
    const startedAt = Date.now();
    const res = await probeHindsightConnection(secMem({ endpoint: stalled.origin }));
    expect(res.healthy).toBe(false);
    expect(res.endpoints[0]?.detail).toContain("TIMEOUT");
    expect(Date.now() - startedAt).toBeLessThan(7_000);
  });

  it("enforces Step 6 Hindsight 1.2.1 retain/recall, project tag ownership on shared pages, and Router-only private curation", async () => {
    const srv = await upstream({ step6: true });
    const cfg = secMem({ endpoint: srv.endpoint });
    const wAlpha = { role: "worker" as const, conversationId: "w-a", ticketId: "T-A", projectId: "proj-alpha", sourceId: "src-a" };
    const wBeta = { role: "worker" as const, conversationId: "w-b", ticketId: "T-B", projectId: "proj-beta", sourceId: "src-b" };
    type Tool = Parameters<typeof executeHindsightTool>[0]["toolName"];
    const run = (toolName: Tool, args: Record<string, unknown>, caller: typeof ROUTER_CALLER | typeof wAlpha, bank: "private" | "shared") =>
      executeHindsightTool({ toolName, args, config: cfg, caller, bank });

    const recalled = await run("hindsight_recall", {
      query: "windowed", temporal_window: { start: "2026-01-01T00:00:00Z", end: "2026-12-31T23:59:59Z" }, include_chunks: true,
    }, ROUTER_CALLER, "private");
    expect(recalled.isError).toBeUndefined();
    expect(srv.reads[0]).toMatchObject({
      temporal_window: { start: "2026-01-01T00:00:00.000Z", end: "2026-12-31T23:59:59.000Z" }, include: { chunks: {} },
    });
    expect(JSON.parse(recalled.text).chunks).toMatchObject({ "c-1": { text: "verbatim source chunk" } });

    const retained = await run("hindsight_retain", { title: "Alpha Convention", content: "Use strict Zod validation." }, wAlpha, "shared");
    expect(retained.isError).toBeUndefined();
    expect(JSON.parse(retained.text)).toMatchObject({ accepted: true, bank: "shared" });

    const created = await run("hindsight_create_page", { name: "Alpha Spec", source_query: "Summarize Alpha architecture" }, wAlpha, "shared");
    expect(created.isError).toBeUndefined();
    const alphaPageId = (JSON.parse(created.text) as { page_id: string }).page_id;

    const denied: Array<[Tool, Record<string, unknown>, typeof ROUTER_CALLER | typeof wAlpha, "private" | "shared", string]> = [
      ["hindsight_get_page", { page_id: alphaPageId }, wBeta, "shared", "FORBIDDEN"],
      ["hindsight_update_page_node", { node_id: alphaPageId, name: "Hijacked by Beta" }, wBeta, "shared", "FORBIDDEN"],
      ["hindsight_get_page", { page_id: "export" }, wAlpha, "shared", "INVALID_ARGUMENTS"],
      ["hindsight_invalidate_memory", { memory_id: "m-1", reason: "wrong" }, wAlpha, "shared", "FORBIDDEN"],
      ["hindsight_invalidate_memory", { memory_id: "m-1", reason: "wrong" }, ROUTER_CALLER, "shared", "FORBIDDEN"],
      ["hindsight_create_mental_model", { name: "Illegal", source_query: "q" }, wAlpha, "shared", "FORBIDDEN"],
      ["hindsight_get_mental_model", { mental_model_id: "mm-beta" }, wAlpha, "shared", "FORBIDDEN"],
    ];
    for (const [tool, args, caller, bank, code] of denied) {
      const res = await run(tool, args, caller, bank);
      expect(res.isError).toBe(true);
      expect(res.text).toContain(code);
    }
    expect(srv.pages.get(alphaPageId)?.name).toBe("Alpha Spec");
    expect((await run("hindsight_update_page_node", { node_id: alphaPageId, name: "Alpha Spec v2" }, wAlpha, "shared")).isError).toBeUndefined();
    expect([srv.pages.get(alphaPageId)?.name, srv.pages.get(alphaPageId)?.tags.includes("project:proj-alpha")]).toEqual(["Alpha Spec v2", true]);
    expect((await run("hindsight_invalidate_memory", { memory_id: "m-priv-1", reason: "Superseded preference" }, ROUTER_CALLER, "private")).isError).toBeUndefined();
    expect(srv.invalidated).toEqual([{ memoryId: "m-priv-1", body: { state: "invalidated", reason: "Superseded preference" } }]);

    const routerMm = await run("hindsight_create_mental_model", { name: "User Working Style", source_query: "Summarize collaboration preferences" }, ROUTER_CALLER, "private");
    expect([routerMm.isError, JSON.parse(routerMm.text)]).toEqual([undefined, expect.objectContaining({ id: "mm-priv-1", bank: "private" })]);
    const alphaModels = JSON.parse((await run("hindsight_list_mental_models", {}, wAlpha, "shared")).text) as { items: Array<{ id: string }> };
    expect(alphaModels.items.map((i) => i.id)).toEqual(["mm-alpha"]);
  });
});

describe("Kulo Hub loopback memory LLM bridge", () => {
  const bridgeFixture = (reply: ReturnType<typeof fauxAssistantMessage>) => createHubFixture({
    prefix: "kulo-memory-bridge-", provider: "api-vertex", modelId: "gemini-3.8-flash", http: true,
    scripted: { models: [{ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", reasoning: true }], fallback: reply },
    config: {
      envTokens: { node: "node-bridge-token" }, workerEnvIds: ["node"], enableLocalEnv: false,
      model: { defaultProvider: "api-vertex", defaultModel: "gemini-3.8-flash", apiKey: "" },
    },
  });
  const postBridge = (url: string, body: unknown, headers: Record<string, string>) => fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });

  it("publishes private loopback descriptor, enforces token/proxy isolation, and returns structured errors", async () => {
    const { stateDir, server } = await bridgeFixture(
      fauxAssistantMessage([{ type: "thinking", thinking: "hidden" }, { type: "text", text: '{"facts":["hello"]}' }]),
    );
    const descPath = path.join(stateDir, MEMORY_LLM_BRIDGE_FILENAME);
    expect(fs.statSync(descPath).mode & 0o777).toBe(0o600);
    const desc = JSON.parse(fs.readFileSync(descPath, "utf8")) as { owner: string; url: string; token: string };
    expect([desc.owner, desc.url, desc.token.length >= 64, desc.token !== HUB_TEST_ADMIN_TOKEN])
      .toEqual([MEMORY_LLM_BRIDGE_OWNER, `http://127.0.0.1:${server!.port}${MEMORY_LLM_BRIDGE_PATH}`, true, true]);

    const payload = {
      providerId: "api-vertex", modelId: "gemini-3.8-flash", maxCompletionTokens: 512,
      messages: [{ role: "system", content: "Extract facts." }, { role: "user", content: "I use Vertex AI." }],
      responseSchema: {
        name: "Facts", strict: true,
        schema: { type: "object", properties: { facts: { type: "array", items: { type: "string" } } }, required: ["facts"] },
      },
    };
    const badHeaders: Array<Record<string, string>> = [
      {}, { Authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}` }, { Authorization: "Bearer node-bridge-token" },
      { Authorization: `Bearer ${desc.token}`, "x-kulo-connector": "spoof" },
      { Authorization: `Bearer ${desc.token}`, "x-moco-connector": "spoof" },
    ];
    for (const h of badHeaders) expect((await postBridge(desc.url, payload, h)).status).toBe(401);
    const auth = { Authorization: `Bearer ${desc.token}` };
    expect((await postBridge(desc.url, { ...payload, apiKey: "forbidden" }, auth)).status).toBe(400);

    const ok = await postBridge(desc.url, payload, auth);
    expect([ok.status, await ok.json()]).toEqual([200, expect.objectContaining({
      text: '{"facts":["hello"]}', stopReason: "stop", provider: "api-vertex", model: "gemini-3.8-flash",
    })]);
    await server!.close();
    expect(fs.existsSync(descPath)).toBe(false);

    const errFix = await bridgeFixture(
      fauxAssistantMessage("403 Unauthorized: API key not valid", { stopReason: "error", errorMessage: "403 Unauthorized: API key not valid" }),
    );
    const errDesc = JSON.parse(fs.readFileSync(path.join(errFix.stateDir, MEMORY_LLM_BRIDGE_FILENAME), "utf8")) as { url: string; token: string };
    const errAuth = { Authorization: `Bearer ${errDesc.token}` };
    const missing = await postBridge(errDesc.url, { providerId: "api-vertex", modelId: "no-such-model", messages: [{ role: "user", content: "hi" }] }, errAuth);
    expect([missing.status, (await missing.json() as { error: { code: string } }).error.code]).toEqual([404, "model_not_found"]);
    const authErr = await postBridge(errDesc.url, { providerId: "api-vertex", modelId: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }, errAuth);
    expect([authErr.status, (await authErr.json() as { error: { code: string; retryable: boolean } }).error])
      .toEqual([403, expect.objectContaining({ code: "auth", retryable: false })]);
  });
});
