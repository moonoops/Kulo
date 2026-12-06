import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type {
  HindsightEmbeddingsModel, HindsightEmbeddingsProvider, HindsightModelProvider,
  HindsightRerankerModel, HindsightRerankerProvider, HindsightServiceModel,
} from "@kulo/protocol";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { buildAugmentedHostPath } from "./host-path.js";
import { MEMORY_LLM_BRIDGE_FILENAME } from "./memory-llm-bridge.js";
import { HINDSIGHT_RETAIN_MISSIONS } from "./prompts.js";

export const MANAGED_HINDSIGHT_VERSION = "1.2.1";
const OWNER = "kulo-managed-hindsight-v1";
const KULO_BRIDGE = "kulo_hindsight.bridge:KuloBridgeLLM";
const SECRET_KEYS = new Set(["apikey", "api_key", "secret", "token", "key", "password", "authorization"]);
const PROXY_ENV = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "TMPDIR",
] as const;

export const MODEL_DEFAULT_URLS: Record<Exclude<HindsightModelProvider, "kulo">, string> = {
  openai: "https://api.openai.com", anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com", groq: "https://api.groq.com", ollama: "http://localhost:11434",
};
export interface RemoteServiceProviderSpec {
  envPrefix: string; defaultModel: string; defaultUrl: string; hasBaseUrl?: boolean; dimsKey?: string;
}
const rs = (
  envPrefix: string, defaultModel: string, defaultUrl: string, hasBaseUrl?: boolean, dimsKey?: string,
): RemoteServiceProviderSpec => compact({ envPrefix, defaultModel, defaultUrl, hasBaseUrl, dimsKey });

export const EMBEDDINGS_REMOTE_SPECS: Partial<Record<HindsightEmbeddingsProvider, RemoteServiceProviderSpec>> = {
  openai: rs("OPENAI", "text-embedding-3-small", "https://api.openai.com", true, "HINDSIGHT_API_EMBEDDINGS_OPENAI_DIMENSIONS"),
  google: rs("GEMINI", "gemini-embedding-001", "https://generativelanguage.googleapis.com", false, "HINDSIGHT_API_EMBEDDINGS_GEMINI_OUTPUT_DIMENSIONALITY"),
  cohere: rs("COHERE", "embed-multilingual-v3.0", "https://api.cohere.com", true, "HINDSIGHT_API_EMBEDDINGS_COHERE_OUTPUT_DIMENSIONS"),
};
export const RERANKER_REMOTE_SPECS: Partial<Record<HindsightRerankerProvider, RemoteServiceProviderSpec>> = {
  cohere: rs("COHERE", "rerank-multilingual-v3.0", "https://api.cohere.com", true),
  siliconflow: rs("SILICONFLOW", "BAAI/bge-reranker-v2-m3", "https://api.siliconflow.cn", true),
  alibaba: rs("ALIBABA", "qwen3-rerank", "https://dashscope.aliyuncs.com"),
  zeroentropy: rs("ZEROENTROPY", "zerank-2", "https://api.zeroentropy.dev", true),
};
const PROVIDERS = new Set(["kulo", ...Object.keys(MODEL_DEFAULT_URLS)]);
const EMB_PROVIDERS = new Set(["onnx", "tei", ...Object.keys(EMBEDDINGS_REMOTE_SPECS)]);
const RR_PROVIDERS = new Set(["onnx", "rrf", "tei", ...Object.keys(RERANKER_REMOTE_SPECS)]);

export const DEFAULT_LOCAL_EMBEDDINGS: HindsightEmbeddingsModel = { provider: "onnx", model: "intfloat/multilingual-e5-small", dimensions: 384 };
export const DEFAULT_LOCAL_RERANKER: HindsightRerankerModel = { provider: "onnx", model: "hindsight-ai/hs-rerank-1" };
export const ONNX_EMBEDDINGS_MODEL_ALIASES: Readonly<Record<string, string>> = { "BAAI/bge-small-zh-v1.5": "Xenova/bge-small-zh-v1.5" };
export const ONNX_RERANKER_MODEL_ALIASES: Readonly<Record<string, string>> = { "BAAI/bge-reranker-v2-m3": "onnx-community/bge-reranker-v2-m3-ONNX" };
export const normalizeOnnxEmbeddingsModel = (m: string) => ONNX_EMBEDDINGS_MODEL_ALIASES[m] ?? m;
export const normalizeOnnxRerankerModel = (m: string) => ONNX_RERANKER_MODEL_ALIASES[m] ?? m;

const SUB_SPECS = {
  EMBEDDINGS: {
    specs: EMBEDDINGS_REMOTE_SPECS as Partial<Record<string, RemoteServiceProviderSpec>>,
    defOnnx: DEFAULT_LOCAL_EMBEDDINGS.model!, norm: normalizeOnnxEmbeddingsModel, label: "向量模型（Embedding）",
  },
  RERANKER: {
    specs: RERANKER_REMOTE_SPECS as Partial<Record<string, RemoteServiceProviderSpec>>,
    defOnnx: DEFAULT_LOCAL_RERANKER.model!, norm: normalizeOnnxRerankerModel, label: "重排模型（Rerank）",
  },
} as const;

const STARTUP_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:NO_SUCHFILE|NoSuchFile).*\.onnx\b|\.onnx\b.*(?:NO_SUCHFILE|NoSuchFile)/is, "所选本机 ONNX 模型仓库缺少 onnx/model.onnx 文件，请更换模型后重试。"],
  [/Configured ONNX embedding dimension/i, "向量模型维度与所选 ONNX 模型实际输出维度不一致，请留空自动检测或更正后重试。"],
  [/ONNX reranker .* expected 1 or 2/i, "所选本机 ONNX 重排模型输出格式不受支持，请更换其他重排模型。"],
  [/RepositoryNotFoundError|EntryNotFoundError|GatedRepoError|LocalEntryNotFoundError/i, "无法下载所选本机 ONNX 模型，请检查模型名称与网络后重试。"],
  [/Address already in use|Errno (?:48|98)\b/i, "Hindsight 本机服务监听端口已被占用，请重试部署。"],
  [/ModuleNotFoundError|ImportError/i, "Hindsight 运行环境缺少依赖组件，请卸载（可保留数据）后重新部署。"],
  [/Kulo memory bridge|KULO_HINDSIGHT_MODEL_PROVIDER_ID/i, "Hindsight 无法连接 Kulo 模型桥接服务，请检查所选理解模型后重试。"],
];

