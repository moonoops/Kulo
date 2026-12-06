import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { Harness, createRegistry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ChatAttachment, MediaJobSource, VoiceSettingsInput, VoiceSnapshot } from "@kulo/protocol";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { autoCleanup, registerCleanup, useTempDir } from "./helpers/temp-env.js";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import { KuloVoiceDoc, KuloVoiceService, VoiceError, type KuloVoiceOptions, type VoiceAsrEngine } from "../packages/hub/src/voice-service.js";
import { LocalVoiceAsr, type LocalVoiceAsrOptions, type LocalVoiceAsrStatus, type VoiceAsrProcessRunner } from "../packages/hub/src/voice-asr.js";
import { MAX_VOICE_TTS_TEXT, synthesizeVoice, type VoiceSynthesisConfig } from "../packages/hub/src/voice-tts.js";
import { createVoiceToolsExtension, KuloSpeechGenerationsDoc } from "../packages/hub/src/tools-voice.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";

const KEY = "synthetic-voice-key";
const OA = "api-openai";
const FA = "api-fish-audio";
const BASE = "https://newapi.example.com/v1";
const FISH_URL = "https://api.fish.audio/v1/tts";
const GEM_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const ASR_URL =
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/" +
  "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2";
const MP3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0]);
const WAV = Buffer.from("UklGRigAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQQAAAAAAAAA", "base64");
const WAV_OUT = { bytes: WAV, mimeType: "audio/wav" as const };
const MP3_OUT = { bytes: MP3, mimeType: "audio/mpeg" as const };
const EMPTY = { enabled: false, modelId: "", voice: "" };
const TTS_CFG: VoiceSynthesisConfig = { provider: "minimax-cn", modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal" };
const TTS = { ...TTS_CFG, enabled: true, apiKey: KEY } as const;
const CALL = { enabled: true, provider: "openai", modelId: "gpt-live-1", voice: "marin", apiKey: KEY } as const;
const WORKER = { ticketId: "T-0001", runEpoch: 1 };

const jRes = (b: unknown, init?: ResponseInit) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" }, ...init });
const miniRes = () => jRes({ base_resp: { status_code: 0 }, data: { audio: MP3.toString("hex") } });
const mp3Res = () => new Response(MP3, { status: 200, headers: { "content-type": "audio/mpeg" } });
const mkF = (fn: typeof fetch) => vi.fn<typeof fetch>(fn);
const rej = (p: Promise<unknown>, patch: Record<string, unknown>) => expect(p).rejects.toMatchObject(patch);
const rejCode = (p: Promise<unknown>, code: string, extra?: Record<string, unknown>) => rej(p, { code, ...extra });
const errOf = (p: Promise<unknown>) => p.catch((e: unknown) => e);
const noKey = (v: unknown, s = KEY) => expect(typeof v === "string" ? v : JSON.stringify(v)).not.toContain(s);
const asrEmpty = (d: string) => expect(fs.readdirSync(path.join(d, "voice", "asr"))).toEqual([]);
const nCalls = (fn: { mock: { calls: unknown[] } }) => fn.mock.calls.length;
const defer = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const abortable = (sig: AbortSignal, onStart: () => void) => {
  onStart();
  return new Promise<never>((_r, reject) => {
    const onAbort = () => reject(sig.reason);
    sig.addEventListener("abort", onAbort, { once: true });
    if (sig.aborted) onAbort();
  });
};
const mkRun = (text: string, onDec?: () => void): VoiceAsrProcessRunner => async (cmd, args) => {
  if (cmd !== "/test/ffmpeg") return JSON.stringify({ text });
  onDec?.();
  fs.writeFileSync(args.at(-1)!, Buffer.alloc(64000));
  return "";
};

afterEach(() => vi.restoreAllMocks());

async function openHarness(dir: string) {
  const { models, providerId, modelId } = createScriptedModels({ provider: "voice-test", modelId: "test" });
  const h = await Harness.open(await openNodeSqliteStorage(path.join(dir, "state.sqlite")), { models, registry: createRegistry() }, ctx);
  await h.root(ctx, { agent: { model: { provider: providerId, modelId } } });
  return { h, close: autoCleanup(() => h.close(ctx)) };
}

async function mkSvc(opts: Partial<KuloVoiceOptions> & { dir?: string, asr?: VoiceAsrEngine } = {}) {
  const dir = opts.dir ?? useTempDir("kulo-vs-");
  const { h, close } = await openHarness(dir);
  const creds = new FileCredentialStore(path.join(dir, "credentials.json"));
  const asr = opts.asr ?? {
    status: vi.fn(() => ({ status: "unprepared" as const })),
    prepare: vi.fn(async () => undefined),
    transcribe: vi.fn(async () => "识别结果。"),
    close: vi.fn(),
  };
  const probe = opts.probe ?? vi.fn(async () => undefined);
  const svc = new KuloVoiceService({
    harness: h, credentials: creds, asr, onChanged: vi.fn(), probe,
    fetch: opts.fetch, resolveModel: opts.resolveModel, now: () => 1000,
  });
  await svc.initialize({ prepareAsr: false });
  const cfg = (rev: number, patch: Omit<VoiceSettingsInput, "expectedRevision">) => svc.configure({ expectedRevision: rev, ...patch });
  return { dir, h, creds, asr, svc, probe, cfg, close };
}

function mkAsr(opts: Partial<LocalVoiceAsrOptions> = {}, withAudio = false) {
  const dir = useTempDir("kulo-asr-");
  const statuses: LocalVoiceAsrStatus[] = [];
  const svc = new LocalVoiceAsr({
    stateDir: dir, ffmpegPath: withAudio ? "/test/ffmpeg" : process.execPath,
    onStatus: (s) => statuses.push(s), ...opts,
  });
  registerCleanup(() => svc.close());
  const audio = path.join(dir, "voice.webm");
  if (withAudio) {
    fs.mkdirSync(path.join(dir, "voice", "asr"), { recursive: true });
    fs.writeFileSync(audio, "audio");
    vi.spyOn(svc, "prepare").mockResolvedValue();
  }
  return { svc, dir, statuses, audio };
}

async function mkTools() {
  const dir = useTempDir("kulo-vt-");
  const { h } = await openHarness(dir);
  const up = new KuloUploadStore(path.join(dir, "uploads"));
  const src: MediaJobSource = { conversationId: 1, topicId: "root" };
  const set = { tts: { enabled: true, hasCredential: true } } as VoiceSnapshot;
  const synth = vi.fn(async (_t: string, _s?: AbortSignal) => WAV_OUT);
  const service = { snapshot: vi.fn(async () => structuredClone(set)), synthesize: synth } as unknown as KuloVoiceService;
  let ok = true;
  const assertActive = vi.fn(async () => {
    if (!ok) throw new VoiceError(403, "voice_speech_scope_revoked", "工单已停止。");
  });
  const pubs = new Map<string, { asset: ChatAttachment, source: MediaJobSource, callId: string }>();
  const pub = vi.fn(async (a: ChatAttachment, s: MediaJobSource, id: string) => {
    if (!pubs.has(a.id)) pubs.set(a.id, { asset: structuredClone(a), source: structuredClone(s), callId: id });
  });
  const api = { conversationId: 1, callId: "vt-1", snapshot: h.snapshot.bind(h), commit: h.commit.bind(h) } as unknown as ToolExecutionApi;
  const ext = () => createVoiceToolsExtension({
    service: () => service, uploads: () => up, scope: async () => structuredClone(src), assertActive, publish: pub,
  });
  const init = ext();
  const run = (text = "你好，Kulo。", sel = init, a = api, c = ctx) => sel.tools![0]!.execute({ text }, a, c);
  const op = async () => Object.values((await h.snapshot(KuloSpeechGenerationsDoc, ctx))!.operations)[0]!;
  const delay = (g = defer()) => {
    synth.mockImplementationOnce(async () => {
      await g.promise;
      return WAV_OUT;
    });
    return g;
  };
  const revoke = () => {
    ok = false;
  };
  return { h, up, src, set, synth, assertActive, pub, pubs, api, ext, init, run, op, delay, revoke };
}

describe("voice settings and capability isolation", () => {
  it("defaults empty models, enforces selection, migrates defaults, and syncs bindings", async () => {
    const f = await mkSvc();
    const s0 = await f.svc.snapshot();
    expect(s0).toMatchObject({
      revision: 0, asr: { enabled: true, status: "unprepared" },
      tts: { ...EMPTY, speed: "normal", hasCredential: false },
      call: { ...EMPTY, hasCredential: false, status: "unverified" },
    });
    expect([s0.tts.provider, s0.call.provider, nCalls(f.asr.prepare)]).toEqual([undefined, undefined, 0]);
    await f.svc.initialize();
    await vi.waitFor(() => expect(f.asr.prepare).toHaveBeenCalledTimes(1));

    for (const p of [
      f.cfg(0, { tts: { ...EMPTY, enabled: true, speed: "normal" } }),
      f.cfg(0, { call: { ...EMPTY, enabled: true } }),
      f.svc.synthesize("试听", undefined, { preview: true }),
      f.svc.liveConfig({ allowDisabled: true }),
    ]) {
      await rejCode(p, "voice_model_required", { status: 409 });
    }

    await f.h.commit(async (tx) => {
      const doc = await tx.doc(KuloVoiceDoc);
      delete doc.defaultsMigratedV2;
      doc.tts = { ...TTS_CFG, enabled: false, speed: "fast" };
      doc.call = { enabled: false, provider: "openai", modelId: "gpt-live-1", voice: "marin", status: "unverified" };
    }, ctx);
    await f.svc.initialize({ prepareAsr: false });
    const mig = await f.svc.snapshot();
    expect(mig).toMatchObject({ tts: { ...EMPTY, speed: "fast" }, call: EMPTY });
    expect([mig.tts.provider, mig.call.provider]).toEqual([undefined, undefined]);

    expect(await f.svc.syncProviderModels([
      { purpose: "tts", providerId: "api-u", modelId: "t0", protocolAdapter: "openai-speech", voices: ["echo"], authenticated: false },
      { purpose: "tts", providerId: "api-a", modelId: "t1", protocolAdapter: "openai-speech", voices: ["nova", "alloy"], authenticated: true },
      { purpose: "live", providerId: "api-a", modelId: "l1", protocolAdapter: "openai-realtime", voices: ["marin"], authenticated: true },
    ])).toBe(true);
    expect(await f.svc.snapshot()).toMatchObject({
      tts: { enabled: false, provider: "openai", providerId: "api-a", modelId: "t1", voice: "nova" },
      call: { enabled: false, provider: "openai", providerId: "api-a", modelId: "l1", voice: "marin" },
    });
    expect(await f.svc.syncProviderModels([])).toBe(true);
    const cl = await f.svc.snapshot();
    expect(cl).toMatchObject({ tts: EMPTY, call: EMPTY });
    expect([cl.tts.providerId, cl.call.providerId]).toEqual([undefined, undefined]);
  });

  it("persists without leaks across reopen, keeps blank-edit keys, and isolates origins", async () => {
    const f = await mkSvc();
    await f.creds.modify("api-google-vertex", async () => ({ type: "api_key", key: "main-key" }));
    const saved = await f.cfg(0, { tts: TTS, call: CALL });
    expect(saved).toMatchObject({ revision: 1, tts: { hasCredential: true }, call: { hasCredential: true } });
    noKey(saved);
    noKey(await f.h.snapshot(KuloVoiceDoc, ctx));
    const live = { provider: "openai", modelId: "gpt-live-1", voice: "marin", apiKey: KEY };
    expect(await f.svc.liveConfig()).toEqual(live);
    await f.close();

    const r = await mkSvc({ dir: f.dir });
    expect(await r.svc.snapshot()).toEqual(saved);
    expect(await r.svc.liveConfig()).toEqual(live);
    expect(await r.creds.read("api-google-vertex")).toMatchObject({ type: "api_key", key: "main-key" });
    expect((await r.svc.probeCall()).call.status).toBe("ready");
    const blank = await r.cfg(1, { call: { ...CALL, apiKey: "", enabled: false } });
    expect(blank.call).toMatchObject({ enabled: false, hasCredential: true, status: "ready" });
    await rejCode(r.cfg(1, { asr: { enabled: false } }), "voice_revision_conflict", { status: 409 });
    await rejCode(r.svc.liveConfig(), "voice_call_disabled");
    expect(await r.svc.liveConfig({ allowDisabled: true })).toMatchObject({ apiKey: KEY });

    const vx = { ...CALL, provider: "vertex" as const, modelId: "gemini-3.8-live", voice: "Kore", apiKey: "" };
    await rejCode(r.cfg(2, { call: vx }), "voice_credential_required");
    expect((await r.svc.snapshot()).call.provider).toBe("openai");
    const sw = await r.cfg(2, { call: { ...vx, enabled: false } });
    expect(sw).toMatchObject({ call: { provider: "vertex", hasCredential: false, status: "unverified" }, tts: { hasCredential: true } });
    expect(await r.creds.list()).toHaveLength(2);
    await rejCode(r.svc.liveConfig({ allowDisabled: true }), "voice_credential_required");

    const g = await mkSvc();
    await g.cfg(0, { call: CALL, tts: TTS });
    const doc = (await g.h.snapshot(KuloVoiceDoc, ctx))!;
    for (const ref of [doc.tts.credentialRef!, doc.call.credentialRef!]) {
      await g.creds.modify(ref, async () => ({ type: "api_key", key: KEY, env: { KULO_API_KEY_ORIGIN: "https://other.example" } }));
    }
    expect(await g.svc.snapshot()).toMatchObject({ tts: { hasCredential: false }, call: { hasCredential: false } });
    await rejCode(g.svc.synthesize("hi"), "voice_credential_required");
    await rejCode(g.svc.liveConfig(), "voice_credential_required");
    expect(g.probe).not.toHaveBeenCalled();
  });

  it("validates inputs, rolls back write errors, serializes races, and gates ASR/TTS/probes", async () => {
    const f = await mkSvc({ fetch: mkF(async () => miniRes()) });
    const mod = vi.spyOn(f.creds, "modify");
    const bad: Array<[Omit<VoiceSettingsInput, "expectedRevision">, string]> = [
      [{ call: { ...CALL, projectId: "bad" } as never }, "invalid_voice_settings"],
      [{ call: { ...CALL, apiKey: `${KEY}\nX: y` } }, "invalid_voice_credential"],
      [{ tts: { ...TTS, provider: "__proto__" as never } }, "invalid_voice_settings"],
      [{ call: { ...CALL, provider: ["gemini"] as never } }, "invalid_voice_settings"],
    ];
    for (const [patch, code] of bad) await rejCode(f.cfg(0, patch), code);
    expect(mod).not.toHaveBeenCalled();

    mod.mockRejectedValueOnce(new Error(`write failed ${KEY}`));
    const wErr = await errOf(f.cfg(0, { asr: { enabled: false }, call: CALL }));
    expect(wErr).toMatchObject({ code: "voice_credential_write_failed" });
    noKey(String(wErr));
    expect(await f.svc.snapshot()).toMatchObject({ revision: 0, asr: { enabled: true }, call: { enabled: false, hasCredential: false } });
    expect((await f.h.snapshot(KuloVoiceDoc, ctx))?.cleanup).toEqual({});

    const race = await Promise.allSettled([f.cfg(0, { call: CALL }), f.cfg(0, { tts: TTS })]);
    expect([race[0]?.status, race[1]]).toEqual(["fulfilled", expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "voice_revision_conflict" }) })]);
    expect(await f.creds.list()).toHaveLength(1);

    expect(await f.svc.transcribe("/managed/a.webm")).toBe("识别结果。");
    expect(f.asr.transcribe).toHaveBeenCalledWith("/managed/a.webm", undefined);
    await f.cfg(1, { asr: { enabled: false } });
    await rejCode(f.svc.transcribe("/managed/a.webm"), "voice_asr_disabled");
    await rejCode(f.svc.prepareAsr(), "voice_asr_disabled");
    await rejCode(f.svc.synthesize("hi"), "voice_tts_disabled");
    await f.cfg(2, { tts: { ...TTS, enabled: false } });
    expect(await f.svc.synthesize("试听", undefined, { preview: true })).toMatchObject({ mimeType: "audio/mpeg" });
    await rejCode(f.svc.synthesize("普通"), "voice_tts_disabled");
    await f.cfg(3, { tts: TTS });
    expect(await f.svc.synthesize("你好")).toMatchObject({ mimeType: "audio/mpeg" });

    const fail = await mkSvc({
      asr: { status: () => ({ status: "unprepared" }), prepare: async () => Promise.reject(new Error("模型准备失败")), transcribe: vi.fn(), close: vi.fn() },
      probe: async () => Promise.reject(new Error(`rejected ${KEY}`)),
    });
    await rejCode(fail.svc.prepareAsr(), "voice_asr_prepare_failed");
    expect((await fail.svc.snapshot()).asr).toMatchObject({ status: "error", error: "模型准备失败" });
    await fail.cfg(0, { call: { ...CALL, enabled: false } });
    const pr = await fail.svc.probeCall();
    expect(pr).toMatchObject({ revision: 1, call: { status: "error", lastCheckedAt: 1000 } });
    noKey(pr.call.error);
    noKey(await fail.h.snapshot(KuloVoiceDoc, ctx));

    const gate = defer();
    const probe = vi.fn(() => gate.promise);
    const sp = await mkSvc({ probe });
    await sp.cfg(0, { call: CALL });
    const chk = sp.svc.probeCall();
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    await sp.cfg(1, { call: { ...CALL, voice: "cedar", apiKey: "" } });
    gate.resolve();
    expect((await chk).call).toMatchObject({ voice: "cedar", status: "unverified" });
  });

  it("resolves providerId-backed OpenAI ASR/TTS/Live and Fish Audio s3-pro-free", async () => {
    const sdkFetch = mkF(async (inp, init) => {
      const url = typeof inp === "string" ? inp : inp instanceof URL ? inp.href : inp.url;
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
      if (url.endsWith("/audio/speech") || url === FISH_URL) return mp3Res();
      return url.endsWith("/audio/transcriptions") ? jRes({ text: "SDK 转写成功" }) : new Response("404", { status: 404 });
    });
    const probe = vi.fn(async () => undefined);
    const mk = (id: string, purpose: string, adapter: string, voices: string[]) => ({
      providerId: OA, modelId: id, baseUrl: BASE, api: "openai-completions",
      model: { id, purpose, protocolAdapter: adapter }, protocolAdapter: adapter, voices, apiKey: KEY,
    });
    const map = new Map<string, unknown>([
      [`${OA}::gpt-4o-transcribe`, mk("gpt-4o-transcribe", "asr", "openai-asr", [])],
      [`${OA}::gpt-4o-mini-tts`, mk("gpt-4o-mini-tts", "tts", "openai-speech", ["alloy", "nova"])],
      [`${OA}::gpt-4o-realtime-preview`, mk("gpt-4o-realtime-preview", "live", "openai-realtime", ["marin"])],
      [`${FA}::s3-pro-free`, { baseUrl: "https://api.fish.audio/v1", apiKey: KEY, protocolAdapter: "fish-tts", preset: "fish-audio" }],
    ]);
    const resolveModel = async (p: string, m: string) => map.get(`${p}::${m}`) as never;
    const f = await mkSvc({ fetch: sdkFetch, probe, resolveModel });
    const saved = await f.cfg(0, {
      asr: { enabled: true, source: "provider", providerId: OA, modelId: "gpt-4o-transcribe" },
      tts: { enabled: true, provider: "openai", providerId: OA, modelId: "gpt-4o-mini-tts", voice: "nova", speed: "fast" },
      call: { enabled: true, provider: "openai", providerId: OA, modelId: "gpt-4o-realtime-preview", voice: "marin" },
    });
    expect(saved).toMatchObject({
      asr: { source: "provider", status: "ready", hasCredential: true },
      tts: { modelId: "gpt-4o-mini-tts", voice: "nova", hasCredential: true },
      call: { modelId: "gpt-4o-realtime-preview", hasCredential: true },
    });
    const wavFile = path.join(f.dir, "t.wav");
    fs.writeFileSync(wavFile, Buffer.from("RIFF....WAVEfmt "));
    expect(await f.svc.transcribe(wavFile)).toBe("SDK 转写成功");
    expect(await f.svc.synthesize("你好")).toEqual(MP3_OUT);
    expect((await f.svc.probeCall()).call.status).toBe("ready");
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({
      provider: "openai", baseUrl: BASE, modelId: "gpt-4o-realtime-preview", voice: "marin", apiKey: KEY,
    }), expect.any(Object));

    const g = await mkSvc({ fetch: sdkFetch, resolveModel });
    const fishCfg = { provider: "fish-audio" as const, providerId: FA, modelId: "s3-pro-free", voice: "default" };
    await g.svc.syncProviderModels([{ purpose: "tts", providerId: FA, modelId: "s3-pro-free", protocolAdapter: "fish-tts", preset: "fish-audio", voices: ["default"], authenticated: true }]);
    const bound = await g.svc.snapshot();
    expect(bound.tts).toMatchObject({ ...fishCfg, hasCredential: true });
    await g.cfg(bound.revision, { tts: { ...fishCfg, enabled: true, speed: "normal" } });
    expect(await g.svc.synthesize("你好 Fish")).toEqual(MP3_OUT);
    expect([sdkFetch.mock.calls.at(-1)?.[0], (sdkFetch.mock.calls.at(-1)?.[1] as RequestInit).headers]).toEqual([FISH_URL, expect.objectContaining({ model: "s3-pro-free" })]);
  });
});

