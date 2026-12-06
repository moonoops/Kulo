import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { Harness, createRegistry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ChatAttachment, MediaJobSource, VoiceSettingsInput, VoiceSnapshot } from "@kulo/protocol";
import { makeApiKeyCred } from "./helpers/domain-fixtures.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { autoCleanup, createDeferred, registerCleanup, useTempDir, writeFile } from "./helpers/temp-env.js";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import { KuloVoiceDoc, KuloVoiceService, VoiceError, type KuloVoiceOptions, type VoiceAsrEngine } from "../packages/hub/src/voice-service.js";
import { LocalVoiceAsr, type LocalVoiceAsrOptions, type LocalVoiceAsrStatus, type VoiceAsrProcessRunner } from "../packages/hub/src/voice-asr.js";
import { MAX_VOICE_TTS_TEXT, synthesizeVoice, type VoiceSynthesisConfig } from "../packages/hub/src/voice-tts.js";
import { createVoiceToolsExtension, KuloSpeechGenerationsDoc } from "../packages/hub/src/tools-voice.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";

const KEY = "syn-k";
const OA = "api-openai";
const FA = "api-fish-audio";
const BASE = "https://n.test/v1";
const FISH_URL = "https://api.fish.audio/v1/tts";
const GEM_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const ASR_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2";
const MP3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0]);
const WAV = Buffer.from("UklGRigAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQQAAAAAAAAA", "base64");
const WAV_OUT = { bytes: WAV, mimeType: "audio/wav" as const };
const MP3_OUT = { bytes: MP3, mimeType: "audio/mpeg" as const };
const EMPTY = { enabled: false, modelId: "", voice: "" };
const TTS_CFG: VoiceSynthesisConfig = { provider: "minimax-cn", modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal" };
const TTS = { ...TTS_CFG, enabled: true, apiKey: KEY } as const;
const CALL = { enabled: true, provider: "openai", modelId: "gpt-live-1", voice: "marin", apiKey: KEY } as const;
const WORKER = { ticketId: "T-0001", runEpoch: 1 };

const oc = (o: Record<string, unknown>) => expect.objectContaining(o);
const wf = vi.waitFor;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const match = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const jRes = (b: unknown, init?: ResponseInit) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" }, ...init });
const miniRes = () => jRes({ base_resp: { status_code: 0 }, data: { audio: MP3.toString("hex") } });
const mp3Res = () => new Response(MP3, { status: 200, headers: { "content-type": "audio/mpeg" } });
const mkF = (fn: typeof fetch) => vi.fn<typeof fetch>(fn);
const rej = (p: Promise<unknown>, patch: Record<string, unknown>) => expect(p).rejects.toMatchObject(patch);
const rejC = (p: Promise<unknown>, code: string, extra?: Record<string, unknown>) => rej(p, { code, ...extra });
const errOf = (p: Promise<unknown>) => p.catch((e: unknown) => e);
const noKey = (v: unknown, s = KEY) => expect(typeof v === "string" ? v : JSON.stringify(v)).not.toContain(s);
const asrEmpty = (d: string) => eq(fs.readdirSync(path.join(d, "voice", "asr")), []);
const nC = (fn: { mock: { calls: unknown[] } }) => fn.mock.calls.length;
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

async function openH(dir: string) {
  const { models, providerId, modelId } = createScriptedModels({ provider: "voice-test", modelId: "test" });
  const h = await Harness.open(await openNodeSqliteStorage(path.join(dir, "state.sqlite")), { models, registry: createRegistry() }, ctx);
  await h.root(ctx, { agent: { model: { provider: providerId, modelId } } });
  return { h, close: autoCleanup(() => h.close(ctx)) };
}

async function mkSvc(opts: Partial<KuloVoiceOptions> & { dir?: string, asr?: VoiceAsrEngine } = {}) {
  const dir = opts.dir ?? useTempDir("kulo-vs-");
  const { h, close } = await openH(dir);
  const creds = new FileCredentialStore(path.join(dir, "credentials.json"));
  const asr = opts.asr ?? { status: vi.fn(() => ({ status: "unprepared" as const })), prepare: vi.fn(async () => undefined), transcribe: vi.fn(async () => "ok"), close: vi.fn() };
  const probe = opts.probe ?? vi.fn(async () => undefined);
  const svc = new KuloVoiceService({ harness: h, credentials: creds, asr, onChanged: vi.fn(), probe, fetch: opts.fetch, resolveModel: opts.resolveModel, now: () => 1000 });
  await svc.initialize({ prepareAsr: false });
  const cfg = (rev: number, patch: Omit<VoiceSettingsInput, "expectedRevision">) => svc.configure({ expectedRevision: rev, ...patch });
  return { dir, h, creds, asr, svc, probe, cfg, snap: () => svc.snapshot(), doc: () => h.snapshot(KuloVoiceDoc, ctx), close };
}

function mkAsr(opts: Partial<LocalVoiceAsrOptions> = {}, withAudio = false) {
  const dir = useTempDir("kulo-asr-");
  const statuses: LocalVoiceAsrStatus[] = [];
  const svc = new LocalVoiceAsr({ stateDir: dir, ffmpegPath: withAudio ? "/test/ffmpeg" : process.execPath, onStatus: (s) => statuses.push(s), ...opts });
  registerCleanup(() => svc.close());
  const audio = path.join(dir, "voice.webm");
  if (withAudio) {
    fs.mkdirSync(path.join(dir, "voice", "asr"), { recursive: true });
    writeFile(audio, "audio");
    vi.spyOn(svc, "prepare").mockResolvedValue();
  }
  return { svc, dir, statuses, audio };
}

async function mkTools() {
  const dir = useTempDir("kulo-vt-");
  const { h } = await openH(dir);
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
  const ext = () => createVoiceToolsExtension({ service: () => service, uploads: () => up, scope: async () => structuredClone(src), assertActive, publish: pub });
  const init = ext();
  const run = (text = "hi", sel = init, a = api, c = ctx) => sel.tools![0]!.execute({ text }, a, c);
  const onSynth = (fn: () => unknown) => synth.mockImplementationOnce(async () => (await fn(), WAV_OUT));
  const delay = (g = createDeferred()) => (onSynth(() => g.promise), g);
  return {
    h, up, src, set, synth, assertActive, pub, pubs, api, ext, init, run, onSynth, delay,
    replay: (a = api) => run(undefined, ext(), a),
    doc: () => h.snapshot(KuloSpeechGenerationsDoc, ctx),
    op: async () => Object.values((await h.snapshot(KuloSpeechGenerationsDoc, ctx))!.operations)[0]!,
    revoke: () => {
      ok = false;
    },
    counts: () => [nC(synth), nC(pub)],
  };
}

describe("voice settings and isolation", () => {
  it("defaults empty models, enforces selection, migrates, and syncs bindings", async () => {
    const f = await mkSvc();
    const s0 = await f.snap();
    match(s0, { revision: 0, asr: { enabled: true, status: "unprepared" }, tts: { ...EMPTY, speed: "normal", hasCredential: false }, call: { ...EMPTY, hasCredential: false, status: "unverified" } });
    eq([s0.tts.provider, s0.call.provider, nC(f.asr.prepare)], [undefined, undefined, 0]);
    await f.svc.initialize();
    await wf(() => expect(f.asr.prepare).toHaveBeenCalledTimes(1));

    for (const p of [
      f.cfg(0, { tts: { ...EMPTY, enabled: true, speed: "normal" } }), f.cfg(0, { call: { ...EMPTY, enabled: true } }),
      f.svc.synthesize("a", undefined, { preview: true }), f.svc.liveConfig({ allowDisabled: true }),
    ]) await rejC(p, "voice_model_required", { status: 409 });

    await f.h.commit(async (tx) => {
      const doc = await tx.doc(KuloVoiceDoc);
      delete doc.defaultsMigratedV2;
      doc.tts = { ...TTS_CFG, enabled: false, speed: "fast" };
      doc.call = { enabled: false, provider: "openai", modelId: "gpt-live-1", voice: "marin", status: "unverified" };
    }, ctx);
    await f.svc.initialize({ prepareAsr: false });
    const mig = await f.snap();
    match(mig, { tts: { ...EMPTY, speed: "fast" }, call: EMPTY });
    eq([mig.tts.provider, mig.call.provider], [undefined, undefined]);

    expect(await f.svc.syncProviderModels([
      { purpose: "tts", providerId: "api-u", modelId: "t0", protocolAdapter: "openai-speech", voices: ["echo"], authenticated: false },
      { purpose: "tts", providerId: "api-a", modelId: "t1", protocolAdapter: "openai-speech", voices: ["nova", "alloy"], authenticated: true },
      { purpose: "live", providerId: "api-a", modelId: "l1", protocolAdapter: "openai-realtime", voices: ["marin"], authenticated: true },
    ])).toBe(true);
    match(await f.snap(), {
      tts: { enabled: false, provider: "openai", providerId: "api-a", modelId: "t1", voice: "nova" },
      call: { enabled: false, provider: "openai", providerId: "api-a", modelId: "l1", voice: "marin" },
    });
    expect(await f.svc.syncProviderModels([])).toBe(true);
    const cl = await f.snap();
    match(cl, { tts: EMPTY, call: EMPTY });
    eq([cl.tts.providerId, cl.call.providerId], [undefined, undefined]);
  });

  it("persists without leaks across reopen, keeps blank-edit keys, isolates origins", async () => {
    const f = await mkSvc();
    await f.creds.modify("api-google-vertex", async () => makeApiKeyCred("main-k"));
    const saved = await f.cfg(0, { tts: TTS, call: CALL });
    match(saved, { revision: 1, tts: { hasCredential: true }, call: { hasCredential: true } });
    noKey(saved);
    noKey(await f.doc());
    const live = { provider: "openai", modelId: "gpt-live-1", voice: "marin", apiKey: KEY };
    eq(await f.svc.liveConfig(), live);
    await f.close();

    const r = await mkSvc({ dir: f.dir });
    eq([await r.snap(), await r.svc.liveConfig()], [saved, live]);
    match(await r.creds.read("api-google-vertex"), { type: "api_key", key: "main-k" });
    eq((await r.svc.probeCall()).call.status, "ready");
    match((await r.cfg(1, { call: { ...CALL, apiKey: "", enabled: false } })).call, { enabled: false, hasCredential: true, status: "ready" });
    await rejC(r.cfg(1, { asr: { enabled: false } }), "voice_revision_conflict", { status: 409 });
    await rejC(r.svc.liveConfig(), "voice_call_disabled");
    match(await r.svc.liveConfig({ allowDisabled: true }), { apiKey: KEY });

    const vx = { ...CALL, provider: "vertex" as const, modelId: "gemini-3.8-live", voice: "Kore", apiKey: "" };
    await rejC(r.cfg(2, { call: vx }), "voice_credential_required");
    eq((await r.snap()).call.provider, "openai");
    match(await r.cfg(2, { call: { ...vx, enabled: false } }), { call: { provider: "vertex", hasCredential: false, status: "unverified" }, tts: { hasCredential: true } });
    expect(await r.creds.list()).toHaveLength(2);
    await rejC(r.svc.liveConfig({ allowDisabled: true }), "voice_credential_required");

    const g = await mkSvc();
    await g.cfg(0, { call: CALL, tts: TTS });
    const doc = (await g.doc())!;
    for (const ref of [doc.tts.credentialRef!, doc.call.credentialRef!]) {
      await g.creds.modify(ref, async () => makeApiKeyCred(KEY, { KULO_API_KEY_ORIGIN: "https://other.test" }));
    }
    match(await g.snap(), { tts: { hasCredential: false }, call: { hasCredential: false } });
    await rejC(g.svc.synthesize("hi"), "voice_credential_required");
    await rejC(g.svc.liveConfig(), "voice_credential_required");
    expect(g.probe).not.toHaveBeenCalled();
  });

  it("validates inputs, rolls back errors, serializes races, gates ASR/TTS/probes", async () => {
    const f = await mkSvc({ fetch: mkF(async () => miniRes()) });
    const mod = vi.spyOn(f.creds, "modify");
    const bad: Array<[Omit<VoiceSettingsInput, "expectedRevision">, string]> = [
      [{ call: { ...CALL, projectId: "bad" } as never }, "invalid_voice_settings"],
      [{ call: { ...CALL, apiKey: `${KEY}\nX: y` } }, "invalid_voice_credential"],
      [{ tts: { ...TTS, provider: "__proto__" as never } }, "invalid_voice_settings"],
      [{ call: { ...CALL, provider: ["gemini"] as never } }, "invalid_voice_settings"],
    ];
    for (const [patch, code] of bad) await rejC(f.cfg(0, patch), code);
    expect(mod).not.toHaveBeenCalled();

    mod.mockRejectedValueOnce(new Error(`write failed ${KEY}`));
    const wErr = await errOf(f.cfg(0, { asr: { enabled: false }, call: CALL }));
    match(wErr, { code: "voice_credential_write_failed" });
    noKey(String(wErr));
    match(await f.snap(), { revision: 0, asr: { enabled: true }, call: { enabled: false, hasCredential: false } });
    eq((await f.doc())?.cleanup, {});

    const race = await Promise.allSettled([f.cfg(0, { call: CALL }), f.cfg(0, { tts: TTS })]);
    eq([race[0]?.status, race[1], (await f.creds.list()).length], ["fulfilled", oc({ status: "rejected", reason: oc({ code: "voice_revision_conflict" }) }), 1]);

    eq(await f.svc.transcribe("/managed/a.webm"), "ok");
    expect(f.asr.transcribe).toHaveBeenCalledWith("/managed/a.webm", undefined);
    await f.cfg(1, { asr: { enabled: false } });
    for (const [p, c] of [
      [f.svc.transcribe("/managed/a.webm"), "voice_asr_disabled"], [f.svc.prepareAsr(), "voice_asr_disabled"],
      [f.svc.synthesize("hi"), "voice_tts_disabled"],
    ] as const) await rejC(p, c);
    await f.cfg(2, { tts: { ...TTS, enabled: false } });
    match(await f.svc.synthesize("a", undefined, { preview: true }), { mimeType: "audio/mpeg" });
    await rejC(f.svc.synthesize("a"), "voice_tts_disabled");
    await f.cfg(3, { tts: TTS });
    match(await f.svc.synthesize("a"), { mimeType: "audio/mpeg" });

    const fail = await mkSvc({
      asr: { status: () => ({ status: "unprepared" }), prepare: async () => Promise.reject(new Error("prep fail")), transcribe: vi.fn(), close: vi.fn() },
      probe: async () => Promise.reject(new Error(`rejected ${KEY}`)),
    });
    await rejC(fail.svc.prepareAsr(), "voice_asr_prepare_failed");
    match((await fail.snap()).asr, { status: "error", error: "prep fail" });
    await fail.cfg(0, { call: { ...CALL, enabled: false } });
    const pr = await fail.svc.probeCall();
    match(pr, { revision: 1, call: { status: "error", lastCheckedAt: 1000 } });
    noKey(pr.call.error);
    noKey(await fail.doc());

    const gate = createDeferred();
    const probe = vi.fn(() => gate.promise);
    const sp = await mkSvc({ probe });
    await sp.cfg(0, { call: CALL });
    const chk = sp.svc.probeCall();
    await wf(() => expect(probe).toHaveBeenCalledTimes(1));
    await sp.cfg(1, { call: { ...CALL, voice: "cedar", apiKey: "" } });
    gate.resolve();
    match((await chk).call, { voice: "cedar", status: "unverified" });
  });

  it("resolves providerId-backed OpenAI ASR/TTS/Live and Fish Audio s3-pro-free", async () => {
    const sdkFetch = mkF(async (inp, init) => {
      const url = typeof inp === "string" ? inp : inp instanceof URL ? inp.href : inp.url;
      eq(new Headers(init?.headers).get("authorization"), `Bearer ${KEY}`);
      if (url.endsWith("/audio/speech") || url === FISH_URL) return mp3Res();
      return url.endsWith("/audio/transcriptions") ? jRes({ text: "sdk" }) : new Response("404", { status: 404 });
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
    match(await f.cfg(0, {
      asr: { enabled: true, source: "provider", providerId: OA, modelId: "gpt-4o-transcribe" },
      tts: { enabled: true, provider: "openai", providerId: OA, modelId: "gpt-4o-mini-tts", voice: "nova", speed: "fast" },
      call: { enabled: true, provider: "openai", providerId: OA, modelId: "gpt-4o-realtime-preview", voice: "marin" },
    }), {
      asr: { source: "provider", status: "ready", hasCredential: true },
      tts: { modelId: "gpt-4o-mini-tts", voice: "nova", hasCredential: true },
      call: { modelId: "gpt-4o-realtime-preview", hasCredential: true },
    });
    const wavFile = path.join(f.dir, "t.wav");
    writeFile(wavFile, Buffer.from("RIFF....WAVEfmt "));
    eq([await f.svc.transcribe(wavFile), await f.svc.synthesize("a"), (await f.svc.probeCall()).call.status], ["sdk", MP3_OUT, "ready"]);
    expect(probe).toHaveBeenCalledWith(oc({ provider: "openai", baseUrl: BASE, modelId: "gpt-4o-realtime-preview", voice: "marin", apiKey: KEY }), expect.any(Object));

    const g = await mkSvc({ fetch: sdkFetch, resolveModel });
    const fishCfg = { provider: "fish-audio" as const, providerId: FA, modelId: "s3-pro-free", voice: "default" };
    await g.svc.syncProviderModels([{ purpose: "tts", providerId: FA, modelId: "s3-pro-free", protocolAdapter: "fish-tts", preset: "fish-audio", voices: ["default"], authenticated: true }]);
    const bound = await g.snap();
    match(bound.tts, { ...fishCfg, hasCredential: true });
    await g.cfg(bound.revision, { tts: { ...fishCfg, enabled: true, speed: "normal" } });
    eq(await g.svc.synthesize("hi"), MP3_OUT);
    const last = sdkFetch.mock.calls.at(-1)!;
    eq([last[0], (last[1] as RequestInit).headers], [FISH_URL, oc({ model: "s3-pro-free" })]);
  });
});

describe("Hub local ASR", () => {
  it("deduplicates prepare, rejects incomplete model, and cancels on close", async () => {
    const fetcher = mkF(async () => new Response("down", { status: 503 }));
    const f = mkAsr({ fetch: fetcher });
    eq(f.svc.status(), { status: "unprepared" });
    const res = await Promise.allSettled([f.svc.prepare(), f.svc.prepare(), f.svc.prepare()]);
    eq([res.every((r) => r.status === "rejected"), nC(fetcher), String(fetcher.mock.calls[0]?.[0])], [true, 1, ASR_URL]);
    match(f.svc.status(), { status: "error", error: expect.stringContaining("下载失败") });
    await rejC(f.svc.prepare(), "asr_download_failed");
    eq([nC(fetcher), f.statuses.some((s) => s.status === "ready")], [2, false]);
    asrEmpty(f.dir);

    const mDir = useTempDir("kulo-asrm-");
    const mFile = path.join(mDir, "model.int8.onnx");
    writeFile(mFile, "incomplete");
    const noop = vi.fn<typeof fetch>();
    await rejC(mkAsr({ modelDirectory: mDir, fetch: noop }).svc.prepare(), "asr_model_invalid");
    eq([fs.readFileSync(mFile, "utf8"), nC(noop)], ["incomplete", 0]);

    const started = createDeferred();
    const c = mkAsr({ fetch: (_u, o) => abortable(o!.signal!, started.resolve) });
    const p = rejC(c.svc.prepare(), "asr_closed");
    await started.promise;
    c.svc.close();
    await p;
    await rejC(c.svc.prepare(), "asr_closed");
  });

  it.each([
    ["origin", () => new Response(null, { status: 302, headers: { location: "https://untrusted.test/m" } }), "asr_download_origin"],
    ["size", () => new Response("big", { headers: { "Content-Length": "999999999" } }), "asr_download_size"],
    ["checksum", () => new Response("corrupt"), "asr_model_checksum"],
  ])("rejects bad download %s", async (_l, res, code) => {
    const run = vi.fn<VoiceAsrProcessRunner>();
    const f = mkAsr({ fetch: mkF(async () => res()), run });
    await rejC(f.svc.prepare(), code);
    expect(run).not.toHaveBeenCalled();
    asrEmpty(f.dir);
  });

  it("decodes locally, recovers, rejects empty audio, and cancels queued/active runs", async () => {
    const run = vi.fn(mkRun("  ok  "));
    const f = mkAsr({ run }, true);
    await expect(f.svc.transcribe(f.audio)).resolves.toBe("ok");
    eq(run.mock.calls[0]![1], expect.arrayContaining(["-protocol_whitelist", "file,pipe", "-ac", "1", "-ar", "16000", "-f", "f32le"]));
    eq([run.mock.calls[1]![1][1], run.mock.calls[1]![2].native], ["--transcribe", true]);
    asrEmpty(f.dir);

    let failOnce = true;
    const fl = mkAsr({
      run: vi.fn(mkRun("ok2", () => {
        if (!failOnce) return;
        failOnce = false;
        throw new Error("private");
      })),
    }, true);
    await rejC(fl.svc.transcribe(fl.audio), "asr_decode_failed", { message: "这段语音无法解码，请重新录制后重试。" });
    await expect(fl.svc.transcribe(fl.audio)).resolves.toBe("ok2");

    const eRun = vi.fn(mkRun(""));
    const em = mkAsr({ run: eRun }, true);
    await rejC(em.svc.transcribe(em.audio), "asr_no_speech");
    fs.truncateSync(em.audio, 0);
    await rejC(em.svc.transcribe(em.audio), "asr_invalid_audio");
    expect(eRun).toHaveBeenCalledTimes(2);
    asrEmpty(em.dir);

    const [st, gt] = [createDeferred(), createDeferred()];
    const qRun = vi.fn<VoiceAsrProcessRunner>(async (c, a) => {
      if (c === "/test/ffmpeg") return mkRun("")(c, a, { signal: new AbortController().signal, native: false });
      st.resolve();
      await gt.promise;
      return JSON.stringify({ text: "t1" });
    });
    const q = mkAsr({ run: qRun }, true);
    const first = q.svc.transcribe(q.audio);
    await st.promise;
    const qc = new AbortController();
    const qe = rej(q.svc.transcribe(q.audio, qc.signal), { name: "AbortError" });
    qc.abort();
    await qe;
    gt.resolve();
    eq([await first, nC(qRun)], ["t1", 2]);

    const ds = createDeferred();
    const aRun = vi.fn<VoiceAsrProcessRunner>((_c, _a, o) => abortable(o.signal, ds.resolve));
    const a = mkAsr({ run: aRun }, true);
    const ac = new AbortController();
    const ae = rej(a.svc.transcribe(a.audio, ac.signal), { name: "AbortError" });
    await ds.promise;
    ac.abort();
    await ae;
    await wf(() => asrEmpty(a.dir));
    expect(aRun).toHaveBeenCalledTimes(1);
  });
});

describe("official TTS adapters", () => {
  const refId = "933563129e564b19a115bedd57b7406a";
  const auth = { Authorization: `Bearer ${KEY}` };
  const miniRow = (provider: "minimax-cn" | "minimax-global", host: string) => [
    provider, { ...TTS_CFG, provider, speed: "fast" as const }, "a", miniRes, MP3_OUT, `https://${host}/v1/t2a_v2`, auth,
    { model: TTS_CFG.modelId, text: "a", stream: false, output_format: "hex", voice_setting: { voice_id: TTS_CFG.voice, speed: 1.2 }, audio_setting: { format: "mp3", channel: 1 } },
  ] as const;
  const fishRow = (label: string, modelId: string, voice: string, speed: "fast" | "slow", text: string, ex: { baseUrl?: string, headers?: Record<string, string>, body?: Record<string, unknown> } = {}) => [
    label, { provider: "fish-audio" as const, protocolAdapter: "fish-tts" as const, modelId, voice, speed, ...(ex.baseUrl ? { baseUrl: ex.baseUrl } : {}) },
    text, mp3Res, MP3_OUT, FISH_URL, { ...auth, model: modelId, ...ex.headers },
    { text, format: "mp3", mp3_bitrate: 128, prosody: { speed: speed === "fast" ? 1.2 : 0.85, volume: 0 }, ...ex.body },
  ] as const;
  const gemRes = () => jRes({ steps: [{ type: "user_input", content: [{ type: "audio", data: "ignored" }] }, { type: "model_output", content: [{ type: "audio", data: WAV.toString("base64"), mime_type: "audio/wav" }] }] });
  const gemBody = {
    model: "gemini-3.8-flash-tts", response_format: { type: "audio", mime_type: "audio/wav" },
    generation_config: { speech_config: [{ voice: "Kore" }] },
    input: [{ type: "user_input", content: [{ type: "text", text: "c", annotations: [{ type: "speech_metadata", style: "Speak slowly and clearly." }] }] }],
  };
  it.each([
    miniRow("minimax-cn", "api.minimax.cn"),
    miniRow("minimax-global", "api.minimax.io"),
    ["gemini", { provider: "gemini" as const, modelId: "gemini-3.8-flash-tts", voice: "Kore", speed: "slow" as const }, "c", gemRes, WAV_OUT, GEM_URL, { "x-goog-api-key": KEY }, gemBody],
    fishRow("fish-free", "s3-pro-free", "default", "fast", "a", { headers: { "Content-Type": "application/json" } }),
    fishRow("fish-pro", "s3-pro", refId, "slow", "b", { baseUrl: "https://api.fish.audio/v1", body: { reference_id: refId } }),
  ])("synthesizes via %s", async (label, cfg, text, mkRes, out, url, headers, body) => {
    const f = mkF(async () => mkRes());
    eq(await synthesizeVoice(cfg, KEY, text, { fetch: f }), out);
    const [reqUrl, req] = [f.mock.calls[0]?.[0], f.mock.calls[0]?.[1] as RequestInit];
    eq([reqUrl, req.redirect], [url, "error"]);
    match(req.headers, headers);
    if (label === "gemini") expect(req.headers).not.toHaveProperty("Authorization");
    const parsed = JSON.parse(String(req.body));
    match(parsed, body);
    if (label === "fish-free") eq(["reference_id" in parsed, "latency" in parsed], [false, false]);
  });

  it("validates inputs, size bounds, redaction, 402/403, timeout, and abort", async () => {
    const noop = vi.fn();
    await rej(synthesizeVoice({ ...TTS_CFG, provider: "https://other.test" as never }, KEY, "hi", { fetch: noop }), { status: 400 });
    await rejC(synthesizeVoice(TTS_CFG, `${KEY}\nX: 1`, "hi", { fetch: noop }), "voice_tts_missing_credential");
    await rejC(synthesizeVoice(TTS_CFG, KEY, "x".repeat(MAX_VOICE_TTS_TEXT + 1), { fetch: noop }), "invalid_voice_tts_text");
    expect(noop).not.toHaveBeenCalled();

    const run = (fn: typeof fetch, o = {}, cfg = TTS_CFG) => synthesizeVoice(cfg, KEY, "hi", { fetch: mkF(fn), ...o });
    await rejC(run(async () => new Response("x", { headers: { "content-length": String(100 * 1024 * 1024) } })), "voice_tts_response_too_large");
    noKey(String(await errOf(run(async () => Promise.reject(new Error(`failed ${KEY}`))))));
    await rejC(run(async () => new Response(KEY, { status: 403 })), "voice_tts_provider_error", { message: "语音合成认证失败，请检查 API Key。" });
    const qErr = await errOf(run(async () => new Response(KEY, { status: 402 }), {}, { provider: "fish-audio", modelId: "s3-pro", voice: "default", speed: "normal" }));
    match(qErr, { code: "voice_tts_provider_error", message: "语音合成额度不足，请检查账户余额或切换至免费模型。" });
    noKey(String(qErr));

    const stall = async () => new Response(new ReadableStream({ start() {} }));
    await rejC(run(stall, { timeoutMs: 10 }), "voice_tts_timeout");
    const ctl = new AbortController();
    const pend = run(stall, { signal: ctl.signal });
    ctl.abort(new DOMException("Stopped", "AbortError"));
    await rej(pend, { name: "AbortError" });
  });

  it.each([
    [1008, MP3.toString("hex")], [0, "00f"], [0, "00gg"], [0, "00000000"], [0, "https://untrusted.test/audio"],
  ] as const)("refuses malformed MiniMax body %#", async (code, audio) => {
    const f = mkF(async () => jRes({ base_resp: { status_code: code, status_msg: KEY }, data: { audio } }));
    const err = await errOf(synthesizeVoice(TTS_CFG, KEY, "hi", { fetch: f }));
    expect(err).toBeInstanceOf(Error);
    noKey(String(err));
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("speech generation tool", () => {
  const idOf = (r: { details: unknown }) => (r.details as { assetId: string }).assetId;

  it("publishes managed audio, replays receipt, and deduplicates concurrent calls", async () => {
    const f = await mkTools();
    eq(f.init.tools?.map((t) => t.name), ["kulo_synthesize_speech"]);
    const api = { ...f.api, callId: "main-call" };
    const r1 = await f.run(undefined, f.init, api);
    const assetId = idOf(r1);
    match(r1.details, { status: "published", reused: false });
    expect(f.synth).toHaveBeenCalledWith("hi", undefined);
    match(f.pubs.get(assetId), { source: { conversationId: 1, topicId: "root" }, callId: api.callId });
    const st = f.up.getUpload(assetId)!;
    eq(f.up.readUploadBytes(st), WAV);
    match(st.record, { ownerId: "agent:1", kind: "audio", mimeType: "audio/wav", presentation: "voice", referenceScopes: ["conversation:1"] });
    expect(JSON.stringify(r1)).not.toMatch(/apiKey|credential|Authorization/);
    expect(f.assertActive.mock.calls.length).toBeGreaterThanOrEqual(4);
    match((await f.replay(api)).details, { status: "published", assetId, reused: true });
    eq([...f.counts(), fs.readdirSync(f.up.dir).filter((n) => n.endsWith(".meta.json")).length], [1, 1, 1]);

    const g = await mkTools();
    const gt = g.delay();
    const [a, b] = [g.run(), g.run()];
    await wf(() => expect(g.synth).toHaveBeenCalledTimes(1));
    gt.resolve();
    const [ra, rb] = await Promise.all([a, b]);
    eq([idOf(ra), rb.details, nC(g.pub)], [idOf(rb), oc({ reused: true }), 1]);
  });

  it("Worker pending_review, interrupted publish/commit retries, and unknown calls", async () => {
    const f = await mkTools();
    Object.assign(f.src, WORKER);
    const id = idOf(await f.run());
    match(f.pubs.get(id), { source: WORKER, callId: f.api.callId });
    match((await f.replay()).details, { status: "pending_review", assetId: id, reused: true });
    eq(f.counts(), [1, 1]);

    for (const worker of [false, true]) {
      const g = await mkTools();
      if (worker) Object.assign(g.src, WORKER);
      g.pub.mockRejectedValueOnce(new Error("interrupted"));
      await rejC(g.run(), "voice_speech_publication_failed");
      const before = await g.op();
      match(before, { status: "generated", asset: { kind: "audio" } });
      const want = worker ? "pending_review" : "published";
      match((await g.replay()).details, { status: want, assetId: before.asset!.id, reused: true });
      eq([(await g.op()).status, nC(g.synth), g.pubs.size], [want, 1, 1]);
      eq([g.up.readUploadBytes(g.up.getUpload(before.asset!.id)!), g.pub.mock.calls.map((c) => c[2])], [WAV, [g.api.callId, g.api.callId]]);
    }

    const c = await mkTools();
    let n = 0;
    const norm = c.api.commit.bind(c.api);
    c.api.commit = (async (...a: Parameters<ToolExecutionApi["commit"]>) => {
      if (++n === 3) throw new Error("commit fail");
      return norm(...a);
    }) as ToolExecutionApi["commit"];
    await rejC(c.run(), "voice_speech_publication_failed");
    match((await c.replay()).details, { status: "published", reused: true });
    eq([nC(c.synth), c.pubs.size, c.pub.mock.calls.map((x) => x[2])], [1, 1, [c.api.callId, c.api.callId]]);

    const u = await mkTools();
    const gt = u.delay();
    const pend = u.run();
    await wf(() => expect(u.synth).toHaveBeenCalledTimes(1));
    await rejC(u.replay(), "voice_speech_submission_unknown");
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
    await rejC(f.run(), code);
    eq([...f.counts(), await f.doc()], [0, 0, undefined]);
  });

  it("abort, mid-flight stop/disable, conflict, missing asset, and redaction", async () => {
    const ab = await mkTools();
    const ctl = new AbortController();
    ctl.abort();
    await expect(ab.run(undefined, ab.init, ab.api, withAbortSignal(ctl.signal, ctx))).rejects.toThrow();
    eq(ab.counts(), [0, 0]);

    const st = await mkTools();
    Object.assign(st.src, WORKER);
    st.onSynth(() => st.revoke());
    await rejC(st.run(), "voice_speech_scope_revoked");
    eq([nC(st.pub), fs.existsSync(st.up.dir), (await st.op()).status], [0, false, "failed"]);

    const dis = await mkTools();
    dis.onSynth(() => (dis.set.tts.enabled = false));
    await rejC(dis.run(), "voice_tts_disabled");
    expect(dis.pub).not.toHaveBeenCalled();

    const c = await mkTools();
    const r1 = await c.run();
    await rejC(c.run("other"), "voice_speech_call_conflict");
    fs.unlinkSync(c.up.getUpload(idOf(r1))!.filePath);
    await rejC(c.run(), "voice_speech_asset_missing");
    expect(c.synth).toHaveBeenCalledTimes(1);

    const lk = await mkTools();
    const sec = "syn-prov-k";
    lk.synth.mockRejectedValueOnce(new Error(`network ${sec}`));
    noKey(String(await errOf(lk.run())), sec);
    noKey(await lk.doc(), sec);
    await rejC(lk.run(), "voice_speech_generation_failed");
    expect(lk.synth).toHaveBeenCalledTimes(1);
  });
});
