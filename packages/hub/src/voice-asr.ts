import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { constants as fsConstants, createReadStream } from "node:fs";
import { get as httpsGet } from "node:https";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { HttpsProxyAgent } from "https-proxy-agent";
import { resolveSystemTarExecutable } from "@kulo/env";
import { SerialQueue } from "./core/json-store.js";
import { createOpenAiVoiceClient, createVoiceTransport, parseVoiceHttpUrl } from "./voice-tts.js";

const require = createRequire(import.meta.url);
const MODEL_DIR = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";
const ARCHIVE_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${MODEL_DIR}.tar.bz2`;
const ARCHIVE_SHA256 = "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e";
const ARCHIVE_BYTES = 163_002_883;
const MODEL_FILES = [
  { name: "model.int8.onnx", bytes: 239_233_841, sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51" },
  { name: "tokens.txt", bytes: 315_894, sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc" },
] as const;
const ALLOWED_HOSTS = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const PCM_BYTES_PER_SEC = 16_000 * 4;
const MAX_PCM_BYTES = 20 * 60 * PCM_BYTES_PER_SEC;
const WORKER_FILE = fileURLToPath(new URL("../scripts/voice-asr-worker.cjs", import.meta.url));

export interface LocalVoiceAsrStatus { status: "unprepared" | "preparing" | "ready" | "error"; progress?: number; error?: string }
export class VoiceAsrError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "VoiceAsrError"; }
}
const asrErr = (code: string, msg: string) => new VoiceAsrError(code, msg);
function failAsr(code: string, msg: string): never { throw asrErr(code, msg); }
export interface VoiceAsrProcessOptions { signal: AbortSignal; timeoutMs: number; maxOutputBytes?: number; native?: boolean }
export type VoiceAsrProcessRunner = (command: string, args: string[], options: VoiceAsrProcessOptions) => Promise<string>;
export interface LocalVoiceAsrOptions {
  stateDir: string; onStatus?: (status: LocalVoiceAsrStatus) => void; fetch?: typeof globalThis.fetch;
  modelDirectory?: string; ffmpegPath?: string; run?: VoiceAsrProcessRunner;
}

function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function assertAudioFile(filePath: string): Promise<void> {
  const stat = await fs.lstat(filePath).catch((err: unknown) => {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) {
      failAsr("asr_invalid_audio", "语音文件不存在或不可读取，请重新发送。");
    }
    throw err;
  });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > MAX_AUDIO_BYTES) {
    failAsr("asr_invalid_audio", "语音文件无效或超过 50 MB。");
  }
}

function childEnvironment(native: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LANG: "C.UTF-8" };
  for (const name of ["PATH", "HOME", "SystemRoot", "SYSTEMROOT", "USERPROFILE", "TEMP", "TMP"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  if (native) {
    let dir: string;
    try {
      const depReq = createRequire(require.resolve("sherpa-onnx-node"));
      dir = path.dirname(depReq.resolve(`sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}/package.json`));
    } catch { failAsr("asr_runtime_missing", "本地语音识别组件不可用，请检查 Hub 安装。"); }
    if (process.platform === "darwin") env.DYLD_LIBRARY_PATH = dir;
    else if (process.platform === "linux") env.LD_LIBRARY_PATH = dir;
    else if (process.platform === "win32") env.PATH = `${dir}${path.delimiter}${env.PATH ?? ""}`;
  }
  return env;
}

const runProcess: VoiceAsrProcessRunner = async (command, args, opts) => {
  opts.signal.throwIfAborted();
  const env = childEnvironment(opts.native ?? false);
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "ignore"], shell: false, windowsHide: true });
    const chunks: Buffer[] = []; let size = 0, settled = false, failure: unknown;
    const finish = (err?: unknown, out?: string) => {
      if (settled) return;
      settled = true; clearTimeout(timer); opts.signal.removeEventListener("abort", abort);
      err !== undefined ? reject(err) : resolve(out ?? "");
    };
    const stop = (err: unknown) => { if (!settled && failure === undefined) { failure = err; child.kill("SIGKILL"); } };
    const abort = () => stop(opts.signal.reason ?? new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => stop(asrErr("asr_process_timeout", "本地语音处理超时，请重试较短的语音。")), opts.timeoutMs);
    opts.signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (c: Buffer) => {
      if (failure !== undefined) return;
      if ((size += c.length) > (opts.maxOutputBytes ?? 256 * 1024)) stop(asrErr("asr_output_too_large", "本地语音处理结果过大。"));
      else chunks.push(c);
    });
    child.once("error", () => finish(asrErr("asr_process_unavailable", "本地语音处理组件无法启动，请检查 Hub 安装。")));
    child.once("close", (code) => {
      if (failure !== undefined) finish(failure);
      else if (code !== 0) finish(asrErr("asr_process_failed", "本地语音处理失败，请检查音频文件后重试。"));
      else finish(undefined, Buffer.concat(chunks).toString("utf8"));
    });
    if (opts.signal.aborted) abort();
  });
};

async function isValidModel(dir: string): Promise<boolean> {
  for (const m of MODEL_FILES) {
    const file = path.join(dir, m.name);
    let stat;
    try { stat = await fs.lstat(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== m.bytes) return false;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    if (hash.digest("hex") !== m.sha256) return false;
  }
  return true;
}

async function fetchModel(url: URL, signal: AbortSignal): Promise<Response> {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!proxy) return globalThis.fetch(url, { signal, redirect: "manual" });
  return new Promise<Response>((resolve, reject) => {
    httpsGet(url, { signal, agent: new HttpsProxyAgent(proxy) }, (res) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) v.forEach((x) => headers.append(k, x)); else if (v !== undefined) headers.set(k, v);
      }
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode, headers }));
    }).once("error", reject);
  });
}

function validateTranscript(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 100_000) failAsr("asr_invalid_result", "语音识别返回结果无效，请重试。");
  if (!raw.trim()) failAsr("asr_no_speech", "没有识别到清晰语音，请重新录制后重试。");
  return raw.trim();
}

export class LocalVoiceAsr {
  readonly #opts: LocalVoiceAsrOptions;
  readonly #root: string;
  readonly #model: string;
  readonly #lifetime = new AbortController();
  readonly #queue = new SerialQueue();
  #status: LocalVoiceAsrStatus = { status: "unprepared" };
  #preparation?: Promise<void>;
  #closed = false;

  constructor(options: LocalVoiceAsrOptions) {
    this.#opts = options;
    this.#root = path.join(path.resolve(options.stateDir), "voice", "asr");
    this.#model = options.modelDirectory ? path.resolve(options.modelDirectory) : path.join(this.#root, MODEL_DIR);
  }

  status(): LocalVoiceAsrStatus { return { ...this.#status }; }
  #setStatus(st: LocalVoiceAsrStatus): void {
    if (this.#status.status === st.status && this.#status.progress === st.progress && this.#status.error === st.error) return;
    this.#status = st; this.#opts.onStatus?.(this.status());
  }
  #run = (cmd: string, args: string[], opts: VoiceAsrProcessOptions) => (this.#opts.run ?? runProcess)(cmd, args, opts);
  #assertOpen(): void { if (this.#closed) failAsr("asr_closed", "本地语音识别已停止。"); }

  #decoder(): string {
    if (this.#opts.ffmpegPath) return this.#opts.ffmpegPath;
    let ffmpeg: string | undefined;
    try { ffmpeg = require("ffmpeg-static") as string | undefined; }
    catch { failAsr("asr_decoder_missing", "本地音频解码组件不可用，请检查 Hub 安装。"); }
    if (!ffmpeg) failAsr("asr_decoder_missing", "当前系统缺少本地音频解码组件。");
    return ffmpeg;
  }

  prepare(): Promise<void> {
    try { this.#assertOpen(); } catch (err) { return Promise.reject(err); }
    if (this.#status.status === "ready") return Promise.resolve();
    return (this.#preparation ??= this.#prepare().catch((err: unknown) => {
      if (!this.#closed) this.#setStatus({ status: "error", error: err instanceof VoiceAsrError ? err.message : "本地语音识别准备失败，请重试。" });
      throw err;
    }).finally(() => { this.#preparation = undefined; }));
  }

  async #prepare(): Promise<void> {
    this.#setStatus({ status: "preparing", progress: 0 });
    await fs.mkdir(this.#root, { recursive: true, mode: 0o700 });
    try { await fs.access(this.#decoder(), fsConstants.X_OK); }
    catch { failAsr("asr_decoder_missing", "本地音频解码组件不可用，请检查 Hub 安装。"); }
    if (!await isValidModel(this.#model)) {
      if (this.#opts.modelDirectory) failAsr("asr_model_invalid", "本地语音模型缺失或校验失败。");
      await this.#installModel();
    }
    this.#lifetime.signal.throwIfAborted();
    this.#setStatus({ status: "preparing", progress: 98 });
    await this.#run(process.execPath, [WORKER_FILE, "--check", this.#model], { signal: this.#lifetime.signal, timeoutMs: 60_000, native: true });
    this.#lifetime.signal.throwIfAborted();
    this.#setStatus({ status: "ready", progress: 100 });
  }

  async #download(file: string): Promise<void> {
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(5 * 60_000)]);
    let url = new URL(ARCHIVE_URL), res: Response | undefined;
    for (let i = 0; i <= 5; i++) {
      if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname) || url.username || url.password) {
        failAsr("asr_download_origin", "本地语音模型下载来源无效。");
      }
      res = this.#opts.fetch ? await this.#opts.fetch(url, { signal, redirect: "manual" }) : await fetchModel(url, signal);
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc || i === 5) failAsr("asr_download_redirect", "本地语音模型下载跳转失败。");
      url = new URL(loc, url);
    }
    if (!res?.ok || !res.body) { await res?.body?.cancel(); failAsr("asr_download_failed", "本地语音模型下载失败，请重试。"); }
    const declared = res.headers.get("content-length");
    if (declared && Number(declared) !== ARCHIVE_BYTES) { await res.body.cancel(); failAsr("asr_download_size", "本地语音模型大小不符，请重试。"); }
    const out = await fs.open(file, "wx", 0o600), reader = res.body.getReader(), hash = createHash("sha256");
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        signal.throwIfAborted();
        if ((bytes += value.byteLength) > ARCHIVE_BYTES) failAsr("asr_download_size", "本地语音模型超过大小限制。");
        hash.update(value); await out.writeFile(value);
        this.#setStatus({ status: "preparing", progress: Math.floor(bytes / ARCHIVE_BYTES * 90) });
      }
      if (bytes !== ARCHIVE_BYTES || hash.digest("hex") !== ARCHIVE_SHA256) failAsr("asr_model_checksum", "本地语音模型校验失败，请重试。");
    } finally { await reader.cancel().catch(() => undefined); await out.close(); }
  }

  async #installModel(): Promise<void> {
    const temp = await fs.mkdtemp(path.join(this.#root, ".prepare-"));
    try {
      const archive = path.join(temp, "model.tar.bz2");
      await this.#download(archive);
      this.#lifetime.signal.throwIfAborted();
      this.#setStatus({ status: "preparing", progress: 92 });
      const files = ["model.int8.onnx", "tokens.txt", "LICENSE", "README.md"].map((n) => `${MODEL_DIR}/${n}`);
      await this.#run(resolveSystemTarExecutable(), ["-xjf", archive, "-C", temp, ...files],
        { signal: this.#lifetime.signal, timeoutMs: 120_000, maxOutputBytes: 16 * 1024 });
      const extracted = path.join(temp, MODEL_DIR);
      if (!await isValidModel(extracted)) failAsr("asr_model_checksum", "本地语音模型校验失败，请重试。");
      this.#lifetime.signal.throwIfAborted();
      await fs.rm(this.#model, { recursive: true, force: true });
      await fs.rename(extracted, this.#model);
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }

  transcribe(filePath: string, signal?: AbortSignal): Promise<string> {
    try { this.#assertOpen(); } catch (err) { return Promise.reject(err); }
    const cancel = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    if (cancel.aborted) return Promise.reject(cancel.reason);
    return cancellable(this.#queue.run(async () => {
      cancel.throwIfAborted();
      await assertAudioFile(filePath);
      await cancellable(this.prepare(), cancel);
      cancel.throwIfAborted();
      const temp = await fs.mkdtemp(path.join(this.#root, ".audio-"));
      try {
        const pcm = path.join(temp, `${randomUUID()}.pcm`);
        try {
          await this.#run(this.#decoder(), [
            "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file,pipe",
            "-max_alloc", "67108864", "-i", path.resolve(filePath), "-map", "0:a:0",
            "-vn", "-sn", "-dn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-fs", String(MAX_PCM_BYTES + 4), pcm,
          ], { signal: cancel, timeoutMs: 60_000, maxOutputBytes: 16 * 1024 });
        } catch (err) {
          if (cancel.aborted) throw cancel.reason;
          failAsr("asr_decode_failed", err instanceof VoiceAsrError && err.code === "asr_process_timeout" ? err.message : "这段语音无法解码，请重新录制后重试。");
        }
        const { size } = await fs.stat(pcm);
        if (!size || size % 4 !== 0) failAsr("asr_empty_audio", "这段语音没有可识别的音频。");
        if (size > MAX_PCM_BYTES) failAsr("asr_audio_too_long", "本地语音识别每次最多支持 20 分钟。");
        const out = await this.#run(process.execPath, [WORKER_FILE, "--transcribe", this.#model, pcm], {
          signal: cancel, timeoutMs: Math.min(10 * 60_000, 30_000 + Math.ceil((size / PCM_BYTES_PER_SEC) * 2_000)), native: true,
        });
        let parsed: unknown;
        try { parsed = JSON.parse(out); } catch { failAsr("asr_invalid_result", "本地语音识别结果无效，请重试。"); }
        return validateTranscript(parsed && typeof parsed === "object" && "text" in parsed ? parsed.text : undefined);
      } finally { await fs.rm(temp, { recursive: true, force: true }); }
    }), cancel);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#lifetime.abort(asrErr("asr_closed", "本地语音识别已停止。"));
  }
}

export async function transcribeCloudAudio(
  filePath: string,
  config: { baseUrl: string; apiKey: string; modelId: string },
  options: { fetch?: typeof globalThis.fetch; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.timeoutMs ?? 120_000)]);
  signal.throwIfAborted();
  const parsed = parseVoiceHttpUrl(config.baseUrl, () => failAsr("asr_invalid_endpoint", "语音识别服务地址无效。"));
  if (!config.apiKey.trim()) failAsr("asr_missing_credential", "请先配置此语音识别模型的 API Key。");
  await assertAudioFile(filePath);
  const audioBytes = await fs.readFile(filePath);
  signal.throwIfAborted();
  const transport = createVoiceTransport(options.fetch, signal, 2 * 1024 * 1024, options.timeoutMs ?? 120_000);
  const { client, toFile } = createOpenAiVoiceClient(parsed.baseUrl, config.apiKey, transport, parsed.pathname);
  try {
    const res = await client.audio.transcriptions.create(
      { file: await toFile(audioBytes, path.basename(filePath) || "audio.webm"), model: config.modelId.trim() },
      { signal },
    );
    return validateTranscript(res?.text);
  } catch (err) {
    if (err instanceof VoiceAsrError) throw err;
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
    const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : undefined;
    if (status === 401 || status === 403) failAsr("asr_auth_failed", "语音识别认证失败，请检查模型连接的 API Key。");
    if (status !== undefined) failAsr("asr_provider_error", `语音识别服务返回 HTTP ${status}。`);
    failAsr(signal.aborted ? "asr_timeout" : "asr_connection_failed", signal.aborted ? "云端语音识别超时，请重试。" : "无法连接语音识别服务，请重试。");
  }
}