export function diagnoseHindsightStartupFailure(logSlice: string): string | undefined {
  const n = logSlice ? logSlice.split("Application startup failed. Exiting.").length - 1 : 0;
  if (n <= 0) return undefined;
  return STARTUP_RULES.find(([re]) => re.test(logSlice))?.[1]
    ?? (n >= 2 ? "Hindsight 启动失败并提前退出，请检查模型配置与服务日志后重试。" : undefined);
}

export class HindsightServiceError extends Error {
  constructor(message: string) { super(message); this.name = "HindsightServiceError"; }
}
class MissingMetaError extends HindsightServiceError {}
function fail(msg: string): never { throw new HindsightServiceError(msg); }

export type LocalHindsightModel = HindsightServiceModel;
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
interface Manifest {
  owner: typeof OWNER; version: string; root: string; label: string; port: number;
  model: LocalHindsightModel; embeddings?: HindsightEmbeddingsModel; reranker?: HindsightRerankerModel;
  phase: LocalHindsightStatus["phase"]; commandId: string;
  configuredAt?: number; verificationId?: string; serviceSetupStarted?: boolean;
}
type RuntimeFile = { owner: typeof OWNER; env: Record<string, string> };
export interface HindsightLocalServiceOptions {
  stateDir: string; bridgeFile?: string; integrationDir?: string; platform?: string; homeDir?: string;
  deviceName?: string; run?: HindsightProcessRunner; fetch?: typeof fetch; now?: () => number;
  sleep?: (ms: number) => Promise<void>; readinessTimeoutMs?: number; verificationTimeoutMs?: number;
}