describe("Hub local speech resource preparation and decoding", () => {
  it("deduplicates prepare, rejects incomplete model, and cancels on close", async () => {
    const fetcher = mkF(async () => new Response("down", { status: 503 }));
    const f = mkAsr({ fetch: fetcher });
    expect(f.svc.status()).toEqual({ status: "unprepared" });
    const res = await Promise.allSettled([f.svc.prepare(), f.svc.prepare(), f.svc.prepare()]);
    expect(res.every((r) => r.status === "rejected")).toBe(true);
    expect([nCalls(fetcher), String(fetcher.mock.calls[0]?.[0])]).toEqual([1, ASR_URL]);
    expect(f.svc.status()).toMatchObject({ status: "error", error: expect.stringContaining("下载失败") });
    await rejCode(f.svc.prepare(), "asr_download_failed");
    expect([nCalls(fetcher), f.statuses.some((s) => s.status === "ready")]).toEqual([2, false]);
    asrEmpty(f.dir);

    const mDir = useTempDir("kulo-asrm-");
    fs.writeFileSync(path.join(mDir, "model.int8.onnx"), "incomplete");
    const noop = vi.fn<typeof fetch>();
    await rejCode(mkAsr({ modelDirectory: mDir, fetch: noop }).svc.prepare(), "asr_model_invalid");
    expect([fs.readFileSync(path.join(mDir, "model.int8.onnx"), "utf8"), nCalls(noop)]).toEqual(["incomplete", 0]);

    const started = defer();
    const c = mkAsr({ fetch: (_u, o) => abortable(o!.signal!, started.resolve) });
    const p = rejCode(c.svc.prepare(), "asr_closed");
    await started.promise;
    c.svc.close();
    await p;
    await rejCode(c.svc.prepare(), "asr_closed");
  });

  it.each([
    ["origin", () => new Response(null, { status: 302, headers: { location: "https://untrusted.example.test/m" } }), "asr_download_origin"],
    ["size", () => new Response("big", { headers: { "Content-Length": "999999999" } }), "asr_download_size"],
    ["checksum", () => new Response("corrupt"), "asr_model_checksum"],
  ])("rejects bad download %s", async (_l, res, code) => {
    const run = vi.fn<VoiceAsrProcessRunner>();
    const f = mkAsr({ fetch: mkF(async () => res()), run });
    await rejCode(f.svc.prepare(), code);
    expect(run).not.toHaveBeenCalled();
    asrEmpty(f.dir);
  });

  it("decodes locally, recovers, rejects empty audio, and cancels queued/active runs", async () => {
    const run = vi.fn(mkRun("  请整理报表。  "));
    const f = mkAsr({ run }, true);
    await expect(f.svc.transcribe(f.audio)).resolves.toBe("请整理报表。");
    expect(run.mock.calls[0]![1]).toEqual(expect.arrayContaining(["-protocol_whitelist", "file,pipe", "-ac", "1", "-ar", "16000", "-f", "f32le"]));
    expect([run.mock.calls[1]![1][1], run.mock.calls[1]![2].native]).toEqual(["--transcribe", true]);
    asrEmpty(f.dir);

    let failOnce = true;
    const fl = mkAsr({
      run: vi.fn(mkRun("重试成功", () => {
        if (!failOnce) return;
        failOnce = false;
        throw new Error("private");
      })),
    }, true);
    await rejCode(fl.svc.transcribe(fl.audio), "asr_decode_failed", { message: "这段语音无法解码，请重新录制后重试。" });
    await expect(fl.svc.transcribe(fl.audio)).resolves.toBe("重试成功");

    const eRun = vi.fn(mkRun(""));
    const em = mkAsr({ run: eRun }, true);
    await rejCode(em.svc.transcribe(em.audio), "asr_no_speech");
    fs.truncateSync(em.audio, 0);
    await rejCode(em.svc.transcribe(em.audio), "asr_invalid_audio");
    expect(eRun).toHaveBeenCalledTimes(2);
    asrEmpty(em.dir);

    const st = defer();
    const gt = defer();
    const qRun = vi.fn<VoiceAsrProcessRunner>(async (c, a) => {
      if (c === "/test/ffmpeg") return mkRun("")(c, a, { signal: new AbortController().signal, native: false });
      st.resolve();
      await gt.promise;
      return JSON.stringify({ text: "第一条" });
    });
    const q = mkAsr({ run: qRun }, true);
    const first = q.svc.transcribe(q.audio);
    await st.promise;
    const qc = new AbortController();
    const qe = rej(q.svc.transcribe(q.audio, qc.signal), { name: "AbortError" });
    qc.abort();
    await qe;
    gt.resolve();
    await expect(first).resolves.toBe("第一条");
    expect(qRun).toHaveBeenCalledTimes(2);

    const ds = defer();
    const aRun = vi.fn<VoiceAsrProcessRunner>((_c, _a, o) => abortable(o.signal, ds.resolve));
    const a = mkAsr({ run: aRun }, true);
    const ac = new AbortController();
    const ae = rej(a.svc.transcribe(a.audio, ac.signal), { name: "AbortError" });
    await ds.promise;
    ac.abort();
    await ae;
    await vi.waitFor(() => asrEmpty(a.dir));
    expect(aRun).toHaveBeenCalledTimes(1);
  });
});

