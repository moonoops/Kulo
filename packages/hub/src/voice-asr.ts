import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { constants as fsConstants, createReadStream } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSystemTarExecutable } from "@kulo/env";
import { hubFetch } from "./core/http-client.js";
import { SerialQueue } from "./core/json-store.js";
import { createOpenAiVoiceClient, createVoiceTransport, parseVoiceHttpUrl } from "./voice-tts.js";

const require = createRequire(import.meta.url);
const MODEL_DIR = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";
const ARCHIVE_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${MODEL_DIR}.tar.bz2`;
const ARCHIVE_SHA = "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e";
const ARCHIVE_BYTES = 163_002_883;
const MODEL_FILES = [
  { name: "model.int8.onnx", bytes: 239_233_841, sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51" },
  { name: "tokens.txt", bytes: 315_894, sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc" },
] as const;
const ALLOWED_HOSTS = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
const MAX_AUDIO = 50 * 1024 * 1024, PCM_PER_SEC = 16_000 * 4, MAX_PCM = 20 * 60 * PCM_PER_SEC;
const WORKER_FILE = fileURLToPath(new URL("../scripts/voice-asr-worker.cjs", import.meta.url));

export interface LocalVoiceAsrStatus { status: "unprepared" | "preparing" | "ready" | "error"; progress?: number; error?: string }
export class VoiceAsrError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "VoiceAsrError"; }
}
export interface VoiceAsrProcessOptions { signal: AbortSignal; timeoutMs: number; maxOutputBytes?: number; native?: boolean }
export type VoiceAsrProcessRunner = (command: string, args: string[], options: VoiceAsrProcessOptions) => Promise<string>;
export interface LocalVoiceAsrOptions {
  stateDir: string; onStatus?: (status: LocalVoiceAsrStatus) => void; fetch?: typeof globalThis.fetch;
  modelDirectory?: string; ffmpegPath?: string; run?: VoiceAsrProcessRunner;
}

const asrErr = (c: string, m: string) => new VoiceAsrError(c, m);
function fail(c: string, m: string): never { throw asrErr(c, m); }

function cancellable<T>(work: Promise<T>, sig: AbortSignal): Promise<T> {
  if (sig.aborted) return Promise.reject(sig.reason);
  return new Promise<T>((res, rej) => {
    const abort = () => rej(sig.reason);
    sig.addEventListener("abort", abort, { once: true });
    work.then(res, rej).finally(() => sig.removeEventListener("abort", abort));
  });
}

async function assertAudio(file: string) {
  const st = await fs.lstat(file).catch((e: unknown) => {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) fail("asr_invalid_audio", "语音文件不存在或不可读取，请重新发送。");
    throw e;
  });
  if (!st.isFile() || st.isSymbolicLink() || st.size < 1 || st.size > MAX_AUDIO) fail("asr_invalid_audio", "语音文件无效或超过 50 MB。");
}

function childEnv(native: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LANG: "C.UTF-8" };
  for (const k of ["PATH", "HOME", "SystemRoot", "SYSTEMROOT", "USERPROFILE", "TEMP", "TMP"]) if (process.env[k]) env[k] = process.env[k];
  if (native) {
    let dir: string;
    try { dir = path.dirname(createRequire(require.resolve("sherpa-onnx-node")).resolve(`sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}/package.json`)); }
    catch { fail("asr_runtime_missing", "本地语音识别组件不可用，请检查 Hub 安装。"); }
    if (process.platform === "darwin") env.DYLD_LIBRARY_PATH = dir;
    else if (process.platform === "linux") env.LD_LIBRARY_PATH = dir;
    else if (process.platform === "win32") env.PATH = `${dir}${path.delimiter}${env.PATH ?? ""}`;
  }
  return env;
}

const runProcess: VoiceAsrProcessRunner = async (cmd, args, opts) => {
  opts.signal.throwIfAborted();
  const env = childEnv(opts.native ?? false);
  return new Promise<string>((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "ignore"], shell: false, windowsHide: true });
    const chunks: Buffer[] = []; let size = 0, settled = false, err: unknown;
    const done = (e?: unknown, out?: string) => {
      if (settled) return;
      settled = true; clearTimeout(timer); opts.signal.removeEventListener("abort", abort);
      e !== undefined ? reject(e) : resolve(out ?? "");
    };
    const stop = (e: unknown) => { if (!settled && err === undefined) { err = e; child.kill("SIGKILL"); } };
    const abort = () => stop(opts.signal.reason ?? new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => stop(asrErr("asr_process_timeout", "本地语音处理超时，请重试较短的语音。")), opts.timeoutMs);
    opts.signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (c: Buffer) => {
      if (err !== undefined) return;
      if ((size += c.length) > (opts.maxOutputBytes ?? 256 * 1024)) stop(asrErr("asr_output_too_large", "本地语音处理结果过大。")); else chunks.push(c);
    });
    child.once("error", () => done(asrErr("asr_process_unavailable", "本地语音处理组件无法启动，请检查 Hub 安装。")));
    child.once("close", (code) => done(err !== undefined ? err : code !== 0 ? asrErr("asr_process_failed", "本地语音处理失败，请检查音频文件后重试。") : undefined, Buffer.concat(chunks).toString("utf8")));
    if (opts.signal.aborted) abort();
  });
};

async function isValidModel(dir: string) {
  for (const m of MODEL_FILES) {
    const file = path.join(dir, m.name);
    let st; try { st = await fs.lstat(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
    if (!st.isFile() || st.isSymbolicLink() || st.size !== m.bytes) return false;
    const hash = createHash("sha256");
    for await (const c of createReadStream(file)) hash.update(c as Buffer);
    if (hash.digest("hex") !== m.sha256) return false;
  }
  return true;
}

function validText(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 100_000) fail("asr_invalid_result", "语音识别返回结果无效，请重试。");
  if (!raw.trim()) fail("asr_no_speech", "没有识别到清晰语音，请重新录制后重试。");
  return raw.trim();
}

export class LocalVoiceAsr {
  readonly #opts: LocalVoiceAsrOptions;
  readonly #root: string;
  readonly #model: string;
  readonly #life = new AbortController();
  readonly #q = new SerialQueue();
  #st: LocalVoiceAsrStatus = { status: "unprepared" };
  #prep?: Promise<void>; #closed = false;

  constructor(opts: LocalVoiceAsrOptions) {
    this.#opts = opts; this.#root = path.join(path.resolve(opts.stateDir), "voice", "asr");
    this.#model = opts.modelDirectory ? path.resolve(opts.modelDirectory) : path.join(this.#root, MODEL_DIR);
  }
  status(): LocalVoiceAsrStatus { return { ...this.#st }; }
  #setSt(st: LocalVoiceAsrStatus) {
    if (this.#st.status !== st.status || this.#st.progress !== st.progress || this.#st.error !== st.error) { this.#st = st; this.#opts.onStatus?.(this.status()); }
  }
  #run = (cmd: string, args: string[], opts: VoiceAsrProcessOptions) => (this.#opts.run ?? runProcess)(cmd, args, opts);
  #open() { if (this.#closed) fail("asr_closed", "本地语音识别已停止。"); }
  #decoder(): string {
    if (this.#opts.ffmpegPath) return this.#opts.ffmpegPath;
    let bin: string | undefined;
    try { bin = require("ffmpeg-static") as string | undefined; } catch { fail("asr_decoder_missing", "本地音频解码组件不可用，请检查 Hub 安装。"); }
    return bin || fail("asr_decoder_missing", "当前系统缺少本地音频解码组件。");
  }

  prepare(): Promise<void> {
    try { this.#open(); } catch (e) { return Promise.reject(e); }
    if (this.#st.status === "ready") return Promise.resolve();
    return (this.#prep ??= this.#prepare().catch((e: unknown) => {
      if (!this.#closed) this.#setSt({ status: "error", error: e instanceof VoiceAsrError ? e.message : "本地语音识别准备失败，请重试。" });
      throw e;
    }).finally(() => { this.#prep = undefined; }));
  }

  async #prepare() {
    this.#setSt({ status: "preparing", progress: 0 });
    await fs.mkdir(this.#root, { recursive: true, mode: 0o700 });
    try { await fs.access(this.#decoder(), fsConstants.X_OK); } catch { fail("asr_decoder_missing", "本地音频解码组件不可用，请检查 Hub 安装。"); }
    if (!await isValidModel(this.#model)) {
      if (this.#opts.modelDirectory) fail("asr_model_invalid", "本地语音模型缺失或校验失败。");
      await this.#install();
    }
    this.#life.signal.throwIfAborted(); this.#setSt({ status: "preparing", progress: 98 });
    await this.#run(process.execPath, [WORKER_FILE, "--check", this.#model], { signal: this.#life.signal, timeoutMs: 60_000, native: true });
    this.#life.signal.throwIfAborted(); this.#setSt({ status: "ready", progress: 100 });
  }

  async #download(file: string) {
    const sig = AbortSignal.any([this.#life.signal, AbortSignal.timeout(5 * 60_000)]);
    let url = new URL(ARCHIVE_URL), res: Response | undefined;
    for (let i = 0; i <= 5; i++) {
      if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname) || url.username || url.password) fail("asr_download_origin", "本地语音模型下载来源无效。");
      res = this.#opts.fetch ? await this.#opts.fetch(url, { signal: sig, redirect: "manual" }) : await hubFetch(url, { signal: sig, redirect: "manual", timeoutMs: 0 });
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      const loc = res.headers.get("location"); await res.body?.cancel();
      if (!loc || i === 5) fail("asr_download_redirect", "本地语音模型下载跳转失败。");
      url = new URL(loc, url);
    }
    if (!res?.ok || !res.body) { await res?.body?.cancel(); fail("asr_download_failed", "本地语音模型下载失败，请重试。"); }
    const decl = res.headers.get("content-length");
    if (decl && Number(decl) !== ARCHIVE_BYTES) { await res.body.cancel(); fail("asr_download_size", "本地语音模型大小不符，请重试。"); }
    const out = await fs.open(file, "wx", 0o600), reader = res.body.getReader(), hash = createHash("sha256");
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        sig.throwIfAborted();
        if ((bytes += value.byteLength) > ARCHIVE_BYTES) fail("asr_download_size", "本地语音模型超过大小限制。");
        hash.update(value); await out.writeFile(value);
        this.#setSt({ status: "preparing", progress: Math.floor(bytes / ARCHIVE_BYTES * 90) });
      }
      if (bytes !== ARCHIVE_BYTES || hash.digest("hex") !== ARCHIVE_SHA) fail("asr_model_checksum", "本地语音模型校验失败，请重试。");
    } finally { await reader.cancel().catch(() => undefined); await out.close(); }
  }

  async #install() {
    const tmp = await fs.mkdtemp(path.join(this.#root, ".prepare-"));
    try {
      const archive = path.join(tmp, "model.tar.bz2");
      await this.#download(archive);
      this.#life.signal.throwIfAborted(); this.#setSt({ status: "preparing", progress: 92 });
      await this.#run(resolveSystemTarExecutable(), ["-xjf", archive, "-C", tmp, ...["model.int8.onnx", "tokens.txt", "LICENSE", "README.md"].map((n) => `${MODEL_DIR}/${n}`)],
        { signal: this.#life.signal, timeoutMs: 120_000, maxOutputBytes: 16 * 1024 });
      const dir = path.join(tmp, MODEL_DIR);
      if (!await isValidModel(dir)) fail("asr_model_checksum", "本地语音模型校验失败，请重试。");
      this.#life.signal.throwIfAborted();
      await fs.rm(this.#model, { recursive: true, force: true }); await fs.rename(dir, this.#model);
    } finally { await fs.rm(tmp, { recursive: true, force: true }); }
  }

  transcribe(file: string, signal?: AbortSignal): Promise<string> {
    try { this.#open(); } catch (e) { return Promise.reject(e); }
    const cancel = signal ? AbortSignal.any([signal, this.#life.signal]) : this.#life.signal;
    if (cancel.aborted) return Promise.reject(cancel.reason);
    return cancellable(this.#q.run(async () => {
      cancel.throwIfAborted(); await assertAudio(file); await cancellable(this.prepare(), cancel); cancel.throwIfAborted();
      const tmp = await fs.mkdtemp(path.join(this.#root, ".audio-"));
      try {
        const pcm = path.join(tmp, `${randomUUID()}.pcm`);
        try {
          await this.#run(this.#decoder(), [
            "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-max_alloc", "67108864",
            "-i", path.resolve(file), "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-fs", String(MAX_PCM + 4), pcm,
          ], { signal: cancel, timeoutMs: 60_000, maxOutputBytes: 16 * 1024 });
        } catch (e) {
          if (cancel.aborted) throw cancel.reason;
          fail("asr_decode_failed", e instanceof VoiceAsrError && e.code === "asr_process_timeout" ? e.message : "这段语音无法解码，请重新录制后重试。");
        }
        const { size } = await fs.stat(pcm);
        if (!size || size % 4 !== 0) fail("asr_empty_audio", "这段语音没有可识别的音频。");
        if (size > MAX_PCM) fail("asr_audio_too_long", "本地语音识别每次最多支持 20 分钟。");
        const out = await this.#run(process.execPath, [WORKER_FILE, "--transcribe", this.#model, pcm],
          { signal: cancel, timeoutMs: Math.min(10 * 60_000, 30_000 + Math.ceil((size / PCM_PER_SEC) * 2_000)), native: true });
        let parsed: unknown;
        try { parsed = JSON.parse(out); } catch { fail("asr_invalid_result", "本地语音识别结果无效，请重试。"); }
        return validText(parsed && typeof parsed === "object" && "text" in parsed ? parsed.text : undefined);
      } finally { await fs.rm(tmp, { recursive: true, force: true }); }
    }), cancel);
  }

  close() { if (!this.#closed) { this.#closed = true; this.#life.abort(asrErr("asr_closed", "本地语音识别已停止。")); } }
}

export async function transcribeCloudAudio(
  file: string, cfg: { baseUrl: string; apiKey: string; modelId: string },
  opts: { fetch?: typeof globalThis.fetch; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  const sig = AbortSignal.any([...(opts.signal ? [opts.signal] : []), AbortSignal.timeout(opts.timeoutMs ?? 120_000)]);
  sig.throwIfAborted();
  const parsed = parseVoiceHttpUrl(cfg.baseUrl, () => fail("asr_invalid_endpoint", "语音识别服务地址无效。"));
  if (!cfg.apiKey.trim()) fail("asr_missing_credential", "请先配置此语音识别模型的 API Key。");
  await assertAudio(file);
  const bytes = await fs.readFile(file); sig.throwIfAborted();
  const { client, toFile } = createOpenAiVoiceClient(parsed.baseUrl, cfg.apiKey, createVoiceTransport(opts.fetch, sig, 2 * 1024 * 1024, opts.timeoutMs ?? 120_000), parsed.pathname);
  try {
    return validText((await client.audio.transcriptions.create({ file: await toFile(bytes, path.basename(file) || "audio.webm"), model: cfg.modelId.trim() }, { signal: sig }))?.text);
  } catch (e) {
    if (e instanceof VoiceAsrError) throw e;
    if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
    const st = typeof (e as { status?: unknown })?.status === "number" ? (e as { status: number }).status : undefined;
    if (st === 401 || st === 403) fail("asr_auth_failed", "语音识别认证失败，请检查模型连接的 API Key。");
    if (st !== undefined) fail("asr_provider_error", `语音识别服务返回 HTTP ${st}。`);
    fail(sig.aborted ? "asr_timeout" : "asr_connection_failed", sig.aborted ? "云端语音识别超时，请重试。" : "无法连接语音识别服务，请重试。");
  }
}