const xml = (v: string) =>
  v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const systemd = (v: string) => `"${v.replace(/%/g, "%%").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const bankEp = (bank: string, tail: string) => `/v1/default/banks/${bank}/${tail}`;
const errCode = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;

export const originForHindsightModel = (m: LocalHindsightModel) =>
  m.provider === "kulo" ? `kulo:${m.connectionId ?? ""}` : new URL(m.baseUrl || MODEL_DEFAULT_URLS[m.provider]).origin;
export const originForHindsightEmbeddings = (m: HindsightEmbeddingsModel) =>
  m.provider === "onnx" ? "onnx" : new URL(m.baseUrl || EMBEDDINGS_REMOTE_SPECS[m.provider]!.defaultUrl).origin;
export const originForHindsightReranker = (m: HindsightRerankerModel) =>
  m.provider === "onnx" || m.provider === "rrf" ? m.provider : new URL(m.baseUrl || RERANKER_REMOTE_SPECS[m.provider]!.defaultUrl).origin;

export function validateHindsightServicePayloads(opts: {
  parseUrl: (raw: string, label: string) => string;
  parseId?: (raw: unknown, label: string) => string;
  makeError: (code: string, msg: string) => Error;
  strictKeys?: boolean; applyDefaults?: boolean;
}) {
  const { parseUrl, parseId, makeError, strictKeys, applyDefaults } = opts, maxName = strictKeys ? 240 : 200;
  const parseEntry = <P extends string>(raw: unknown, cfg: {
    code: string; label: string; providers: ReadonlySet<string>; reqModel?: boolean; allowDims?: boolean;
    specs?: Partial<Record<P, RemoteServiceProviderSpec>>;
    def?: { provider: P; model?: string; dimensions?: number }; norm?: (m: string) => string;
  }) => {
    function bad(msg: string): never { throw makeError(cfg.code, msg); }
    const str = (val: unknown, max: number, msg: string) => {
      if (val === undefined) return undefined;
      if (typeof val !== "string" || val.length > max || /[\x00-\x1f\x7f]/.test(val)) bad(msg);
      return val.trim() || undefined;
    };
    if (raw === undefined && applyDefaults && cfg.def) return { ...cfg.def };
    if (!isRecord(raw)) bad(`${cfg.label}配置无效。`);
    if (strictKeys) {
      const ok = ["provider", "model", "baseUrl", "connectionId", ...(cfg.allowDims ? ["dimensions"] : [])];
      const ks = Object.keys(raw);
      if (ks.some((k) => SECRET_KEYS.has(k.toLowerCase()))) bad(`${cfg.label}配置不能包含密钥；密钥请使用保密输入。`);
      if (ks.some((k) => !ok.includes(k))) bad(`${cfg.label}配置包含不支持的字段。`);
    }
    if (typeof raw.provider !== "string" || !cfg.providers.has(raw.provider)) bad(`不支持的${cfg.label}供应商。`);
    const provider = raw.provider as P;
    const rawName = str(raw.model, maxName, cfg.reqModel ? "请填写有效的记忆理解模型名称。" : `${cfg.label}名称无效。`);
    if (cfg.reqModel && !rawName) bad("请填写有效的记忆理解模型名称。");
    if (provider === "kulo") {
      const cid = parseId ? parseId(raw.connectionId, "模型连接") : str(raw.connectionId, 160, "请选择有效的 Kulo 模型连接。");
      if (!cid) bad("使用 Kulo 已配置模型时必须提供 connectionId。");
      return { provider, model: rawName!, connectionId: cid };
    }
    const baseUrl = typeof raw.baseUrl === "string" && raw.baseUrl.trim()
      ? parseUrl(raw.baseUrl, cfg.reqModel ? "模型地址" : `${cfg.label}地址`) : undefined;
    if (provider === "tei" && !baseUrl) bad(`TEI ${cfg.label}必须填写服务地址。`);
    let dimensions: number | undefined;
    if (cfg.allowDims && raw.dimensions !== undefined) {
      dimensions = typeof raw.dimensions === "number" ? (applyDefaults ? Math.trunc(raw.dimensions) : raw.dimensions) : NaN;
      if (!Number.isSafeInteger(dimensions) || dimensions < 32 || dimensions > 8192) bad("向量维度必须在 32 到 8192 之间。");
    }
    const picked = rawName ?? (applyDefaults && cfg.def ? (provider === "onnx" ? cfg.def.model : cfg.specs?.[provider]?.defaultModel) : undefined);
    const model = provider === "onnx" && picked && cfg.norm ? cfg.norm(picked) : picked;
    if (cfg.allowDims && applyDefaults && dimensions === undefined && provider === "onnx" && model === cfg.def?.model) dimensions = cfg.def?.dimensions;
    const connectionId = raw.connectionId
      ? (parseId ? parseId(raw.connectionId, cfg.reqModel ? "模型连接" : `${cfg.label}连接`) : String(raw.connectionId)) : undefined;
    return compact({ provider, model, baseUrl, connectionId, dimensions });
  };
  return {
    model: (raw: unknown) => parseEntry<HindsightModelProvider>(raw, { code: "invalid_memory_model", label: "理解模型", providers: PROVIDERS, reqModel: true }) as LocalHindsightModel,
    embeddings: (raw: unknown) => parseEntry<HindsightEmbeddingsProvider>(raw, {
      code: "invalid_memory_embeddings", label: "向量模型（Embedding）", providers: EMB_PROVIDERS,
      specs: EMBEDDINGS_REMOTE_SPECS, def: DEFAULT_LOCAL_EMBEDDINGS, norm: normalizeOnnxEmbeddingsModel, allowDims: true,
    }) as HindsightEmbeddingsModel,
    reranker: (raw: unknown) => parseEntry<HindsightRerankerProvider>(raw, {
      code: "invalid_memory_reranker", label: "重排模型（Rerank）", providers: RR_PROVIDERS,
      specs: RERANKER_REMOTE_SPECS, def: DEFAULT_LOCAL_RERANKER, norm: normalizeOnnxRerankerModel,
    }) as HindsightRerankerModel,
  };
}

function cleanServiceUrl(raw: string, label: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { fail(`${label}无效。`); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    fail(`${label}必须是不含凭据、查询参数的 HTTP(S) 地址。`);
  }
  if (url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) fail(`远端${label}必须使用 HTTPS。`);
  return url.toString().replace(/\/+$/, "");
}

const localVal = validateHindsightServicePayloads({
  parseUrl: cleanServiceUrl, makeError: (_c, msg) => new HindsightServiceError(msg), applyDefaults: true,
});

function runProcess(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) {
  return new Promise<{ code: number; stdout?: string; stderr?: string }>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], shell: false, detached: process.platform !== "win32",
    });
    let stdout = "", stderr = "", killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (sig: NodeJS.Signals) => {
      try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig); else child.kill(sig); }
      catch (err) { if (errCode(err) !== "ESRCH") child.kill(sig); }
    };
    const timer = setTimeout(() => { kill("SIGTERM"); killTimer = setTimeout(() => kill("SIGKILL"), 5000); }, options.timeoutMs);
    const done = (fn: () => void) => { clearTimeout(timer); clearTimeout(killTimer); fn(); };
    child.stdout.on("data", (c) => { stdout = (stdout + String(c)).slice(-16_384); });
    child.stderr.on("data", (c) => { stderr = (stderr + String(c)).slice(-16_384); });
    child.once("error", (err) => done(() => reject(err)));
    child.once("close", (code) => done(() => resolve({ code: code ?? -1, stdout, stderr })));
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
  #home = () => this.#o.homeDir ?? os.homedir();
  #now = () => (this.#o.now ?? Date.now)();
  #sleep = (ms: number) => (this.#o.sleep ? this.#o.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));
  #endpoint = (m?: Manifest) => `http://127.0.0.1:${m?.port ?? 8888}`;
  #unitPath = (m: Manifest) => this.#platform() === "darwin"
    ? path.join(this.#home(), "Library", "LaunchAgents", `${m.label}.plist`)
    : path.join(this.#home(), ".config", "systemd", "user", `${m.label}.service`);

  async #regular(file: string): Promise<boolean> {
    try {
      if ((await fs.lstat(file)).isSymbolicLink()) fail("Hindsight 托管路径不能是符号链接。");
      return true;
    } catch (err) { if (errCode(err) === "ENOENT") return false; throw err; }
  }

  async #write(file: string, value: string): Promise<void> {
    await this.#regular(file);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, value, { mode: 0o600, flag: "wx" });
    await fs.rename(tmp, file);
    await fs.chmod(file, 0o600);
  }
  #saveManifest = (v: Manifest) => this.#write(this.#p("manifest.json"), JSON.stringify(v, null, 2));
  #saveRuntime = (env: Record<string, string>) => this.#write(this.#rt(), JSON.stringify({ owner: OWNER, env }));

  async #readJson<T>(file: string, missingMsg: string, badMsg = missingMsg): Promise<T> {
    if (!(await this.#regular(file))) throw new MissingMetaError(missingMsg);
    try { return JSON.parse(await fs.readFile(file, "utf8")) as T; }
    catch (err) { if (errCode(err) === "ENOENT") throw new MissingMetaError(missingMsg); fail(badMsg); }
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
      || !Number.isInteger(v.port) || v.port < 1024 || v.port > 65535 || v.version !== MANAGED_HINDSIGHT_VERSION) {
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
    if (build) { env.RUSTUP_HOME = process.env.RUSTUP_HOME || path.join(hostHome, ".rustup"); env.CARGO_HOME = cargoHome; }
    return env;
  }

  async #cmd(command: string, args: string[], timeoutMs = 60_000, allowed = [0]) {
    const base = path.basename(command);
    let value: Awaited<ReturnType<HindsightProcessRunner>>;
    try {
      value = await (this.#o.run ?? runProcess)(command, args, {
        cwd: this.root, env: this.#environment(["uv", "rustc", "cargo"].includes(base)), timeoutMs,
      });
    } catch (err) {
      if (base === "uv") {
        fail(errCode(err) === "ENOENT"
          ? "本机未检测到 uv（Python 环境管理工具），请先安装 uv（例如执行 brew install uv）后重试。"
          : "无法启动 uv，请检查本机 uv 安装及执行权限后重试。");
      }
      fail(`无法运行 ${base}，请检查本机安装环境。`);
    }
    if (!allowed.includes(value.code)) fail(`Hindsight ${base} 操作未完成（退出码 ${value.code}）。`);
    return value;
  }
  #sysctl = (args: string[], ms?: number, ok?: number[]) => this.#cmd("systemctl", ["--user", ...args], ms, ok);

  async #unitOwned(m: Manifest): Promise<boolean> {
    const file = this.#unitPath(m);
    if (!(await this.#regular(file))) return false;
    const content = await fs.readFile(file, "utf8");
    const marker = this.#platform() === "darwin" ? xml(this.root) : this.root.replace(/%/g, "%%");
    if (!content.includes(OWNER) || !content.includes(marker)) fail("系统服务不属于当前 Kulo 安装，未作修改。");
    return true;
  }

  async #installUnit(m: Manifest) {
    await this.#unitOwned(m);
    const file = this.#unitPath(m), darwin = this.#platform() === "darwin";
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await this.#regular(path.dirname(file));
    const args = [this.#py(), "-m", "kulo_hindsight.managed", "--config", this.#rt()];
    const entries = Object.entries({ ...this.#environment(), ...(darwin ? { KULO_MANAGED_SERVICE: OWNER } : {}) })
      .filter((e): e is [string, string] => typeof e[1] === "string");
    const body = darwin
      ? `<?xml version="1.0" encoding="UTF-8"?>\n`
        + `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n`
        + `<plist version="1.0"><dict><key>Label</key><string>${xml(m.label)}</string><key>Comment</key><string>${OWNER}</string>\n`
        + `<key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>\n`
        + `<key>WorkingDirectory</key><string>${xml(this.root)}</string>\n`
        + `<key>EnvironmentVariables</key><dict>${entries.map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join("")}</dict>\n`
        + `<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>15</integer>\n`
        + `<key>StandardOutPath</key><string>${xml(this.#log())}</string><key>StandardErrorPath</key><string>${xml(this.#log())}</string></dict></plist>\n`
      : `[Unit]\nDescription=Kulo Hindsight (${OWNER})\n[Service]\nType=simple\n`
        + `WorkingDirectory=${systemd(this.root)}\nExecStart=${args.map(systemd).join(" ")}\n`
        + `${entries.map(([k, v]) => `Environment=${systemd(`${k}=${v}`)}`).join("\n")}\n`
        + `Restart=on-failure\nRestartSec=15\nUMask=0077\n[Install]\nWantedBy=default.target\n`;
    await this.#write(file, body);
  }

  async #start(m: Manifest) {
    if (this.#platform() === "darwin") {
      await this.#stop(m);
      await this.#cmd("launchctl", ["bootstrap", `gui/${process.getuid?.() ?? 0}`, this.#unitPath(m)]);
      return;
    }
    const svc = `${m.label}.service`;
    for (const a of [["daemon-reload"], ["enable", "--now", svc], ["restart", svc]]) await this.#sysctl(a);
  }

  async #stop(m: Manifest) {
    const unitPresent = await this.#unitOwned(m);
    if (!unitPresent && m.serviceSetupStarted === false) return;
    if (this.#platform() === "darwin") {
      const target = `gui/${process.getuid?.() ?? 0}/${m.label}`;
      await this.#cmd("launchctl", ["bootout", target], 30_000, [0, 3, 5, 113]);
      for (const t0 = this.#now(); this.#now() - t0 < 30_000; await this.#sleep(100)) {
        if ((await this.#cmd("launchctl", ["print", target], 5000, [0, 113])).code === 113) return;
      }
      fail("Hindsight 系统服务尚未停止，请稍后重试原操作。");
    }
    const svc = `${m.label}.service`;
    await (unitPresent ? this.#sysctl(["disable", "--now", svc]) : this.#sysctl(["stop", svc], 30_000, [0, 5]));
  }

  #req(m: Manifest, token: string, suffix: string, method = "GET", body?: unknown, timeoutMs = 15_000): Promise<Response> {
    return (this.#o.fetch ?? fetch)(`${this.#endpoint(m)}${suffix}`, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs), redirect: "error",
    });
  }

  async #json(m: Manifest, token: string, suffix: string, method = "GET", body?: unknown, timeoutMs = 15_000) {
    const res = await this.#req(m, token, suffix, method, body, timeoutMs);
    if (!res.ok) { await res.body?.cancel(); fail(`Hindsight 验证失败（HTTP ${res.status}）。`); }
    return (await res.json()) as Record<string, unknown>;
  }

  async #probeAccess(m: Manifest, runtime: RuntimeFile, timeoutMs: number): Promise<boolean> {
    try {
      const res = await this.#req(m, runtime.env.KULO_HINDSIGHT_ROUTER_API_KEY!, "/v1/kulo/access", "GET", undefined, timeoutMs);
      if (!res.ok) { await res.body?.cancel(); return false; }
      return ((await res.json()) as { policyVersion?: number }).policyVersion === 1;
    } catch { return false; }
  }

  #logSize = () => fs.stat(this.#log()).then((s) => s.size, () => 0);

  async #readLogSince(offset: number): Promise<string> {
    let h: fs.FileHandle | undefined;
    try {
      h = await fs.open(this.#log(), "r");
      const { size } = await h.stat(), len = Math.min(size - (size < offset ? 0 : offset), 65_536);
      if (len <= 0) return "";
      const buf = Buffer.alloc(len), { bytesRead } = await h.read(buf, 0, len, size - len);
      return buf.subarray(0, bytesRead).toString("utf8");
    } catch { return ""; } finally { await h?.close().catch(() => {}); }
  }

  async #ready(m: Manifest, runtime: RuntimeFile, logOffset?: number) {
    for (const t0 = this.#now(), max = this.#o.readinessTimeoutMs ?? 600_000; this.#now() - t0 < max; await this.#sleep(1000)) {
      if (await this.#probeAccess(m, runtime, 3000)) return;
      const diag = logOffset !== undefined ? diagnoseHindsightStartupFailure(await this.#readLogSince(logOffset)) : undefined;
      if (diag) fail(diag);
    }
    fail("Hindsight 未在时限内启动，请检查托管服务日志后重试。");
  }

  #status(m: Manifest | undefined, running = false): LocalHindsightStatus {
    const phase: LocalHindsightStatus["phase"] = !m ? "absent" : m.phase === "ready" ? (running ? "ready" : "stopped") : m.phase;
    return compact({
      installed: phase === "ready" || phase === "stopped", running, platform: this.#platform(),
      deviceName: this.#o.deviceName ?? os.hostname(), endpoint: this.#endpoint(m), version: MANAGED_HINDSIGHT_VERSION,
      model: m?.model,
      embeddings: m ? (m.embeddings ?? { ...DEFAULT_LOCAL_EMBEDDINGS }) : undefined,
      reranker: m ? (m.reranker ?? { ...DEFAULT_LOCAL_RERANKER }) : undefined,
      dataDirectory: this.#p("home"), phase,
    });
  }
  #removed = (epoch: number) =>
    this.#removalStatus && (this.#removing || epoch !== this.#removalEpoch) ? { ...this.#removalStatus } : undefined;

  async inspect(): Promise<LocalHindsightStatus> {
    const epoch = this.#removalEpoch;
    if (this.#removed(epoch)) return this.#removed(epoch)!;
    try {
      const m = await this.#manifest();
      if (this.#removed(epoch)) return this.#removed(epoch)!;
      const running = Boolean(
        m && m.phase !== "absent" && (await this.#regular(this.#rt())) && (await this.#probeAccess(m, await this.#runtime(), 2000)),
      );
      return this.#removed(epoch) ?? this.#status(m, running);
    } catch (err) {
      const removed = this.#removed(epoch);
      if (removed && (err instanceof MissingMetaError || errCode(err) === "ENOENT")) return removed;
      throw err;
    }
  }

  async #removeRoot(m: Manifest): Promise<void> {
    await this.#regular(this.root);
    this.#removalEpoch++; this.#removing = true;
    this.#removalStatus = this.#status({ ...m, phase: m.phase === "absent" ? "absent" : "stopped" });
    try { await fs.rm(this.root, { recursive: true }); this.#removalStatus = this.#status(undefined); }
    catch (err) { this.#removalStatus = { ...this.#removalStatus, phase: "failed", error: "Hindsight 托管目录未能完整删除。" }; throw err; }
    finally { this.#removing = false; }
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
    const pfx = `HINDSIGHT_API_${kind}_`, { specs, defOnnx, norm, label } = SUB_SPECS[kind];
    for (const k of Object.keys(target)) if (k.startsWith(pfx)) delete target[k];
    target[`${pfx}PROVIDER`] = cfg.provider;
    if (cfg.provider === "onnx") {
      const id = norm(cfg.model || defOnnx);
      target[`${pfx}ONNX_MODEL_ID`] = id; target[`${pfx}ONNX_THREADS`] = "2";
      if (kind === "EMBEDDINGS") {
        if (cfg.dimensions !== undefined) target[`${pfx}ONNX_DIMENSIONS`] = String(cfg.dimensions);
        if (/\/bge-/i.test(id)) Object.assign(target, { [`${pfx}ONNX_POOLING`]: "cls", [`${pfx}ONNX_QUERY_PREFIX`]: "", [`${pfx}ONNX_PASSAGE_PREFIX`]: "" });
      }
    } else if (cfg.provider === "tei") target[`${pfx}TEI_URL`] = cfg.baseUrl!;
    else if (cfg.provider !== "rrf") {
      this.#checkKey(apiKey, label, true);
      const spec = specs[cfg.provider]!;
      target[`${pfx}${spec.envPrefix}_API_KEY`] = apiKey!.trim();
      target[`${pfx}${spec.envPrefix}_MODEL`] = cfg.model || spec.defaultModel;
      if (spec.hasBaseUrl && cfg.baseUrl) target[`${pfx}${spec.envPrefix}_BASE_URL`] = cfg.baseUrl;
      if (spec.dimsKey && cfg.dimensions !== undefined) target[spec.dimsKey] = String(cfg.dimensions);
    }
  }

  #applyAllEnv(
    target: Record<string, string>,
    models: { model: LocalHindsightModel; embeddings: HindsightEmbeddingsModel; reranker: HindsightRerankerModel },
    keys: { apiKey?: string; embeddingsApiKey?: string; rerankerApiKey?: string },
  ): void {
    const { model, embeddings, reranker } = models;
    Object.assign(target, {
      HINDSIGHT_API_RETAIN_MAX_COMPLETION_TOKENS: "16000", HINDSIGHT_API_LLM_MAX_CONCURRENT: "2", HINDSIGHT_API_LLM_MODEL: model.model,
    });
    if (model.provider === "kulo") {
      Object.assign(target, {
        HINDSIGHT_API_LLM_PROVIDER: KULO_BRIDGE, HINDSIGHT_API_LLM_API_KEY: "", HINDSIGHT_API_LLM_BASE_URL: "",
        KULO_HINDSIGHT_MODEL_PROVIDER_ID: model.connectionId!,
        KULO_HINDSIGHT_BRIDGE_FILE: this.#o.bridgeFile ?? path.join(path.resolve(this.#o.stateDir), MEMORY_LLM_BRIDGE_FILENAME),
      });
    } else {
      this.#checkKey(keys.apiKey, "Hindsight 模型", model.provider !== "ollama");
      delete target.KULO_HINDSIGHT_MODEL_PROVIDER_ID; delete target.KULO_HINDSIGHT_BRIDGE_FILE;
      Object.assign(target, { HINDSIGHT_API_LLM_PROVIDER: model.provider, HINDSIGHT_API_LLM_API_KEY: keys.apiKey ?? "", HINDSIGHT_API_LLM_BASE_URL: model.baseUrl ?? "" });
    }
    this.#applySubEnv(target, "EMBEDDINGS", embeddings, keys.embeddingsApiKey);
    this.#applySubEnv(target, "RERANKER", reranker, keys.rerankerApiKey);
  }

  async #syncSource(installVenv = false): Promise<string> {
    const src = this.#o.integrationDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../integrations/hindsight");
    const dst = this.#p("source");
    await this.#regular(dst);
    if (installVenv) {
      const want = await fs.readFile(path.join(src, "pyproject.toml"), "utf8");
      const have = (await this.#regular(path.join(dst, "pyproject.toml"))) ? await fs.readFile(path.join(dst, "pyproject.toml"), "utf8") : "";
      if (want === have && (await this.#regular(path.join(dst, "src", "kulo_hindsight", "bridge.py")))) return dst;
    }
    await fs.mkdir(dst, { recursive: true, mode: 0o700 });
    await fs.cp(path.join(src, "src"), path.join(dst, "src"), {
      recursive: true, dereference: false, filter: (f) => !f.includes("__pycache__") && !f.endsWith(".pyc"),
    });
    await fs.copyFile(path.join(src, "pyproject.toml"), path.join(dst, "pyproject.toml"));
    if (installVenv) await this.#cmd("uv", ["pip", "install", "--no-config", "--no-deps", "--python", this.#py(), dst], 300_000);
    return dst;
  }

  async #startAndVerify(m: Manifest, verifyTarget: Manifest = m): Promise<LocalHindsightConnection> {
    const off = await this.#logSize();
    await this.#start(m);
    return this.#verify(verifyTarget, off);
  }
  async #restoreAndStart(m: Manifest, runtime: RuntimeFile, backupPath: string) {
    await this.#write(this.#rt(), JSON.stringify(runtime));
    await this.#saveManifest(m);
    const off = await this.#logSize();
    await this.#start(m);
    await this.#ready(m, runtime, off);
    await fs.unlink(backupPath);
  }
  async #failManifest(m: Manifest) {
    if (m.serviceSetupStarted) await this.#stop(m).catch(() => {});
    m.phase = "failed";
    await this.#saveManifest(m);
  }

  deploy(command: HindsightServiceCommand): Promise<LocalHindsightConnection> {
    return this.#queue.run(async () => {
      this.#checkCmd(command.commandId);
      const models = { model: localVal.model(command.model), embeddings: localVal.embeddings(command.embeddings), reranker: localVal.reranker(command.reranker) };
      this.#applyAllEnv({}, models, command);

      let m = await this.#manifest();
      if (m?.phase === "ready") {
        if (m.commandId !== command.commandId) fail("本机已由 Kulo 部署 Hindsight，请使用配置服务。");
        return this.#connection(m, await this.#runtime());
      }
      await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
      await this.#regular(this.root);
      await fs.chmod(this.root, 0o700);
      if (!m) {
        m = {
          owner: OWNER, version: MANAGED_HINDSIGHT_VERSION, root: this.root, label: this.#label,
          port: await this.#port(), ...models, phase: "installing", commandId: command.commandId, serviceSetupStarted: false,
        };
      } else if (m.phase === "absent" || m.phase === "failed") {
        if (m.phase === "failed") await this.#stop(m);
        m = { ...m, ...models, phase: "installing", commandId: command.commandId, ...(m.phase === "absent" ? { serviceSetupStarted: false } : {}) };
        delete m.verificationId;
      } else if (m.commandId !== command.commandId) fail("已有未完成的 Hindsight 安装，请重试原操作。");
      await this.#saveManifest(m);

      for (const dir of ["home", "cache", "cache/uv", "python"]) {
        await this.#regular(this.#p(dir));
        await fs.mkdir(this.#p(dir), { recursive: true, mode: 0o700 });
      }
      const prev = (await this.#regular(this.#rt())) ? await this.#runtime() : undefined;
      const key = (k: string) => prev?.env[k] ?? randomBytes(32).toString("hex");
      const env: Record<string, string> = {
        ...prev?.env,
        KULO_HINDSIGHT_ROUTER_API_KEY: key("KULO_HINDSIGHT_ROUTER_API_KEY"),
        KULO_HINDSIGHT_WORKER_API_KEY: key("KULO_HINDSIGHT_WORKER_API_KEY"),
        KULO_HINDSIGHT_MANAGEMENT_API_KEY: key("KULO_HINDSIGHT_MANAGEMENT_API_KEY"),
        KULO_HINDSIGHT_PRIVATE_BANK: "kulo-core", KULO_HINDSIGHT_SHARED_BANK: "kulo-shared",
        HINDSIGHT_API_DATABASE_URL: prev?.env.HINDSIGHT_API_DATABASE_URL ?? `pg0://kulo:${randomBytes(32).toString("hex")}@${m.label.replace(/\./g, "-")}`,
        HINDSIGHT_API_HOST: "127.0.0.1", HINDSIGHT_API_PORT: String(m.port), HINDSIGHT_API_WORKER_ID: m.label,
        HINDSIGHT_API_MCP_ENABLED: "false", HINDSIGHT_API_LLM_TRACE_ENABLED: "false", HINDSIGHT_API_LOG_LEVEL: "WARNING",
        HINDSIGHT_API_WORKER_MAX_SLOTS: "2", HINDSIGHT_API_WORKER_CONSOLIDATION_RESERVED_SLOTS: "1",
      };
      this.#applyAllEnv(env, models, command);
      await this.#saveRuntime(env);
      if (!(await this.#regular(this.#log()))) await this.#write(this.#log(), "");

      try {
        await command.onProgress?.("检查安装环境");
        await this.#cmd("uv", ["--version"]);
        const source = await this.#syncSource(false);
        await command.onProgress?.("安装 Hindsight 与本地检索模型");
        await this.#cmd("uv", ["venv", "--no-project", "--no-config", "--managed-python", "--allow-existing", "--python", "3.12", this.#p("venv")], 300_000);
        await this.#cmd("uv", ["pip", "install", "--no-config", "--python", this.#py(), `hindsight-api-slim[local-onnx,embedded-db]==${MANAGED_HINDSIGHT_VERSION}`, source], 1_800_000);
        m.serviceSetupStarted = true;
        await this.#saveManifest(m);
        await this.#installUnit(m);
        m.phase = "verifying";
        await this.#saveManifest(m);
        await command.onProgress?.("启动并验证长期记忆");
        return await this.#startAndVerify(m);
      } catch (err) { await this.#failManifest(m); throw err; }
    });
  }

  configure(command: HindsightServiceCommand): Promise<LocalHindsightConnection> {
    return this.#queue.run(async () => {
      this.#checkCmd(command.commandId);
      let m = await this.#manifest();
      if (!m) fail("本机尚未由 Kulo 部署 Hindsight。");
      if (m.phase === "absent") fail("本机 Hindsight 已卸载，请先重新部署。");
      const backupPath = this.#p("configuration-backup.json");
      if (m.commandId === command.commandId && m.phase === "ready") {
        if (await this.#regular(backupPath)) await fs.unlink(backupPath);
        return this.#connection(m, await this.#runtime());
      }
      if (await this.#regular(backupPath)) {
        const bk = await this.#readJson<{ owner: string; commandId: string; manifest: Manifest; runtime: RuntimeFile }>(backupPath, "模型配置恢复记录无效。");
        if (bk.owner !== OWNER || bk.commandId !== command.commandId || bk.manifest.root !== this.root || bk.runtime.owner !== OWNER) {
          fail("请先恢复上一次模型配置操作。");
        }
        m = bk.manifest;
        await this.#restoreAndStart(m, bk.runtime, backupPath);
      }

      const before = await this.#runtime();
      const prevEmb = m.embeddings ?? { ...DEFAULT_LOCAL_EMBEDDINGS }, prevRr = m.reranker ?? { ...DEFAULT_LOCAL_RERANKER };
      const models = {
        model: localVal.model(command.model),
        embeddings: localVal.embeddings(command.embeddings ?? prevEmb),
        reranker: localVal.reranker(command.reranker ?? prevRr),
      };
      const reuse = <T extends { provider: string }>(cur: T, prev: T, fn: (v: T) => string, k?: string) =>
        k && prev.provider === cur.provider && fn(prev) === fn(cur) ? before.env[k] || undefined : undefined;
      const embSpec = EMBEDDINGS_REMOTE_SPECS[models.embeddings.provider], rrSpec = RERANKER_REMOTE_SPECS[models.reranker.provider];
      const nextEnv = { ...before.env };
      this.#applyAllEnv(nextEnv, models, {
        apiKey: command.apiKey ?? (models.model.provider !== "kulo" ? reuse(models.model, m.model, originForHindsightModel, "HINDSIGHT_API_LLM_API_KEY") : undefined),
        embeddingsApiKey: command.embeddingsApiKey ?? reuse(models.embeddings, prevEmb, originForHindsightEmbeddings, embSpec && `HINDSIGHT_API_EMBEDDINGS_${embSpec.envPrefix}_API_KEY`),
        rerankerApiKey: command.rerankerApiKey ?? reuse(models.reranker, prevRr, originForHindsightReranker, rrSpec && `HINDSIGHT_API_RERANKER_${rrSpec.envPrefix}_API_KEY`),
      });
      await command.onProgress?.("更新记忆模型配置");
      if (models.model.provider === "kulo") await this.#syncSource(true);
      await this.#write(backupPath, JSON.stringify({ owner: OWNER, commandId: command.commandId, manifest: m, runtime: before }));
      await this.#saveRuntime(nextEnv);

      try {
        const conn = await this.#startAndVerify(m, { ...m, ...models, commandId: command.commandId, phase: "verifying" });
        await fs.unlink(backupPath);
        return conn;
      } catch (err) {
        try { await this.#restoreAndStart(m, before, backupPath); }
        catch { await this.#failManifest(m); fail("新模型验证失败，旧配置已恢复，但服务恢复失败，请重试检查。"); }
        throw err;
      }
    });
  }

  async #del(m: Manifest, token: string, suffix: string, okStatuses: number[], errMsg: string) {
    const res = await this.#req(m, token, suffix, "DELETE");
    await res.body?.cancel();
    if (!res.ok && !okStatuses.includes(res.status)) fail(errMsg);
  }

  async #verify(m: Manifest, logOffset?: number): Promise<LocalHindsightConnection> {
    const runtime = await this.#runtime();
    const { KULO_HINDSIGHT_ROUTER_API_KEY: router, KULO_HINDSIGHT_WORKER_API_KEY: worker, KULO_HINDSIGHT_MANAGEMENT_API_KEY: manager } = runtime.env;
    await this.#ready(m, runtime, logOffset);
    for (const [tok, bank, method] of [[worker!, "kulo-core", "GET"], [router!, "kulo-shared", "POST"]] as const) {
      const res = await this.#req(m, tok, bankEp(bank, method === "GET" ? "documents?limit=1" : "memories"), method, method === "POST" ? {} : undefined);
      await res.body?.cancel();
      if (res.status !== 403) fail("Hindsight 未通过主脑与 Worker 权限隔离验证。");
    }
    const strategy = { retain_extraction_mode: "concise" };
    for (const bank of ["kulo-core", "kulo-shared"]) {
      await this.#json(m, manager!, bankEp(bank, "config"), "PATCH", {
        updates: {
          retain_extraction_mode: "concise", store_document_text: true, enable_observations: true, enable_auto_consolidation: true,
          retain_mission: bank === "kulo-core" ? HINDSIGHT_RETAIN_MISSIONS.private : HINDSIGHT_RETAIN_MISSIONS.shared,
          retain_strategies: { document: strategy, conversation: strategy, worklog: strategy },
        },
      });
    }
    m.verificationId ??= randomUUID();
    await this.#saveManifest(m);
    const docId = `kulo-install-check-${m.verificationId}`, opId = m.verificationId, marker = `Kulo deployment verification ${docId}`;
    let submittedOp = opId, terminal = false;
    try {
      const accepted = await this.#json(m, worker!, bankEp("kulo-shared", "memories"), "POST", {
        async: true, operation_id: opId,
        items: [{
          content: `Kulo 安装验证项目的名称为「${marker}」，该项目由 Kulo 负责验证，验证语言是简体中文。`,
          document_id: docId, tags: ["application:kulo", "verification:installation"], observation_scopes: [["verification:installation"]],
        }],
      });
      if (typeof accepted.operation_id === "string") submittedOp = accepted.operation_id;
      let completed = false;
      for (const t0 = this.#now(), max = this.#o.verificationTimeoutMs ?? 240_000; this.#now() - t0 < max; await this.#sleep(1000)) {
        const st = (await this.#json(m, worker!, bankEp("kulo-shared", `operations/${encodeURIComponent(submittedOp)}`))).status;
        if (st === "completed") { completed = terminal = true; break; }
        if (["failed", "cancelled", "not_found"].includes(String(st))) { terminal = true; fail("Hindsight 模型未完成记忆提取，请检查模型兼容性和额度。"); }
      }
      if (!completed) fail("Hindsight 记忆提取验证超时。");
      for (const [ep, query, max_tokens, ms, ok, errMsg] of [
        ["memories/recall", marker, 500, 30_000, (d: Record<string, unknown>) => Array.isArray(d.results) && JSON.stringify(d.results).includes(docId), "Hindsight 已处理验证记录，但尚不能查询读回。"],
        ["reflect", `查询安装验证标记：${marker}`, 300, 120_000, (d: Record<string, unknown>) => typeof d.text === "string" && d.text.includes(docId), "Hindsight 反思模型未返回带验证依据的结果。"],
      ] as const) {
        const data = await this.#json(m, worker!, bankEp("kulo-shared", ep), "POST", {
          query, budget: "low", max_tokens, tags: ["verification:installation"], tags_match: "all_strict",
        }, ms);
        if (!ok(data)) fail(errMsg);
      }
    } finally {
      if (!terminal) await this.#del(m, manager!, bankEp("kulo-shared", `operations/${encodeURIComponent(submittedOp)}`), [404, 409], "Hindsight 验证任务清理失败，请重试原操作。");
      await this.#del(m, manager!, bankEp("kulo-shared", `documents/${encodeURIComponent(docId)}`), [404], "Hindsight 验证材料清理失败，请重试原操作。");
      delete m.verificationId;
      await this.#saveManifest(m);
    }
    m.phase = "ready"; m.configuredAt = this.#now();
    await this.#saveManifest(m);
    return this.#connection(m, runtime);
  }

  async #connection(m: Manifest, runtime: RuntimeFile): Promise<LocalHindsightConnection> {
    const status = await this.inspect();
    if (!status.running) fail("Hindsight 服务未运行，请重试检查。");
    return {
      ...status, model: m.model,
      embeddings: m.embeddings ?? { ...DEFAULT_LOCAL_EMBEDDINGS },
      reranker: m.reranker ?? { ...DEFAULT_LOCAL_RERANKER },
      routerApiKey: runtime.env.KULO_HINDSIGHT_ROUTER_API_KEY!,
      workerApiKey: runtime.env.KULO_HINDSIGHT_WORKER_API_KEY!,
      banks: { private: "kulo-core", shared: "kulo-shared" },
    };
  }

  verify = (): Promise<LocalHindsightConnection> => this.#queue.run(async () => {
    const m = await this.#manifest();
    if (!m) fail("没有可验证的本机 Hindsight 安装。");
    return this.#verify(m);
  });

  uninstall(command: { commandId: string; deleteData?: boolean; onProgress?: (phase: string) => void | Promise<void> }): Promise<LocalHindsightStatus> {
    return this.#queue.run(async () => {
      this.#checkCmd(command.commandId, false);
      const m = await this.#manifest();
      if (!m) return this.inspect();
      if (m.phase === "absent") { if (command.deleteData) await this.#removeRoot(m); return this.inspect(); }
      await command.onProgress?.("停止本机记忆服务");
      const early = m.serviceSetupStarted === false && ["installing", "failed"].includes(m.phase) && !(await this.#unitOwned(m));
      await this.#stop(m);
      if (!early) {
        try { await fs.access(this.#py()); await this.#cmd(this.#py(), ["-m", "kulo_hindsight.managed", "--config", this.#rt(), "--stop-database"]); }
        catch (err) { if (errCode(err) !== "ENOENT") throw err; }
      }
      if (await this.#unitOwned(m)) await fs.unlink(this.#unitPath(m));
      if (this.#platform() === "linux") await this.#sysctl(["daemon-reload"]);
      if (command.deleteData) await this.#removeRoot(m);
      else {
        if (await this.#regular(this.#rt())) {
          const runtime = await this.#runtime();
          for (const k of Object.keys(runtime.env)) if (k.endsWith("_API_KEY")) delete runtime.env[k];
          await this.#saveRuntime(runtime.env);
        }
        for (const dir of ["venv", "source", "python", "cache", "home/.cache", "configuration-backup.json"]) {
          await fs.rm(this.#p(dir), { recursive: true, force: true });
        }
        m.phase = "absent"; m.commandId = command.commandId;
        await this.#saveManifest(m);
      }
      return { ...(await this.inspect()), installed: false, running: false, phase: "absent" };
    });
  }
}
