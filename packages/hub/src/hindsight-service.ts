import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { HindsightEmbeddingsModel, HindsightRerankerModel } from "@kulo/protocol";
import { SerialQueue, writeFileAtomic } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { buildAugmentedHostPath } from "./host-path.js";
import {
  DEFAULT_LOCAL_EMBEDDINGS, DEFAULT_LOCAL_RERANKER, HINDSIGHT_SUB_SPECS, HindsightServiceError,
  MEMORY_LLM_BRIDGE_FILENAME, diagnoseHindsightStartupFailure, originForHindsightEmbeddings,
  originForHindsightModel, originForHindsightReranker, parseHttpUrl, validateHindsightServicePayloads,
  type LocalHindsightModel,
} from "./memory-llm-bridge.js";
import { HINDSIGHT_RETAIN_MISSIONS } from "./prompts/events-and-jobs.js";

export {
  CTRL_RE, DEFAULT_LOCAL_EMBEDDINGS, DEFAULT_LOCAL_RERANKER, EMBEDDINGS_REMOTE_SPECS, HindsightServiceError,
  MODEL_DEFAULT_URLS, ONNX_EMBEDDINGS_MODEL_ALIASES, ONNX_RERANKER_MODEL_ALIASES, RERANKER_REMOTE_SPECS,
  diagnoseHindsightStartupFailure, normalizeOnnxEmbeddingsModel, normalizeOnnxRerankerModel,
  originForHindsightEmbeddings, originForHindsightModel, originForHindsightReranker, parseHttpUrl,
  validateHindsightServicePayloads, type LocalHindsightModel, type RemoteServiceProviderSpec,
} from "./memory-llm-bridge.js";

export const MANAGED_HINDSIGHT_VERSION = "1.3.1";
const SUPPORTED_MANIFEST_VERSIONS = new Set(["1.2.1", MANAGED_HINDSIGHT_VERSION]);
const OWNER = "kulo-managed-hindsight-v1";
const KULO_BRIDGE = "kulo_hindsight.bridge:KuloBridgeLLM";
const PR = "kulo-core";
const SH = "kulo-shared";
const KEY_ROLES = ["ROUTER", "WORKER", "MANAGEMENT"] as const;
const PROXY_ENV = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "TMPDIR",
] as const;
const API_BASE = {
  HOST: "127.0.0.1", MCP_ENABLED: "false", ENABLE_KB: "false", LLM_TRACE_ENABLED: "false", LOG_LEVEL: "WARNING",
  WORKER_MAX_SLOTS: "2", WORKER_CONSOLIDATION_RESERVED_SLOTS: "1",
} as const;

class MissingMetaError extends HindsightServiceError {}
function fail(msg: string): never {
  throw new HindsightServiceError(msg);
}

export interface LocalHindsightStatus {
  installed: boolean; running: boolean; platform: string; deviceName: string; endpoint: string; version: string;
  model?: LocalHindsightModel; embeddings?: HindsightEmbeddingsModel; reranker?: HindsightRerankerModel;
  dataDirectory: string; phase: "absent" | "installing" | "stopped" | "verifying" | "ready" | "failed"; error?: string;
}
export interface LocalHindsightConnection extends LocalHindsightStatus {
  routerApiKey: string; workerApiKey: string; banks: { private: string; shared: string };
}
export interface HindsightServiceCommand {
  commandId: string; model: LocalHindsightModel; embeddings?: HindsightEmbeddingsModel; reranker?: HindsightRerankerModel;
  apiKey?: string; embeddingsApiKey?: string; rerankerApiKey?: string; onProgress?: (phase: string) => void | Promise<void>;
}
export type HindsightProcessRunner = (
  command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ code: number; stdout?: string; stderr?: string }>;
export interface HindsightLocalServiceOptions {
  stateDir: string; bridgeFile?: string; integrationDir?: string; platform?: string; homeDir?: string;
  deviceName?: string; run?: HindsightProcessRunner; fetch?: typeof fetch; now?: () => number;
  sleep?: (ms: number) => Promise<void>; readinessTimeoutMs?: number; verificationTimeoutMs?: number;
}
interface Manifest {
  owner: typeof OWNER; version: string; root: string; label: string; port: number;
  model: LocalHindsightModel; embeddings?: HindsightEmbeddingsModel; reranker?: HindsightRerankerModel;
  phase: LocalHindsightStatus["phase"]; commandId: string; configuredAt?: number; verificationId?: string; serviceSetupStarted?: boolean;
}
type RuntimeFile = { owner: typeof OWNER; env: Record<string, string> };