describe("official voice synthesis adapters", () => {
  const refId = "933563129e564b19a115bedd57b7406a";
  it.each([
    [
      "minimax-cn", { ...TTS_CFG, provider: "minimax-cn" as const, speed: "fast" as const }, "你好。",
      miniRes, MP3_OUT, "https://api.minimax.cn/v1/t2a_v2", { Authorization: `Bearer ${KEY}` },
      { model: TTS_CFG.modelId, text: "你好。", stream: false, output_format: "hex", voice_setting: { voice_id: TTS_CFG.voice, speed: 1.2 }, audio_setting: { format: "mp3", channel: 1 } },
    ],
    [
      "minimax-global", { ...TTS_CFG, provider: "minimax-global" as const, speed: "fast" as const }, "你好。",
      miniRes, MP3_OUT, "https://api.minimax.io/v1/t2a_v2", { Authorization: `Bearer ${KEY}` },
      { model: TTS_CFG.modelId, text: "你好。", stream: false, output_format: "hex", voice_setting: { voice_id: TTS_CFG.voice, speed: 1.2 }, audio_setting: { format: "mp3", channel: 1 } },
    ],
    [
      "gemini", { provider: "gemini" as const, modelId: "gemini-3.8-flash-tts", voice: "Kore", speed: "slow" as const }, "请慢一点。",
      () => jRes({ steps: [{ type: "user_input", content: [{ type: "audio", data: "ignored" }] }, { type: "model_output", content: [{ type: "audio", data: WAV.toString("base64"), mime_type: "audio/wav" }] }] }),
      WAV_OUT, GEM_URL, { "x-goog-api-key": KEY },
      { model: "gemini-3.8-flash-tts", response_format: { type: "audio", mime_type: "audio/wav" }, generation_config: { speech_config: [{ voice: "Kore" }] }, input: [{ type: "user_input", content: [{ type: "text", text: "请慢一点。", annotations: [{ type: "speech_metadata", style: "Speak slowly and clearly." }] }] }] },
    ],
    [
      "fish-free", { provider: "fish-audio" as const, protocolAdapter: "fish-tts" as const, modelId: "s3-pro-free", voice: "default", speed: "fast" as const }, "免费。",
      mp3Res, MP3_OUT, FISH_URL, { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", model: "s3-pro-free" },
      { text: "免费。", format: "mp3", mp3_bitrate: 128, prosody: { speed: 1.2, volume: 0 } },
    ],
    [
      "fish-pro", { provider: "fish-audio" as const, protocolAdapter: "fish-tts" as const, baseUrl: "https://api.fish.audio/v1", modelId: "s3-pro", voice: refId, speed: "slow" as const }, "自定义。",
      mp3Res, MP3_OUT, FISH_URL, { Authorization: `Bearer ${KEY}`, model: "s3-pro" },
      { text: "自定义。", format: "mp3", mp3_bitrate: 128, prosody: { speed: 0.85, volume: 0 }, reference_id: refId },
    ],
  ])("synthesizes via %s adapter", async (label, cfg, text, mkRes, out, url, headers, body) => {
    const f = mkF(async () => mkRes());
    expect(await synthesizeVoice(cfg, KEY, text, { fetch: f })).toEqual(out);
    expect(f.mock.calls[0]?.[0]).toBe(url);
    const req = f.mock.calls[0]?.[1] as RequestInit;
    expect(req.redirect).toBe("error");
    expect(req.headers).toMatchObject(headers);
    if (label === "gemini") expect(req.headers).not.toHaveProperty("Authorization");
    const parsed = JSON.parse(String(req.body));
    expect(parsed).toMatchObject(body);
    if (label === "fish-free") expect(["reference_id" in parsed, "latency" in parsed]).toEqual([false, false]);
  });

  it("validates inputs, size bounds, redaction, 402/403 errors, timeouts, and abort", async () => {
    const noop = vi.fn();
    await rej(synthesizeVoice({ ...TTS_CFG, provider: "https://other.example" as never }, KEY, "hi", { fetch: noop }), { status: 400 });
    await rejCode(synthesizeVoice(TTS_CFG, `${KEY}\nX: 1`, "hi", { fetch: noop }), "voice_tts_missing_credential");
    await rejCode(synthesizeVoice(TTS_CFG, KEY, "x".repeat(MAX_VOICE_TTS_TEXT + 1), { fetch: noop }), "invalid_voice_tts_text");
    expect(noop).not.toHaveBeenCalled();

    const run = (fn: typeof fetch, o = {}, cfg = TTS_CFG) => synthesizeVoice(cfg, KEY, "hi", { fetch: mkF(fn), ...o });
    await rejCode(run(async () => new Response("x", { headers: { "content-length": String(100 * 1024 * 1024) } })), "voice_tts_response_too_large");
    noKey(String(await errOf(run(async () => Promise.reject(new Error(`failed ${KEY}`))))));
    await rejCode(run(async () => new Response(KEY, { status: 403 })), "voice_tts_provider_error", { message: "语音合成认证失败，请检查 API Key。" });
    const qErr = await errOf(run(async () => new Response(KEY, { status: 402 }), {}, { provider: "fish-audio", modelId: "s3-pro", voice: "default", speed: "normal" }));
    expect(qErr).toMatchObject({ code: "voice_tts_provider_error", message: "语音合成额度不足，请检查账户余额或切换至免费模型。" });
    noKey(String(qErr));

    const stall = async () => new Response(new ReadableStream({ start() {} }));
    await rejCode(run(stall, { timeoutMs: 10 }), "voice_tts_timeout");
    const ctl = new AbortController();
    const pend = run(stall, { signal: ctl.signal });
    ctl.abort(new DOMException("Stopped", "AbortError"));
    await rej(pend, { name: "AbortError" });
  });

  it.each([
    [1008, MP3.toString("hex")], [0, "00f"], [0, "00gg"], [0, "00000000"], [0, "https://untrusted.example/audio"],
  ] as const)("refuses malformed MiniMax body %#", async (code, audio) => {
    const f = mkF(async () => jRes({ base_resp: { status_code: code, status_msg: KEY }, data: { audio } }));
    const err = await errOf(synthesizeVoice(TTS_CFG, KEY, "hi", { fetch: f }));
    expect(err).toBeInstanceOf(Error);
    noKey(String(err));
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("speech generation tool", () => {
  it("publishes managed audio with callId, replays receipt, and deduplicates concurrent calls", async () => {
    const f = await mkTools();
    expect(f.init.tools?.map((t) => t.name)).toEqual(["kulo_synthesize_speech"]);
    const api = { ...f.api, callId: "main-call" };
    const r1 = await f.run(undefined, f.init, api);
    const { assetId } = r1.details as { assetId: string };
    expect(r1.details).toMatchObject({ status: "published", reused: false });
    expect(f.synth).toHaveBeenCalledWith("你好，Kulo。", undefined);
    expect(f.pubs.get(assetId)).toMatchObject({ source: { conversationId: 1, topicId: "root" }, callId: api.callId });
    const st = f.up.getUpload(assetId)!;
    expect(f.up.readUploadBytes(st)).toEqual(WAV);
    expect(st.record).toMatchObject({ ownerId: "agent:1", kind: "audio", mimeType: "audio/wav", presentation: "voice", referenceScopes: ["conversation:1"] });
    expect(JSON.stringify(r1)).not.toMatch(/apiKey|credential|Authorization/);
    expect(f.assertActive.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect((await f.run(undefined, f.ext(), api)).details).toMatchObject({ status: "published", assetId, reused: true });
    const metas = fs.readdirSync(f.up.dir).filter((n) => n.endsWith(".meta.json")).length;
    expect([nCalls(f.pub), nCalls(f.synth), metas]).toEqual([1, 1, 1]);

    const g = await mkTools();
    const gt = g.delay();
    const [a, b] = [g.run(), g.run()];
    await vi.waitFor(() => expect(g.synth).toHaveBeenCalledTimes(1));
    gt.resolve();
    const [ra, rb] = await Promise.all([a, b]);
    expect((ra.details as { assetId: string }).assetId).toBe((rb.details as { assetId: string }).assetId);
    expect([rb.details, nCalls(g.pub)]).toEqual([expect.objectContaining({ reused: true }), 1]);
  });

  it("handles Worker pending_review, retries interrupted publish/commit, and refuses unknown calls", async () => {
    const f = await mkTools();
    Object.assign(f.src, WORKER);
    const id = ((await f.run()).details as { assetId: string }).assetId;
    expect(f.pubs.get(id)).toMatchObject({ source: WORKER, callId: f.api.callId });
    expect((await f.run(undefined, f.ext())).details).toMatchObject({ status: "pending_review", assetId: id, reused: true });
    expect([nCalls(f.synth), nCalls(f.pub)]).toEqual([1, 1]);

    for (const worker of [false, true]) {
      const g = await mkTools();
      if (worker) Object.assign(g.src, WORKER);
      g.pub.mockRejectedValueOnce(new Error("interrupted"));
      await rejCode(g.run(), "voice_speech_publication_failed");
      const before = await g.op();
      expect(before).toMatchObject({ status: "generated", asset: { kind: "audio" } });
      const want = worker ? "pending_review" : "published";
      expect((await g.run(undefined, g.ext())).details).toMatchObject({ status: want, assetId: before.asset!.id, reused: true });
      expect([(await g.op()).status, nCalls(g.synth), g.pubs.size]).toEqual([want, 1, 1]);
      expect(g.up.readUploadBytes(g.up.getUpload(before.asset!.id)!)).toEqual(WAV);
      expect(g.pub.mock.calls.map((c) => c[2])).toEqual([g.api.callId, g.api.callId]);
    }

    const c = await mkTools();
    let n = 0;
    const norm = c.api.commit.bind(c.api);
    c.api.commit = (async (...a: Parameters<ToolExecutionApi["commit"]>) => {
      if (++n === 3) throw new Error("commit fail");
      return norm(...a);
    }) as ToolExecutionApi["commit"];
    await rejCode(c.run(), "voice_speech_publication_failed");
    expect((await c.run(undefined, c.ext())).details).toMatchObject({ status: "published", reused: true });
    expect([nCalls(c.synth), c.pubs.size, c.pub.mock.calls.map((x) => x[2])]).toEqual([1, 1, [c.api.callId, c.api.callId]]);

    const u = await mkTools();
    const gt = u.delay();
    const pend = u.run();
    await vi.waitFor(() => expect(u.synth).toHaveBeenCalledTimes(1));
    await rejCode(u.run(undefined, u.ext()), "voice_speech_submission_unknown");
    expect(u.synth).toHaveBeenCalledTimes(1);
    gt.resolve();
    await pend;
  });

  it.each([
    ["voice_tts_disabled", (f: Awaited<ReturnType<typeof mkTools>>) => (f.set.tts.enabled = false)],
    ["voice_credential_required", (f: Awaited<ReturnType<typeof mkTools>>) => (f.set.tts.hasCredential = false)],
    ["voice_speech_scope_denied", (f: Awaited<ReturnType<typeof mkTools>>) => (f.src.readOnly = true)],
    ["voice_speech_scope_denied", (f: Awaited<ReturnType<typeof mkTools>>) => (f.src.conversationId = 999)],
    ["voice_speech_scope_revoked", (f: Awaited<ReturnType<typeof mkTools>>) => f.revoke()],
  ])("blocks pre-flight %s without synthesizing", async (code, mutate) => {
    const f = await mkTools();
    mutate(f);
    await rejCode(f.run(), code);
    expect([nCalls(f.synth), nCalls(f.pub), await f.h.snapshot(KuloSpeechGenerationsDoc, ctx)]).toEqual([0, 0, undefined]);
  });

  it("handles abort, mid-flight stop/disable, call conflict, missing asset, and secret redaction", async () => {
    const ab = await mkTools();
    const ctl = new AbortController();
    ctl.abort();
    await expect(ab.run(undefined, ab.init, ab.api, withAbortSignal(ctl.signal, ctx))).rejects.toThrow();
    expect([nCalls(ab.synth), nCalls(ab.pub)]).toEqual([0, 0]);

    const st = await mkTools();
    Object.assign(st.src, WORKER);
    st.synth.mockImplementationOnce(async () => {
      st.revoke();
      return WAV_OUT;
    });
    await rejCode(st.run(), "voice_speech_scope_revoked");
    expect([nCalls(st.pub), fs.existsSync(st.up.dir), (await st.op()).status]).toEqual([0, false, "failed"]);

    const dis = await mkTools();
    dis.synth.mockImplementationOnce(async () => {
      dis.set.tts.enabled = false;
      return WAV_OUT;
    });
    await rejCode(dis.run(), "voice_tts_disabled");
    expect(dis.pub).not.toHaveBeenCalled();

    const c = await mkTools();
    const r1 = await c.run();
    await rejCode(c.run("other"), "voice_speech_call_conflict");
    fs.unlinkSync(c.up.getUpload((r1.details as { assetId: string }).assetId)!.filePath);
    await rejCode(c.run(), "voice_speech_asset_missing");
    expect(c.synth).toHaveBeenCalledTimes(1);

    const lk = await mkTools();
    const sec = "synthetic-provider-key";
    lk.synth.mockRejectedValueOnce(new Error(`network ${sec}`));
    noKey(String(await errOf(lk.run())), sec);
    noKey(await lk.h.snapshot(KuloSpeechGenerationsDoc, ctx), sec);
    await rejCode(lk.run(), "voice_speech_generation_failed");
    expect(lk.synth).toHaveBeenCalledTimes(1);
  });
});