const xml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const systemd = (v: string) => `"${v.replace(/%/g, "%%").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const bankEp = (bank: string, tail: string) => `/v1/default/banks/${bank}/${tail}`;
const errCode = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;
const enc = encodeURIComponent;
const put = (t: Record<string, string>, pfx: string, kv: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(kv)) if (v !== undefined) t[pfx + k] = v;
};
const subDefaults = (m?: Manifest) => ({
  embeddings: m?.embeddings ?? { ...DEFAULT_LOCAL_EMBEDDINGS },
  reranker: m?.reranker ?? { ...DEFAULT_LOCAL_RERANKER },
});

const cleanUrl = (raw: string, label: string) => parseHttpUrl(raw, (k) => fail(
  k === "syntax" ? `${label}无效。`
    : k === "https" ? `远端${label}必须使用 HTTPS。`
    : `${label}必须是不含凭据、查询参数的 HTTP(S) 地址。`,
), true);
const localVal = validateHindsightServicePayloads({
  parseUrl: cleanUrl, makeError: (_c, msg) => new HindsightServiceError(msg), applyDefaults: true,
});

function runProcess(command: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) {
  return new Promise<{ code: number; stdout?: string; stderr?: string }>((resolve, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], shell: false, detached: process.platform !== "win32" });
    let stdout = "", stderr = "", killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (sig: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch (err) { if (errCode(err) !== "ESRCH") child.kill(sig); }
    };
    const timer = setTimeout(() => {
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 5000);
    }, opts.timeoutMs);
    const done = (err?: unknown, code?: number | null) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (err) reject(err);
      else resolve({ code: code ?? -1, stdout, stderr });
    };
    child.stdout.on("data", (c) => void (stdout = (stdout + String(c)).slice(-16_384)));
    child.stderr.on("data", (c) => void (stderr = (stderr + String(c)).slice(-16_384)));
    child.once("error", done).once("close", (code) => done(undefined, code));
  });
}

export class HindsightLocalService {
  readonly root: string;
  readonly #o: HindsightLocalServiceOptions;
  readonly #label: string;
  readonly #queue = new SerialQueue();
  #removalEpoch = 0;
  #removing = false;
  #removalStatus?: LocalHindsightStatus;

  constructor(options: HindsightLocalServiceOptions) {
    this.#o = options;
    this.root = path.join(path.resolve(options.stateDir), "managed-hindsight");
    this.#label = `io.kulo.hindsight.${createHash("sha256").update(this.root).digest("hex").slice(0, 12)}`;
  }

  #p = (...segs: string[]) => path.join(this.root, ...segs);
  #py = () => this.#p("venv", "bin", "python");
  #rt = () => this.#p("runtime.json");
  #log = () => this.#p("service.log");
  #platform = () => this.#o.platform ?? process.platform;
  #now = () => (this.#o.now ?? Date.now)();
  #gui = () => `gui/${process.getuid?.() ?? 0}`;
  #managedArgs = () => ["-m", "kulo_hindsight.managed", "--config", this.#rt()];
  #endpoint = (m?: Manifest) => `http://127.0.0.1:${m?.port ?? 8888}`;
  #unitPath = (m: Manifest) => path.join(this.#o.homeDir ?? os.homedir(),
    ...(this.#platform() === "darwin" ? ["Library", "LaunchAgents", `${m.label}.plist`] : [".config", "systemd", "user", `${m.label}.service`]));
  #parseModels = (c: HindsightServiceCommand, fb?: ReturnType<typeof subDefaults>) =>
    ({ model: localVal.model(c.model), embeddings: localVal.embeddings(c.embeddings ?? fb?.embeddings), reranker: localVal.reranker(c.reranker ?? fb?.reranker) });

  async #pollUntil(maxMs: number, stepMs: number, check: () => Promise<boolean>, timeoutMsg: string): Promise<void> {
    const t0 = this.#now();
    const wait = this.#o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    while (this.#now() - t0 < maxMs) {
      if (await check()) return;
      await wait(stepMs);
    }
    fail(timeoutMsg);
  }
  async #regular(file: string): Promise<boolean> {
    const st = await fs.lstat(file).catch((err) => (errCode(err) === "ENOENT" ? null : Promise.reject(err)));
    if (!st) return false;
    if (st.isSymbolicLink()) fail("Hindsight 托管路径不能是符号链接。");
    return true;
  }
  async #ensureDir(dir: string, chmod = false): Promise<void> {
    await this.#regular(dir);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (chmod) await fs.chmod(dir, 0o700);
  }
  async #write(file: string, value: string): Promise<void> {
    await this.#regular(file);
    writeFileAtomic(file, value);
  }
  #saveManifest = (v: Manifest) => this.#write(this.#p("manifest.json"), JSON.stringify(v, null, 2));
  #saveRuntime = (env: Record<string, string>) => this.#write(this.#rt(), JSON.stringify({ owner: OWNER, env }));
  async #readJson<T>(file: string, missingMsg: string, badMsg = missingMsg): Promise<T> {
    if (!(await this.#regular(file))) throw new MissingMetaError(missingMsg);
    try {
      return JSON.parse(await fs.readFile(file, "utf8")) as T;
    } catch (err) {
      if (errCode(err) === "ENOENT") throw new MissingMetaError(missingMsg);
      fail(badMsg);
    }
  }
  async #manifest(): Promise<Manifest | undefined> {
    if (!(await this.#regular(this.root))) return undefined;
    const file = this.#p("manifest.json");
    if (!(await this.#regular(file))) {
      if ((await fs.readdir(this.root)).length) throw new MissingMetaError("该目录不是可识别的 Kulo Hindsight 安装，未作修改。");
      return undefined;
    }
    const v = JSON.parse(await fs.readFile(file, "utf8")) as Manifest;
    if (v.owner !== OWNER || v.root !== this.root || v.label !== this.#label
      || !Number.isInteger(v.port) || v.port < 1024 || v.port > 65535 || !SUPPORTED_MANIFEST_VERSIONS.has(v.version)) {
      fail("Hindsight 安装清单不匹配，未作修改。");
    }
    return v;
  }
  async #runtime(): Promise<RuntimeFile> {
    await this.#manifest();
    const v = await this.#readJson<RuntimeFile>(this.#rt(), "Hindsight 服务配置不存在。", "Hindsight 服务配置无法读取。");
    if (v.owner !== OWNER || !v.env || Object.values(v.env).some((x) => typeof x !== "string")) fail("Hindsight 服务配置无效。");
    return v;
  }
  #environment(build = false): NodeJS.ProcessEnv {
    const hostHome = this.#o.homeDir ?? (process.env.HOME || os.homedir());
    const cargoHome = build ? (process.env.CARGO_HOME || path.join(hostHome, ".cargo")) : undefined;
    const env: NodeJS.ProcessEnv = {
      PATH: buildAugmentedHostPath({
        basePath: process.env.PATH, homeDir: hostHome, platform: this.#platform() as NodeJS.Platform,
        ...(cargoHome ? { extraDirs: [path.join(cargoHome, "bin")] } : {}),
      }),
      HOME: this.#p("home"), UV_CACHE_DIR: this.#p("cache", "uv"),
      UV_PYTHON_INSTALL_DIR: this.#p("python"), LANG: "en_US.UTF-8",
    };
    for (const k of PROXY_ENV) if (process.env[k]) env[k] = process.env[k];
    if (build) Object.assign(env, { RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(hostHome, ".rustup"), CARGO_HOME: cargoHome });
    return env;
  }
  async #cmd(command: string, args: string[], timeoutMs = 60_000, allowed = [0]) {
    const base = path.basename(command);
    const value = await (this.#o.run ?? runProcess)(command, args, {
      cwd: this.root, env: this.#environment(["uv", "rustc", "cargo"].includes(base)), timeoutMs,
    }).catch((err) => {
      if (base !== "uv") fail(`无法运行 ${base}，请检查本机安装环境。`);
      fail(errCode(err) === "ENOENT"
        ? "本机未检测到 uv（Python 环境管理工具），请先安装 uv（例如执行 brew install uv）后重试。"
        : "无法启动 uv，请检查本机 uv 安装及执行权限后重试。");
    });
    if (!allowed.includes(value.code)) fail(`Hindsight ${base} 操作未完成（退出码 ${value.code}）。`);
    return value;
  }
  #uv = (args: string[], ms?: number) => this.#cmd("uv", args, ms);
  #sysctl = (args: string[], ms?: number, ok?: number[]) => this.#cmd("systemctl", ["--user", ...args], ms, ok);

  async #unitOwned(m: Manifest): Promise<boolean> {
    const file = this.#unitPath(m);
    if (!(await this.#regular(file))) return false;
    const content = await fs.readFile(file, "utf8");
    if (!content.includes(OWNER) || !content.includes(this.#platform() === "darwin" ? xml(this.root) : this.root.replace(/%/g, "%%"))) fail("系统服务不属于当前 Kulo 安装，未作修改。");
    return true;
  }
  async #installUnit(m: Manifest) {
    await this.#unitOwned(m);
    const file = this.#unitPath(m);
    const darwin = this.#platform() === "darwin";
    await this.#ensureDir(path.dirname(file));
    const args = [this.#py(), ...this.#managedArgs()];
    const entries = Object.entries({ ...this.#environment(), ...(darwin ? { KULO_MANAGED_SERVICE: OWNER } : {}) })
      .filter((e): e is [string, string] => typeof e[1] === "string");
    const kv = (k: string, v: string) => `<key>${xml(k)}</key><string>${xml(v)}</string>`;
    await this.#write(file, darwin
      ? `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n`
        + `<plist version="1.0"><dict>${kv("Label", m.label)}${kv("Comment", OWNER)}\n`
        + `<key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>\n${kv("WorkingDirectory", this.root)}\n`
        + `<key>EnvironmentVariables</key><dict>${entries.map(([k, v]) => kv(k, v)).join("")}</dict>\n`
        + `<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>15</integer>\n`
        + `${kv("StandardOutPath", this.#log())}${kv("StandardErrorPath", this.#log())}</dict></plist>\n`
      : `[Unit]\nDescription=Kulo Hindsight (${OWNER})\n[Service]\nType=simple\nWorkingDirectory=${systemd(this.root)}\n`
        + `ExecStart=${args.map(systemd).join(" ")}\n${entries.map(([k, v]) => `Environment=${systemd(`${k}=${v}`)}`).join("\n")}\n`
        + `Restart=on-failure\nRestartSec=15\nUMask=0077\n[Install]\nWantedBy=default.target\n`);
  }
  async #start(m: Manifest): Promise<number> {
    const off = await fs.stat(this.#log()).then((s) => s.size, () => 0);
    if (this.#platform() === "darwin") {
      await this.#stop(m);
      await this.#cmd("launchctl", ["bootstrap", this.#gui(), this.#unitPath(m)]);
    } else {
      const svc = `${m.label}.service`;
      for (const a of [["daemon-reload"], ["enable", "--now", svc], ["restart", svc]]) await this.#sysctl(a);
    }
    return off;
  }
  async #stop(m: Manifest) {
    const unitPresent = await this.#unitOwned(m);
    if (!unitPresent && m.serviceSetupStarted === false) return;
    if (this.#platform() !== "darwin") {
      const svc = `${m.label}.service`;
      await this.#sysctl(unitPresent ? ["disable", "--now", svc] : ["stop", svc], unitPresent ? undefined : 30_000, unitPresent ? undefined : [0, 5]);
      return;
    }
    const target = `${this.#gui()}/${m.label}`;
    await this.#cmd("launchctl", ["bootout", target], 30_000, [0, 3, 5, 113]);
    await this.#pollUntil(30_000, 100, async () => (await this.#cmd("launchctl", ["print", target], 5000, [0, 113])).code === 113, "Hindsight 系统服务尚未停止，请稍后重试原操作。");
  }

  #req = (m: Manifest, token: string, suffix: string, method = "GET", body?: unknown, timeoutMs = 15_000): Promise<Response> =>
    (this.#o.fetch ?? fetch)(`${this.#endpoint(m)}${suffix}`, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs), redirect: "error",
    });
  async #drain(m: Manifest, token: string, suffix: string, method = "GET", body?: unknown): Promise<number> {
    const res = await this.#req(m, token, suffix, method, body);
    await res.body?.cancel();
    return res.status;
  }
  async #json(m: Manifest, token: string, suffix: string, method = "GET", body?: unknown, timeoutMs = 15_000) {
    const res = await this.#req(m, token, suffix, method, body, timeoutMs);
    if (res.ok) return (await res.json()) as Record<string, unknown>;
    await res.body?.cancel();
    fail(`Hindsight 验证失败（HTTP ${res.status}）。`);
  }
  #probeAccess = (m: Manifest, runtime: RuntimeFile, timeoutMs: number): Promise<boolean> =>
    this.#json(m, runtime.env.KULO_HINDSIGHT_ROUTER_API_KEY!, "/v1/kulo/access", "GET", undefined, timeoutMs)
      .then((d) => d.policyVersion === 1, () => false);
  async #readLogSince(offset: number): Promise<string> {
    const h = await fs.open(this.#log(), "r").catch(() => undefined);
    if (!h) return "";
    try {
      const { size } = await h.stat(), len = Math.min(size - (size < offset ? 0 : offset), 65_536);
      if (len <= 0) return "";
      const buf = Buffer.alloc(len);
      return buf.subarray(0, (await h.read(buf, 0, len, size - len)).bytesRead).toString("utf8");
    } catch { return ""; }
    finally { await h.close().catch(() => {}); }
  }
  #ready = (m: Manifest, runtime: RuntimeFile, logOffset?: number) =>
    this.#pollUntil(this.#o.readinessTimeoutMs ?? 600_000, 1000, async () => {
      if (await this.#probeAccess(m, runtime, 3000)) return true;
      const diag = logOffset !== undefined ? diagnoseHindsightStartupFailure(await this.#readLogSince(logOffset)) : undefined;
      if (diag) fail(diag);
      return false;
    }, "Hindsight 未在时限内启动，请检查托管服务日志后重试。");

  #status(m: Manifest | undefined, running = false): LocalHindsightStatus {
    const phase: LocalHindsightStatus["phase"] = !m ? "absent" : m.phase === "ready" ? (running ? "ready" : "stopped") : m.phase;
    return compact({
      installed: phase === "ready" || phase === "stopped", running, platform: this.#platform(),
      deviceName: this.#o.deviceName ?? os.hostname(), endpoint: this.#endpoint(m),
      version: m && m.phase !== "absent" ? m.version : MANAGED_HINDSIGHT_VERSION,
      model: m?.model, ...(m ? subDefaults(m) : {}), dataDirectory: this.#p("home"), phase,
    });
  }
  async inspect(): Promise<LocalHindsightStatus> {
    const epoch = this.#removalEpoch;
    const gone = () => (this.#removalStatus && (this.#removing || epoch !== this.#removalEpoch) ? { ...this.#removalStatus } : undefined);
    if (gone()) return gone()!;
    try {
      const m = await this.#manifest();
      if (gone()) return gone()!;
      const running = Boolean(m && m.phase !== "absent" && (await this.#regular(this.#rt())) && (await this.#probeAccess(m, await this.#runtime(), 2000)));
      return gone() ?? this.#status(m, running);
    } catch (err) {
      if (gone() && (err instanceof MissingMetaError || errCode(err) === "ENOENT")) return gone()!;
      throw err;
    }
  }
  async #removeRoot(m: Manifest): Promise<void> {
    await this.#regular(this.root);
    this.#removalEpoch++;
    this.#removing = true;
    this.#removalStatus = this.#status({ ...m, phase: m.phase === "absent" ? "absent" : "stopped" });
    try {
      await fs.rm(this.root, { recursive: true });
      this.#removalStatus = this.#status(undefined);
    } catch (err) {
      this.#removalStatus = { ...this.#removalStatus, phase: "failed", error: "Hindsight 托管目录未能完整删除。" };
      throw err;
    } finally { this.#removing = false; }
  }
  #port = (): Promise<number> => new Promise((resolve, reject) => {
    const s = net.createServer().once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close((e) => (e ? reject(e) : resolve(p)));
    });
  });

  #checkCmd(id: string, checkPlatform = true) {
    if (typeof id !== "string" || !id.trim() || id.length > 200) fail("部署操作标识无效。");
    if (checkPlatform && !["darwin", "linux"].includes(this.#platform())) fail("本机托管部署目前支持 macOS 和 Linux 用户级服务。");
  }
  #checkKey(key: string | undefined, label: string, req: boolean) {
    if (req && !key?.trim()) fail(`请先通过保密输入配置 ${label} API Key。`);
    if (key && (key.length > 16_384 || /[\x00-\x20\x7f]/.test(key))) fail(`${label} API Key 格式无效。`);
  }
  #applySubEnv(
    target: Record<string, string>, kind: "EMBEDDINGS" | "RERANKER",
    cfg: { provider: string; model?: string; baseUrl?: string; dimensions?: number }, apiKey?: string,
  ): void {
    const pfx = `HINDSIGHT_API_${kind}_`;
    const { specs, def, norm, label } = HINDSIGHT_SUB_SPECS[kind];
    const { provider, model, baseUrl, dimensions } = cfg;
    for (const k of Object.keys(target)) if (k.startsWith(pfx)) delete target[k];
    target[`${pfx}PROVIDER`] = provider;
    if (provider === "onnx") {
      const id = norm(model || def.model!);
      put(target, pfx, {
        ONNX_MODEL_ID: id, ONNX_THREADS: "2",
        ...(kind === "EMBEDDINGS" && dimensions !== undefined ? { ONNX_DIMENSIONS: String(dimensions) } : {}),
        ...(kind === "EMBEDDINGS" && /\/bge-/i.test(id) ? { ONNX_POOLING: "cls", ONNX_QUERY_PREFIX: "", ONNX_PASSAGE_PREFIX: "" } : {}),
      });
    } else if (provider === "tei") {
      target[`${pfx}TEI_URL`] = baseUrl!;
    } else if (provider !== "rrf") {
      this.#checkKey(apiKey, label, true);
      const spec = specs[provider]!;
      put(target, `${pfx}${spec.envPrefix}_`, {
        API_KEY: apiKey!.trim(), MODEL: model || spec.defaultModel, ...(spec.hasBaseUrl ? { BASE_URL: baseUrl } : {}),
      });
      if (spec.dimsKey && dimensions !== undefined) target[spec.dimsKey] = String(dimensions);
    }
  }
  #applyAllEnv(
    target: Record<string, string>,
    models: { model: LocalHindsightModel; embeddings: HindsightEmbeddingsModel; reranker: HindsightRerankerModel },
    keys: { apiKey?: string; embeddingsApiKey?: string; rerankerApiKey?: string },
  ): void {
    const { model, embeddings, reranker } = models;
    const kulo = model.provider === "kulo";
    if (!kulo) this.#checkKey(keys.apiKey, "Hindsight 模型", model.provider !== "ollama");
    put(target, "HINDSIGHT_API_", {
      RETAIN_MAX_COMPLETION_TOKENS: "16000", LLM_MAX_CONCURRENT: "2", LLM_MODEL: model.model,
      LLM_PROVIDER: kulo ? KULO_BRIDGE : model.provider,
      LLM_API_KEY: kulo ? "" : (keys.apiKey ?? ""), LLM_BASE_URL: kulo ? "" : (model.baseUrl ?? ""),
    });
      if (kulo) put(target, "KULO_HINDSIGHT_", { MODEL_PROVIDER_ID: model.connectionId!, BRIDGE_FILE: this.#o.bridgeFile ?? path.join(path.resolve(this.#o.stateDir), MEMORY_LLM_BRIDGE_FILENAME) });
      else for (const k of ["MODEL_PROVIDER_ID", "BRIDGE_FILE"]) delete target[`KULO_HINDSIGHT_${k}`];
    this.#applySubEnv(target, "EMBEDDINGS", embeddings, keys.embeddingsApiKey);
    this.#applySubEnv(target, "RERANKER", reranker, keys.rerankerApiKey);
  }
  async #syncSource(installVenv = false): Promise<string> {
    const src = this.#o.integrationDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../integrations/hindsight");
    const dst = this.#p("source");
    if (installVenv) {
      const want = await fs.readFile(path.join(src, "pyproject.toml"), "utf8");
      const have = (await this.#regular(path.join(dst, "pyproject.toml"))) ? await fs.readFile(path.join(dst, "pyproject.toml"), "utf8") : "";
      if (want === have && (await this.#regular(path.join(dst, "src", "kulo_hindsight", "bridge.py")))) return dst;
    }
    await this.#ensureDir(dst);
    await fs.cp(path.join(src, "src"), path.join(dst, "src"), { recursive: true, dereference: false, filter: (f) => !f.includes("__pycache__") && !f.endsWith(".pyc") });
    await fs.copyFile(path.join(src, "pyproject.toml"), path.join(dst, "pyproject.toml"));
    if (installVenv) await this.#uv(["pip", "install", "--no-config", "--no-deps", "--python", this.#py(), dst], 300_000);
    return dst;
  }
  async #restoreAndStart(m: Manifest, runtime: RuntimeFile, backupPath: string) {
    await this.#write(this.#rt(), JSON.stringify(runtime));
    await this.#saveManifest(m);
    await this.#ready(m, runtime, await this.#start(m));
    await fs.unlink(backupPath);
  }
  async #failManifest(m: Manifest) {
    if (m.serviceSetupStarted) await this.#stop(m).catch(() => {});
    m.phase = "failed";
    await this.#saveManifest(m);
  }
  async #upgradeManagedVenv(m: Manifest, runtime: RuntimeFile, onProgress?: (phase: string) => void | Promise<void>): Promise<Manifest> {
    await onProgress?.(`升级 Hindsight 至 ${MANAGED_HINDSIGHT_VERSION}`);
    await this.#uv(["--version"]);
    await this.#stop(m);
    try {
      const source = await this.#syncSource(false);
      await this.#uv(["pip", "install", "--no-config", "--python", this.#py(), `hindsight-api-slim[local-onnx,embedded-db]==${MANAGED_HINDSIGHT_VERSION}`, source], 1_800_000);
      const nextManifest: Manifest = { ...m, version: MANAGED_HINDSIGHT_VERSION };
      put(runtime.env, "HINDSIGHT_API_", API_BASE);
      await this.#saveRuntime(runtime.env);
      await this.#saveManifest(nextManifest);
      await this.#installUnit(nextManifest);
      return nextManifest;
    } catch (err) {
      await this.#failManifest(m);
      throw err;
    }
  }

  deploy(command: HindsightServiceCommand): Promise<LocalHindsightConnection> {
    return this.#queue.run(async () => {
      const { commandId, onProgress } = command;
      this.#checkCmd(commandId);
      const models = this.#parseModels(command);
      this.#applyAllEnv({}, models, command);
      let m = await this.#manifest();
    if (m?.phase === "ready") {
      if (m.commandId !== commandId) fail("本机已由 Kulo 部署 Hindsight，请使用配置服务。");
      return this.#connection(m, await this.#runtime());
    }
      await this.#ensureDir(this.root, true);
      if (!m) m = { owner: OWNER, version: MANAGED_HINDSIGHT_VERSION, root: this.root, label: this.#label, port: await this.#port(), ...models, phase: "installing", commandId, serviceSetupStarted: false };
      else if (m.phase === "absent" || m.phase === "failed") {
        const wasAbsent = m.phase === "absent";
        if (!wasAbsent) await this.#stop(m);
        m = { ...m, version: MANAGED_HINDSIGHT_VERSION, ...models, phase: "installing", commandId, ...(wasAbsent ? { serviceSetupStarted: false } : {}) };
        delete m.verificationId;
      } else if (m.commandId !== commandId) fail("已有未完成的 Hindsight 安装，请重试原操作。");
      await this.#saveManifest(m);
      for (const dir of ["home", "cache", "cache/uv", "python"]) await this.#ensureDir(this.#p(dir));
      const prev = (await this.#regular(this.#rt())) ? await this.#runtime() : undefined;
      const env: Record<string, string> = { ...prev?.env };
      put(env, "HINDSIGHT_API_", {
        ...API_BASE, PORT: String(m.port), WORKER_ID: m.label,
        DATABASE_URL: prev?.env.HINDSIGHT_API_DATABASE_URL ?? `pg0://kulo:${randomBytes(32).toString("hex")}@${m.label.replace(/\./g, "-")}`,
      });
      put(env, "KULO_HINDSIGHT_", { PRIVATE_BANK: PR, SHARED_BANK: SH });
      for (const k of KEY_ROLES) env[`KULO_HINDSIGHT_${k}_API_KEY`] ??= randomBytes(32).toString("hex");
      this.#applyAllEnv(env, models, command);
      await this.#saveRuntime(env);
      if (!(await this.#regular(this.#log()))) await this.#write(this.#log(), "");
      try {
        await onProgress?.("检查安装环境");
        await this.#uv(["--version"]);
        const source = await this.#syncSource(false);
        await onProgress?.("安装 Hindsight 与本地检索模型");
        await this.#uv(["venv", "--no-project", "--no-config", "--managed-python", "--allow-existing", "--python", "3.12", this.#p("venv")], 300_000);
        await this.#uv(["pip", "install", "--no-config", "--python", this.#py(), `hindsight-api-slim[local-onnx,embedded-db]==${MANAGED_HINDSIGHT_VERSION}`, source], 1_800_000);
        m.serviceSetupStarted = true;
        await this.#saveManifest(m);
        await this.#installUnit(m);
        m.phase = "verifying";
        await this.#saveManifest(m);
        await onProgress?.("启动并验证长期记忆");
        return await this.#verify(m, await this.#start(m));
      } catch (err) {
        await this.#failManifest(m);
        throw err;
      }
    });
  }

  configure(command: HindsightServiceCommand): Promise<LocalHindsightConnection> {
    return this.#queue.run(async () => {
      const { commandId, onProgress } = command;
      this.#checkCmd(commandId);
      let m = await this.#manifest();
      if (!m) fail("本机尚未由 Kulo 部署 Hindsight。");
      if (m.phase === "absent") fail("本机 Hindsight 已卸载，请先重新部署。");
      const backupPath = this.#p("configuration-backup.json");
      if (m.commandId === commandId && m.phase === "ready") {
        if (await this.#regular(backupPath)) await fs.unlink(backupPath);
        return this.#connection(m, await this.#runtime());
      }
      if (await this.#regular(backupPath)) {
        const bk = await this.#readJson<{ owner: string; commandId: string; manifest: Manifest; runtime: RuntimeFile }>(backupPath, "模型配置恢复记录无效。");
        if (bk.owner !== OWNER || bk.commandId !== commandId || bk.manifest.root !== this.root
          || !SUPPORTED_MANIFEST_VERSIONS.has(bk.manifest.version) || bk.runtime.owner !== OWNER) fail("请先恢复上一次模型配置操作。");
        m = bk.manifest;
        await this.#restoreAndStart(m, bk.runtime, backupPath);
      }
      const before = await this.#runtime(), prevSub = subDefaults(m), models = this.#parseModels(command, prevSub);
      const reuse = <T extends { provider: string }>(cur: T, prev: T, fn: (v: T) => string, k?: string) =>
        k && prev.provider === cur.provider && fn(prev) === fn(cur) ? before.env[k] || undefined : undefined;
      const subKey = (k: "EMBEDDINGS" | "RERANKER", p: string) =>
        HINDSIGHT_SUB_SPECS[k].specs[p] ? `HINDSIGHT_API_${k}_${HINDSIGHT_SUB_SPECS[k].specs[p]!.envPrefix}_API_KEY` : undefined;
      const nextEnv = { ...before.env };
      put(nextEnv, "HINDSIGHT_API_", API_BASE);
      this.#applyAllEnv(nextEnv, models, {
        apiKey: command.apiKey ?? (models.model.provider !== "kulo" ? reuse(models.model, m.model, originForHindsightModel, "HINDSIGHT_API_LLM_API_KEY") : undefined),
        embeddingsApiKey: command.embeddingsApiKey ?? reuse(models.embeddings, prevSub.embeddings, originForHindsightEmbeddings, subKey("EMBEDDINGS", models.embeddings.provider)),
        rerankerApiKey: command.rerankerApiKey ?? reuse(models.reranker, prevSub.reranker, originForHindsightReranker, subKey("RERANKER", models.reranker.provider)),
      });
      await onProgress?.("更新记忆模型配置");
      if (m.version !== MANAGED_HINDSIGHT_VERSION) {
        m = await this.#upgradeManagedVenv(m, before, onProgress);
      } else if (models.model.provider === "kulo") {
        await this.#syncSource(true);
      }
      await this.#write(backupPath, JSON.stringify({ owner: OWNER, commandId, manifest: m, runtime: before }));
      await this.#saveRuntime(nextEnv);
      try {
        const conn = await this.#verify({ ...m, ...models, commandId, phase: "verifying" }, await this.#start(m));
        await fs.unlink(backupPath);
        return conn;
      } catch (err) {
        try { await this.#restoreAndStart(m, before, backupPath); }
        catch {
          await this.#failManifest(m);
          fail("新模型验证失败，旧配置已恢复，但服务恢复失败，请重试检查。");
        }
        throw err;
      }
    });
  }

  async #verify(m: Manifest, logOffset?: number): Promise<LocalHindsightConnection> {
    const runtime = await this.#runtime();
    const [router, worker, manager] = KEY_ROLES.map((k) => runtime.env[`KULO_HINDSIGHT_${k}_API_KEY`]!);
    await this.#ready(m, runtime, logOffset);
    for (const [tok, bank, method] of [[worker!, PR, "GET"], [router!, SH, "POST"]] as const) {
      if ((await this.#drain(m, tok, bankEp(bank, method === "GET" ? "documents?limit=1" : "memories"), method, method === "POST" ? {} : undefined)) !== 403) {
        fail("Hindsight 未通过主脑与 Worker 权限隔离验证。");
      }
    }
    const strategy = { retain_extraction_mode: "concise" };
    const cfgBase = {
      retain_extraction_mode: "concise", store_document_text: true, enable_observations: true, enable_auto_consolidation: true,
      retain_strategies: { document: strategy, conversation: strategy, worklog: strategy },
    };
    for (const [bank, mission] of [[PR, HINDSIGHT_RETAIN_MISSIONS.private], [SH, HINDSIGHT_RETAIN_MISSIONS.shared]] as const) {
      await this.#json(m, manager!, bankEp(bank, "config"), "PATCH", { updates: { ...cfgBase, retain_mission: mission } });
    }
    m.verificationId ??= randomUUID();
    await this.#saveManifest(m);
    const docId = `kulo-install-check-${m.verificationId}`, marker = `Kulo deployment verification ${docId}`;
    const wJson = (tail: string, method = "GET", body?: unknown, ms?: number) => this.#json(m, worker!, bankEp(SH, tail), method, body, ms);
    let submittedOp = m.verificationId, terminal = false;
    try {
      const accepted = await wJson("memories", "POST", { async: true, operation_id: submittedOp, items: [{
        content: `Kulo 安装验证项目的名称为「${marker}」，该项目由 Kulo 负责验证，验证语言是简体中文。`,
        document_id: docId, tags: ["application:kulo", "verification:installation"], observation_scopes: [["verification:installation"]],
      }] });
      if (typeof accepted.operation_id === "string") submittedOp = accepted.operation_id;
      await this.#pollUntil(this.#o.verificationTimeoutMs ?? 240_000, 1000, async () => {
        const st = String((await wJson(`operations/${enc(submittedOp)}`)).status);
        if (st === "completed") return (terminal = true);
        if (!["failed", "cancelled", "not_found"].includes(st)) return false;
        terminal = true;
        fail("Hindsight 模型未完成记忆提取，请检查模型兼容性和额度。");
      }, "Hindsight 记忆提取验证超时。");
      for (const [ep, query, max_tokens, ms, ok, errMsg] of [
        ["memories/recall", marker, 500, 30_000, (d: Record<string, unknown>) => Array.isArray(d.results) && JSON.stringify(d.results).includes(docId), "Hindsight 已处理验证记录，但尚不能查询读回。"],
        ["reflect", `查询安装验证标记：${marker}`, 300, 120_000, (d: Record<string, unknown>) => typeof d.text === "string" && d.text.includes(docId), "Hindsight 反思模型未返回带验证依据的结果。"],
      ] as const) if (!ok(await wJson(ep, "POST", { query, budget: "low", max_tokens, tags: ["verification:installation"], tags_match: "all_strict" }, ms))) fail(errMsg);
    } finally {
      for (const [ep, ok, kind] of [...(terminal ? [] : [[`operations/${enc(submittedOp)}`, [404, 409], "任务"] as const]), [`documents/${enc(docId)}`, [404], "材料"] as const]) {
        const status = await this.#drain(m, manager!, bankEp(SH, ep), "DELETE");
        if ((status < 200 || status >= 300) && !(ok as readonly number[]).includes(status)) fail(`Hindsight 验证${kind}清理失败，请重试原操作。`);
      }
      delete m.verificationId;
      await this.#saveManifest(m);
    }
    Object.assign(m, { phase: "ready", configuredAt: this.#now() });
    await this.#saveManifest(m);
    return this.#connection(m, runtime);
  }

  async #connection(m: Manifest, runtime: RuntimeFile): Promise<LocalHindsightConnection> {
    const status = await this.inspect();
    if (!status.running) fail("Hindsight 服务未运行，请重试检查。");
    return {
      ...status, model: m.model, ...subDefaults(m),
      routerApiKey: runtime.env.KULO_HINDSIGHT_ROUTER_API_KEY!,
      workerApiKey: runtime.env.KULO_HINDSIGHT_WORKER_API_KEY!,
      banks: { private: PR, shared: SH },
    };
  }
  verify(): Promise<LocalHindsightConnection> {
    return this.#queue.run(async () => {
      let m = await this.#manifest();
      if (!m) fail("没有可验证的本机 Hindsight 安装。");
      if (m.phase === "absent") fail("本机 Hindsight 已卸载，请先重新部署。");
      if (m.version !== MANAGED_HINDSIGHT_VERSION) {
        const runtime = await this.#runtime();
        m = await this.#upgradeManagedVenv({ ...m, phase: "verifying" }, runtime);
        try {
          return await this.#verify(m, await this.#start(m));
        } catch (err) {
          await this.#failManifest(m);
          throw err;
        }
      }
      return this.#verify(m);
    });
  }
  uninstall(command: { commandId: string; deleteData?: boolean; onProgress?: (phase: string) => void | Promise<void> }): Promise<LocalHindsightStatus> {
    return this.#queue.run(async () => {
      const { commandId, deleteData, onProgress } = command;
      this.#checkCmd(commandId, false);
      const m = await this.#manifest();
      if (!m || m.phase === "absent") {
        if (m && deleteData) await this.#removeRoot(m);
        return this.inspect();
      }
      await onProgress?.("停止本机记忆服务");
      const early = m.serviceSetupStarted === false && ["installing", "failed"].includes(m.phase) && !(await this.#unitOwned(m));
      await this.#stop(m);
      if (!early && (await fs.access(this.#py()).then(() => true, (e) => (errCode(e) === "ENOENT" ? false : Promise.reject(e))))) {
        await this.#cmd(this.#py(), [...this.#managedArgs(), "--stop-database"]);
      }
      if (await this.#unitOwned(m)) await fs.unlink(this.#unitPath(m));
      if (this.#platform() === "linux") await this.#sysctl(["daemon-reload"]);
      if (deleteData) await this.#removeRoot(m);
      else {
        if (await this.#regular(this.#rt())) {
          const runtime = await this.#runtime();
          for (const k of Object.keys(runtime.env)) if (k.endsWith("_API_KEY")) delete runtime.env[k];
          await this.#saveRuntime(runtime.env);
        }
        for (const dir of ["venv", "source", "python", "cache", "home/.cache", "configuration-backup.json"]) await fs.rm(this.#p(dir), { recursive: true, force: true });
        Object.assign(m, { version: MANAGED_HINDSIGHT_VERSION, phase: "absent", commandId });
        await this.#saveManifest(m);
      }
      return { ...(await this.inspect()), installed: false, running: false, phase: "absent" };
    });
  }
}
