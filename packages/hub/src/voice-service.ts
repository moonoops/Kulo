import { randomUUID } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import {
  adapterForLiveProvider, defaultProtocolAdapterForModel, defaultVoicesForAdapter,
  getLiveModelAdaptation, hasStaticLiveVoicePreview, inferModelPurpose, isAdaptedLiveModel, isOpenAiCustomVoiceId,
  isValidLiveVoiceToken, redactSecrets, redactSensitiveText,
  type ModelProtocolAdapter, type VoiceAsrSource, type VoiceAsrStatus, type VoiceIceServer, type VoiceLiveProvider,
  type VoiceSettingsInput, type VoiceSnapshot, type VoiceTtsProvider, type VoiceTurnAuthMode,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { transcribeCloudAudio } from "./voice-asr.js";
import {
  readStaticLiveVoicePreview, synthesizeOpenAiLiveCustomPreview,
  type LiveVoicePreviewLang, type LiveVoicePreviewOutput,
} from "./voice-call-preview.js";
import { mintVoiceTurnIceServers, validateVoiceTurnSettingsInput, type ParsedVoiceTurnInput } from "./voice-turn.js";
import { supportsLiveVideo, supportsWebRtcLiveVideo } from "./voice-webrtc.js";
import {
  MAX_VOICE_TTS_RAW_TEXT, MAX_VOICE_TTS_TEXT, VOICE_TTS_ORIGINS, cloneDoc, parseVoiceToken,
  prepareSpeechText, synthesizeVoice, type VoiceSynthesisOutput,
} from "./voice-tts.js";

const CALL_ORIGINS: Readonly<Record<VoiceLiveProvider, string>> = {
  openai: "https://api.openai.com", gemini: "https://generativelanguage.googleapis.com", vertex: "https://aiplatform.googleapis.com",
  minicpmo: "https://api.modelbest.cn",
};
const DEF_TTS = { enabled: false, modelId: "", voice: "", speed: "normal" as const };
const DEF_CALL = { enabled: false, modelId: "", voice: "", autoAttachFrame: true, status: "unverified" as const };
const TURN_SECRET_ORIGIN = "kulo:voice-turn-secret";
const TURN_CRED_ORIGIN = "kulo:voice-turn-cred";

interface StoredCred { credentialRef?: string; credentialOrigin?: string }
interface StoredTurn { urls: string[]; authMode: VoiceTurnAuthMode; username?: string; secretRef?: string; credentialRef?: string }
type StoredTts = Omit<VoiceSnapshot["tts"], "hasCredential"> & StoredCred;
type StoredCall = Omit<VoiceSnapshot["call"], "hasCredential" | "webrtc" | "video" | "turn"> & StoredCred & { turn?: StoredTurn };
export interface KuloVoiceState {
  revision: number; defaultsMigratedV2?: boolean; asrEnabled: boolean;
  asrSource?: VoiceAsrSource; asrProviderId?: string; asrModelId?: string;
  tts: StoredTts; call: StoredCall; cleanup: Record<string, boolean>;
}
const initState = (): KuloVoiceState & JsonObject => ({
  revision: 0, defaultsMigratedV2: true, asrEnabled: true, tts: { ...DEF_TTS }, call: { ...DEF_CALL }, cleanup: {},
}) as KuloVoiceState & JsonObject;

export const KuloVoiceDoc = defineDoc<KuloVoiceState & JsonObject>({
  kind: "kulo.voice", version: 1, scope: "session", initial: initState, checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
export class VoiceError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "VoiceError"; }
}
export interface VoiceAsrEngine {
  status(): { status: VoiceAsrStatus; progress?: number; error?: string };
  prepare(): Promise<void>; transcribe(filePath: string, signal?: AbortSignal): Promise<string>; close(): void;
}
export interface ResolvedVoiceModelConnection { baseUrl: string; apiKey?: string; protocolAdapter?: ModelProtocolAdapter; preset?: string; vertexProject?: string; vertexLocation?: string }
export interface SyncedVoiceModelCandidate {
  purpose: "asr" | "tts" | "live"; providerId: string; modelId: string;
  protocolAdapter?: ModelProtocolAdapter; preset?: string; voices?: string[]; authenticated?: boolean;
}
export interface VoiceLiveConfiguration { provider: VoiceLiveProvider; baseUrl?: string; modelId: string; voice: string; apiKey: string; autoAttachFrame?: boolean; vertexProject?: string; vertexLocation?: string }
export interface VoiceLivePreviewRequest {
  provider?: VoiceLiveProvider; providerId?: string; modelId: string; voice: string; lang: LiveVoicePreviewLang;
}
export interface KuloVoiceOptions {
  harness: Harness; credentials: CredentialStore; asr: VoiceAsrEngine; stateDir?: string;
  resolveModel?: (providerId: string, modelId: string) => Promise<ResolvedVoiceModelConnection | undefined>;
  cloudTranscribe?: typeof transcribeCloudAudio; onChanged?: () => void | Promise<void>;
  fetch?: typeof globalThis.fetch; now?: () => number;
  probe?: (config: VoiceLiveConfiguration, options?: { signal?: AbortSignal }) => Promise<void>;
  previewLiveVoice?: (input: {
    baseUrl?: string; apiKey: string; modelId: string; voice: string; lang: LiveVoicePreviewLang;
    cacheDir?: string; signal?: AbortSignal;
  }) => Promise<LiveVoicePreviewOutput>;
}

function fail(s: number, c: string, m: string): never { throw new VoiceError(s, c, m); }
function assertFields(v: unknown, allowed: readonly string[]): asserts v is Record<string, unknown> {
  if (!isRecord(v) || Object.keys(v).some((k) => !allowed.includes(k))) fail(400, "invalid_voice_settings", "语音设置包含不支持的字段。");
}
const tok = (v: unknown, label: string) => parseVoiceToken(v, () => fail(400, "invalid_voice_settings", `${label}无效。`));
const chkKey = (v: unknown) => v === undefined ? undefined : (typeof v !== "string" || v.length > 16_384 || /[\x00-\x1f\x7f]/.test(v) ? fail(400, "invalid_voice_credential", "API Key 无效。") : v.trim() || undefined);
const chkBool = (v: unknown) => (typeof v === "boolean" ? v : fail(400, "invalid_voice_settings", "语音开关必须是布尔值。"));
const safeErr = (e: unknown, secrets: readonly string[] = []) => redactSecrets(redactSensitiveText(e instanceof Error ? e.message : String(e), secrets)).slice(0, 350) || "语音服务暂不可用。";
const callIdOf = (c: StoredCall) => JSON.stringify([c.providerId ?? "", c.provider ?? "", c.modelId, c.voice, c.credentialRef, c.credentialOrigin]);
const ttsProv = (a?: ModelProtocolAdapter, p?: string): VoiceTtsProvider => a === "gemini-tts" ? "gemini" : a === "fish-tts" ? "fish-audio" : a === "minimax-t2a" ? (p === "minimax" ? "minimax-global" : "minimax-cn") : "openai";
const liveProv = (a?: ModelProtocolAdapter): VoiceLiveProvider =>
  (a === "minicpmo-realtime" ? "minicpmo" : a === "vertex-live" ? "vertex" : a === "gemini-live" ? "gemini" : "openai");

function syncSection<P extends string, T extends { provider?: P; providerId?: string; modelId: string; voice: string } & StoredCred>(
  cur: T, list: readonly SyncedVoiceModelCandidate[], kind: "tts" | "live",
  reset: () => T, picked: (c: SyncedVoiceModelCandidate, prov: P, voice: string) => T, derive: (a?: ModelProtocolAdapter, p?: string) => P,
): T | undefined {
  let next = cur, dirty = false;
  if (next.providerId && !(next.modelId && list.some((c) => c.providerId === next.providerId && c.modelId === next.modelId))) { next = reset(); dirty = true; }
  if (!next.providerId && !next.credentialRef && !next.modelId) {
    const eligible = kind === "live"
      ? list.filter((c) => isAdaptedLiveModel(c.protocolAdapter ?? defaultProtocolAdapterForModel("live", c.modelId, undefined, c.preset), c.modelId))
      : list;
    const pick = eligible.find((c) => c.authenticated) ?? eligible[0];
    if (pick) {
      const a = pick.protocolAdapter ?? defaultProtocolAdapterForModel(kind, pick.modelId, undefined, pick.preset);
      next = picked(pick, derive(a, pick.preset), pick.voices?.find((v) => v.trim()) ?? defaultVoicesForAdapter(a, pick.modelId)[0] ?? "");
      dirty = true;
    }
  }
  return dirty ? next : undefined;
}

export class KuloVoiceService {
  readonly #opts: KuloVoiceOptions;
  readonly #q = new SerialQueue();
  #prep?: Promise<void>; #asrErr?: string; #probeId = 0; #closed = false;

  constructor(options: KuloVoiceOptions) { this.#opts = options; }
  #now = () => this.#opts.now?.() ?? Date.now();
  async #state(): Promise<Readonly<KuloVoiceState>> { return (await this.#opts.harness.snapshot(KuloVoiceDoc, BACKGROUND_CONTEXT)) ?? initState(); }
  #commit<T>(fn: (d: KuloVoiceState & JsonObject) => T | Promise<T>) {
    return this.#opts.harness.commit(async (tx) => fn(await tx.doc(KuloVoiceDoc)), BACKGROUND_CONTEXT);
  }
  async #changed() { if (!this.#closed) await this.#opts.onChanged?.(); }
  #bgPrep() { void this.prepareAsr().catch(() => undefined); }
  #resolve = (pid?: string, mid = "") => (pid ? this.#opts.resolveModel?.(pid, mid) : Promise.resolve(undefined));

  async #cleanup() {
    for (const ref of Object.keys((await this.#state()).cleanup)) {
      await this.#opts.credentials.delete(ref);
      await this.#commit((d) => { delete d.cleanup[ref]; });
    }
  }

  async #key(st: StoredCred, origin: string) {
    if (!st.credentialRef || st.credentialOrigin !== origin) return undefined;
    const cred = await this.#opts.credentials.read(st.credentialRef);
    return cred?.type === "api_key" && cred.env?.KULO_API_KEY_ORIGIN === origin && cred.key?.trim() ? cred.key : undefined;
  }

  async #turnSecret(ref: string | undefined, origin: string) {
    if (!ref) return undefined;
    const cred = await this.#opts.credentials.read(ref);
    return cred?.type === "api_key" && cred.env?.KULO_API_KEY_ORIGIN === origin && cred.key?.trim() ? cred.key : undefined;
  }

  async #resolveActive<P extends string>(label: string, cfg: { provider?: P; providerId?: string; modelId: string } & StoredCred, origins: Readonly<Record<P, string>>) {
    if (!cfg.modelId) fail(409, "voice_model_required", `请先在模型设置中添加并选择${label}模型。`);
    if (cfg.providerId) {
      const resolved = await this.#resolve(cfg.providerId, cfg.modelId);
      if (!resolved) fail(409, "voice_model_required", `所选${label}模型已不可用，请重新选择。`);
      if (!resolved.apiKey) fail(409, "voice_credential_required", `请先在模型设置中配置${label}模型的 API Key。`);
      return { resolved, apiKey: resolved.apiKey };
    }
    if (!cfg.provider) fail(409, "voice_model_required", `请先在模型设置中添加并选择${label}模型。`);
    const apiKey = await this.#key(cfg, origins[cfg.provider]);
    if (!apiKey) fail(409, "voice_credential_required", `请先配置${label} API Key。`);
    return { apiKey };
  }

  async initialize(opts: { prepareAsr?: boolean } = {}): Promise<void> {
    await this.#q.run(async () => {
      await this.#cleanup();
      const p = await this.#opts.harness.snapshot(KuloVoiceDoc, BACKGROUND_CONTEXT);
      if (p && !p.defaultsMigratedV2) {
        await this.#commit((d) => {
          if (d.defaultsMigratedV2) return;
          if (!d.tts.providerId && !d.tts.credentialRef && !d.tts.enabled) d.tts = { ...DEF_TTS, speed: d.tts.speed ?? "normal" };
          if (!d.call.providerId && !d.call.credentialRef && !d.call.enabled) d.call = { ...DEF_CALL };
          d.defaultsMigratedV2 = true;
        });
      }
    });
    const st = await this.#state();
    if (opts.prepareAsr !== false && st.asrEnabled && st.asrSource !== "provider" && this.#opts.asr.status().status === "unprepared") this.#bgPrep();
  }

  async syncProviderModels(cands: readonly SyncedVoiceModelCandidate[]): Promise<boolean> {
    if (this.#closed) return false;
    const by = { asr: cands.filter((c) => c.purpose === "asr"), tts: cands.filter((c) => c.purpose === "tts"), live: cands.filter((c) => c.purpose === "live") };
    const nextFor = (st: KuloVoiceState) => ({
      resetAsr: st.asrSource === "provider" && !by.asr.some((c) => c.providerId === st.asrProviderId && c.modelId === st.asrModelId),
      tts: syncSection(st.tts, by.tts, "tts", () => ({ ...DEF_TTS, speed: st.tts.speed ?? "normal" }),
        (c, provider, voice) => ({ enabled: false, provider, providerId: c.providerId, modelId: c.modelId, voice, speed: st.tts.speed ?? "normal" }), ttsProv),
      call: syncSection<VoiceLiveProvider, StoredCall>(st.call, by.live, "live", () => compact({ ...DEF_CALL, autoAttachFrame: st.call.autoAttachFrame !== false, turn: st.call.turn }),
        (c, provider, voice) => compact({ enabled: false, provider, providerId: c.providerId, modelId: c.modelId, voice, autoAttachFrame: st.call.autoAttachFrame !== false, status: "unverified" as const, turn: st.call.turn }), (a) => liveProv(a)),
    });
    let changed = false;
    await this.#q.run(async () => {
      const pre = nextFor(await this.#state());
      if (!pre.resetAsr && !pre.tts && !pre.call) return;
      await this.#commit((d) => {
        const u = nextFor(d);
        if (u.resetAsr) { delete d.asrSource; delete d.asrProviderId; delete d.asrModelId; }
        if (u.tts) d.tts = u.tts;
        if (u.call) d.call = u.call;
        if (u.resetAsr || u.tts || u.call) { d.revision++; changed = true; }
      });
    });
    if (changed) await this.#changed();
    return changed;
  }

  async snapshot(): Promise<VoiceSnapshot> {
    const st = await this.#state();
    const { credentialRef: _tr, credentialOrigin: _to, ...tts } = cloneDoc(st.tts);
    const { credentialRef: _cr, credentialOrigin: _co, turn: storedTurn, ...call } = cloneDoc(st.call);
    const [tr, cr, turnHasSecret, turnHasCred] = await Promise.all([
      this.#resolve(st.tts.providerId, st.tts.modelId),
      this.#resolve(st.call.providerId, st.call.modelId),
      storedTurn?.secretRef ? this.#turnSecret(storedTurn.secretRef, TURN_SECRET_ORIGIN).then(Boolean) : Promise.resolve(false),
      storedTurn?.credentialRef ? this.#turnSecret(storedTurn.credentialRef, TURN_CRED_ORIGIN).then(Boolean) : Promise.resolve(false),
    ]);
    const ttsKey = st.tts.providerId ? Boolean(tr?.apiKey) : Boolean(st.tts.provider && await this.#key(st.tts, VOICE_TTS_ORIGINS[st.tts.provider]));
    const callKey = st.call.providerId ? Boolean(cr?.apiKey) : Boolean(st.call.provider && await this.#key(st.call, CALL_ORIGINS[st.call.provider]));
    const turnView = storedTurn?.urls.length
      ? compact({
          urls: [...storedTurn.urls],
          authMode: storedTurn.authMode,
          username: storedTurn.username,
          hasSecret: turnHasSecret,
          hasCredential: turnHasCred,
        })
      : undefined;
    let asr: VoiceSnapshot["asr"];
    if (st.asrSource === "provider" && st.asrProviderId && st.asrModelId) {
      const ar = await this.#resolve(st.asrProviderId, st.asrModelId), has = Boolean(ar?.apiKey);
      asr = compact({
        enabled: st.asrEnabled, source: "provider" as const, providerId: st.asrProviderId, modelId: st.asrModelId, hasCredential: has,
        status: has ? ("ready" as const) : ("unprepared" as const),
        error: !has && st.asrEnabled ? (ar ? "请先在模型设置中为此连接配置 API Key。" : "所选识别模型已移除，请重新选择或切换回本地模型。") : undefined,
      });
    } else {
      const cur = this.#opts.asr.status();
      if (cur.error) cur.error = safeErr(cur.error);
      asr = {
        enabled: st.asrEnabled, ...(st.asrSource ? { source: st.asrSource } : {}), ...cur,
        ...(this.#asrErr && cur.status !== "preparing" && cur.status !== "ready" ? { status: "error" as const, error: this.#asrErr } : {}),
      };
    }
    return {
      revision: st.revision, asr, tts: { ...tts, hasCredential: ttsKey },
      call: {
        ...call,
        autoAttachFrame: call.autoAttachFrame !== false,
        hasCredential: callKey,
        ...(supportsWebRtcLiveVideo(call) ? { webrtc: true as const } : {}),
        ...(supportsLiveVideo(call) ? { video: true as const } : {}),
        ...(turnView ? { turn: turnView } : {}),
      },
    };
  }

  async #parseEp<P extends string>(
    kind: "tts" | "live", raw: { enabled: boolean; provider?: P; providerId?: string; modelId: string; voice: string; apiKey?: string },
    origins: Readonly<Record<P, string>>, derive: (a?: ModelProtocolAdapter, p?: string) => P,
  ) {
    const lbl = kind === "tts" ? "合成" : "通话", full = kind === "tts" ? "语音合成" : "通话";
    const enabled = chkBool(raw.enabled), pid = raw.providerId !== undefined && raw.providerId !== "" ? tok(raw.providerId, `${lbl}模型连接`) : undefined, key = chkKey(raw.apiKey);
    if (!pid && !(typeof raw.modelId === "string" && raw.modelId.trim()) && !key) {
      if (enabled) fail(409, "voice_model_required", `请先在模型设置中添加并选择可用的${full}模型。`);
      return { cfg: undefined, key: undefined };
    }
    const modelId = tok(raw.modelId, `${lbl}模型`), voice = tok(raw.voice, `${lbl}音色`);
    if (pid) {
      const r = await this.#resolve(pid, modelId);
      if (enabled && !r) fail(409, "voice_model_required", `所选${full}模型不可用，请在模型设置中添加或重新选择。`);
      const a = r?.protocolAdapter ?? defaultProtocolAdapterForModel(kind, modelId, undefined, r?.preset);
      const provider = raw.provider && Object.hasOwn(origins, raw.provider) ? raw.provider : derive(a, r?.preset);
      return { cfg: { enabled, provider, providerId: pid, modelId, voice }, key: undefined };
    }
    if (typeof raw.provider !== "string" || !Object.hasOwn(origins, raw.provider)) fail(400, "invalid_voice_settings", `请选择支持的${full}服务。`);
    return { cfg: { enabled, provider: raw.provider, modelId, voice }, key };
  }

  async configure(raw: VoiceSettingsInput): Promise<VoiceSnapshot> {
    assertFields(raw, ["expectedRevision", "asr", "tts", "call"]);
    if (!Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0) fail(400, "voice_revision_required", "请先读取当前语音设置版本。");
    if (raw.asr === undefined && raw.tts === undefined && raw.call === undefined) fail(400, "invalid_voice_settings", "没有需要保存的语音设置。");
    let nextAsr: { enabled: boolean; source?: VoiceAsrSource; providerId?: string; modelId?: string } | undefined;
    if (raw.asr !== undefined) {
      assertFields(raw.asr, ["enabled", "source", "providerId", "modelId"]);
      const enabled = chkBool(raw.asr.enabled), src = raw.asr.source;
      if (src !== undefined && src !== "local" && src !== "provider") fail(400, "invalid_voice_settings", "请选择支持的语音识别来源。");
      nextAsr = src === "provider" ? { enabled, source: src, providerId: tok(raw.asr.providerId, "识别模型连接"), modelId: tok(raw.asr.modelId, "识别模型") }
        : src === "local" ? { enabled, source: src } : { enabled };
    }
    let nextTts: Omit<StoredTts, keyof StoredCred> | undefined, ttsKey: string | undefined;
    if (raw.tts !== undefined) {
      assertFields(raw.tts, ["enabled", "provider", "providerId", "modelId", "voice", "speed", "apiKey"]);
      if (!["slow", "normal", "fast"].includes(raw.tts.speed)) fail(400, "invalid_voice_settings", "请选择有效语速。");
      const p = await this.#parseEp("tts", raw.tts, VOICE_TTS_ORIGINS, ttsProv);
      ttsKey = p.key; nextTts = p.cfg ? { ...p.cfg, speed: raw.tts.speed } : { ...DEF_TTS, speed: raw.tts.speed };
    }
    let nextCall: Omit<StoredCall, keyof StoredCred> | undefined, callKey: string | undefined, nextCallAutoAttachFrame: boolean | undefined;
    let parsedTurn: ParsedVoiceTurnInput | undefined;
    if (raw.call !== undefined) {
      assertFields(raw.call, ["enabled", "provider", "providerId", "modelId", "voice", "autoAttachFrame", "apiKey", "turn"]);
      if (raw.call.autoAttachFrame !== undefined) nextCallAutoAttachFrame = chkBool(raw.call.autoAttachFrame);
      if (raw.call.turn !== undefined) {
        const res = validateVoiceTurnSettingsInput(raw.call.turn);
        if (!res.ok) fail(400, "invalid_voice_turn", res.error);
        parsedTurn = res.value;
      }
      const p = await this.#parseEp("live", raw.call, CALL_ORIGINS, (a) => liveProv(a));
      callKey = p.key; nextCall = p.cfg ? { ...p.cfg, status: "unverified" } : { ...DEF_CALL };
    }
    let prepare = false;
    await this.#q.run(async () => {
      const before = await this.#state();
      if (before.revision !== raw.expectedRevision) fail(409, "voice_revision_conflict", "语音设置已更新，请刷新后重试。");
      if (nextAsr?.enabled && (nextAsr.source ?? before.asrSource) === "provider") {
        const r = await this.#resolve(nextAsr.providerId ?? before.asrProviderId, nextAsr.modelId ?? before.asrModelId);
        if (!r) fail(409, "voice_model_required", "所选语音识别模型不可用，请在模型设置中添加或重新选择。");
        if (!r.apiKey) fail(409, "voice_credential_required", "请先在模型设置中为此识别模型配置 API Key。");
      }
      const writes: Array<{ ref: string; key: string; origin: string }> = [];
      const replace = async <T extends { enabled: boolean; provider?: string; providerId?: string; modelId: string } & StoredCred>(old: T, next: T, key?: string, origin?: string): Promise<T> => {
        if (next.providerId) {
          const r = await this.#resolve(next.providerId, next.modelId);
          if (next.enabled && !r) fail(409, "voice_model_required", "所选语音模型不可用，请在模型设置中添加或重新选择。");
          if (next.enabled && !r?.apiKey) fail(409, "voice_credential_required", "请先在模型设置中为此模型连接配置有效的 API Key。");
          return { ...next };
        }
        if (!next.modelId || !origin) { if (next.enabled) fail(409, "voice_model_required", "请先在模型设置中添加并选择可用的语音模型。"); return { ...next }; }
        const ref = key ? `voice:${randomUUID()}` : (!old.providerId && old.provider === next.provider && old.credentialOrigin === origin ? old.credentialRef : undefined);
        if (next.enabled && !key && (!ref || !(await this.#key(old, origin)))) fail(409, "voice_credential_required", "请先填写此语音服务的 API Key。");
        if (key && ref) writes.push({ ref, key, origin });
        return { ...next, ...(ref ? { credentialRef: ref, credentialOrigin: origin } : {}) };
      };
      const tts = nextTts
        ? await replace<StoredTts>(before.tts, nextTts, ttsKey, nextTts.provider ? VOICE_TTS_ORIGINS[nextTts.provider] : undefined)
        : cloneDoc(before.tts);
      const resolveTurn = async (): Promise<StoredTurn | undefined> => {
        if (!parsedTurn) return before.call.turn ? cloneDoc(before.call.turn) : undefined;
        if (parsedTurn.clear) return undefined;
        const prev = before.call.turn;
        let secretRef: string | undefined;
        if (parsedTurn.clearSecret) secretRef = undefined;
        else if (parsedTurn.sharedSecret) {
          secretRef = `voice-turn-secret:${randomUUID()}`;
          writes.push({ ref: secretRef, key: parsedTurn.sharedSecret, origin: TURN_SECRET_ORIGIN });
        } else secretRef = prev?.secretRef;

        let credentialRef: string | undefined;
        if (parsedTurn.clearCredential) credentialRef = undefined;
        else if (parsedTurn.credential) {
          credentialRef = `voice-turn-cred:${randomUUID()}`;
          writes.push({ ref: credentialRef, key: parsedTurn.credential, origin: TURN_CRED_ORIGIN });
        } else credentialRef = prev?.credentialRef;

        if (parsedTurn.authMode === "hmac") {
          const hasSecret = Boolean(parsedTurn.sharedSecret) || Boolean(secretRef && await this.#turnSecret(secretRef, TURN_SECRET_ORIGIN));
          if (!hasSecret) fail(400, "voice_turn_secret_required", "HMAC 模式需要配置 TURN 共享密钥。");
        } else {
          const username = parsedTurn.username ?? prev?.username;
          const hasCred = Boolean(parsedTurn.credential) || Boolean(credentialRef && await this.#turnSecret(credentialRef, TURN_CRED_ORIGIN));
          if (!username || !hasCred) fail(400, "voice_turn_credential_required", "静态凭据模式需要填写 TURN 用户名和密码。");
          parsedTurn.username = username;
        }
        return compact({
          urls: parsedTurn.urls,
          authMode: parsedTurn.authMode,
          username: parsedTurn.authMode === "static" ? parsedTurn.username : undefined,
          secretRef,
          credentialRef,
        });
      };
      const call = nextCall
        ? compact({
            ...await replace<StoredCall>(before.call, nextCall, callKey, nextCall.provider ? CALL_ORIGINS[nextCall.provider] : undefined),
            autoAttachFrame: nextCallAutoAttachFrame ?? (before.call.autoAttachFrame !== false),
            turn: await resolveTurn(),
          })
        : cloneDoc(before.call);
      if (nextCall && call.modelId) {
        const resolvedCall = call.providerId ? await this.#resolve(call.providerId, call.modelId) : undefined;
        const callAdapter = resolvedCall?.protocolAdapter
          ?? (call.provider ? adapterForLiveProvider(call.provider) : defaultProtocolAdapterForModel("live", call.modelId, undefined, resolvedCall?.preset));
        const adaptation = getLiveModelAdaptation(callAdapter, call.modelId);
        const sameLegacyDisabled = !call.enabled && call.modelId === before.call.modelId && (call.providerId ?? "") === (before.call.providerId ?? "") && call.provider === before.call.provider;
        if (!adaptation.adapted && !sameLegacyDisabled) {
          fail(400, "voice_live_unsupported_model", "当前通话模型暂未适配，请选择已适配的 Live 模型。");
        }
        if (adaptation.adapted && !adaptation.supportsCustomVoice && isOpenAiCustomVoiceId(call.voice)) {
          fail(400, "voice_live_custom_voice_unsupported", "当前通话模型不支持自定义音色 ID。");
        }
      }
      if (nextCall && !callKey && callIdOf(call) === callIdOf(before.call)) {
        call.status = before.call.status;
        if (before.call.lastCheckedAt !== undefined) call.lastCheckedAt = before.call.lastCheckedAt;
        if (before.call.error !== undefined) call.error = before.call.error;
      }
      if (writes.length) {
        await this.#commit((d) => { for (const w of writes) d.cleanup[w.ref] = true; });
      }
      try {
        for (const w of writes) {
          try { await this.#opts.credentials.modify(w.ref, async () => ({ type: "api_key", key: w.key, env: { KULO_API_KEY_ORIGIN: w.origin } })); }
          catch { fail(500, "voice_credential_write_failed", "未能保存语音 API Key，请重试。"); }
        }
        await this.#commit((d) => {
          if (d.revision !== raw.expectedRevision) fail(409, "voice_revision_conflict", "语音设置已更新，请刷新后重试。");
          for (const [old, n] of [[d.tts, tts], [d.call, call]] as const) {
            if (old.credentialRef && old.credentialRef !== n.credentialRef) d.cleanup[old.credentialRef] = true;
            if (n.credentialRef) delete d.cleanup[n.credentialRef];
          }
          for (const [oldRef, newRef] of [
            [d.call.turn?.secretRef, call.turn?.secretRef],
            [d.call.turn?.credentialRef, call.turn?.credentialRef],
          ] as const) {
            if (oldRef && oldRef !== newRef) d.cleanup[oldRef] = true;
            if (newRef) delete d.cleanup[newRef];
          }
          if (nextAsr) {
            d.asrEnabled = nextAsr.enabled;
            if (nextAsr.source === "local") { delete d.asrSource; delete d.asrProviderId; delete d.asrModelId; }
            else if (nextAsr.source === "provider") { d.asrSource = "provider"; d.asrProviderId = nextAsr.providerId; d.asrModelId = nextAsr.modelId; }
          }
          d.tts = cloneDoc(tts); d.call = cloneDoc(call); d.revision++;
          prepare = d.asrEnabled && d.asrSource !== "provider" && (!before.asrEnabled || before.asrSource === "provider");
        });
      } finally { await this.#cleanup(); }
    });
    await this.#changed();
    if (prepare) this.#bgPrep();
    return this.snapshot();
  }

  async prepareAsr(): Promise<void> {
    if (this.#closed) fail(409, "voice_service_closed", "语音服务已关闭。");
    const st = await this.#state();
    if (!st.asrEnabled) fail(409, "voice_asr_disabled", "语音转文本已关闭。");
    if (st.asrSource === "provider") return;
    if (this.#prep) return this.#prep;
    this.#asrErr = undefined;
    return (this.#prep = (async () => {
      try { await this.#opts.asr.prepare(); }
      catch (e) { this.#asrErr = safeErr(e); throw new VoiceError(503, "voice_asr_prepare_failed", this.#asrErr); }
      finally { await this.#changed(); }
    })().finally(() => { this.#prep = undefined; }));
  }

  async transcribe(filePath: string, sig?: AbortSignal): Promise<string> {
    const st = await this.#state();
    if (!st.asrEnabled) fail(409, "voice_asr_disabled", "语音转文本已关闭。");
    sig?.throwIfAborted();
    const run = async (work: () => Promise<string>, secrets: readonly string[] = []) => {
      try { return await work(); }
      catch (e) {
        if (sig?.aborted) throw sig.reason ?? new DOMException("Aborted", "AbortError");
        throw new VoiceError(502, "voice_asr_failed", safeErr(e, secrets));
      }
    };
    if (st.asrSource === "provider" && st.asrProviderId && st.asrModelId) {
      const r = await this.#resolve(st.asrProviderId, st.asrModelId);
      if (!r?.apiKey) fail(409, "voice_credential_required", "请先在模型设置中配置语音识别模型的 API Key。");
      return run(
        () => (this.#opts.cloudTranscribe ?? transcribeCloudAudio)(
          filePath, { baseUrl: r.baseUrl, apiKey: r.apiKey!, modelId: st.asrModelId! }, { fetch: this.#opts.fetch, signal: sig },
        ),
        [r.apiKey],
      );
    }
    await this.prepareAsr(); sig?.throwIfAborted();
    return run(() => this.#opts.asr.transcribe(filePath, sig));
  }

  async synthesize(text: string, sig?: AbortSignal, opts: { preview?: boolean; cleanMarkdown?: boolean } = {}): Promise<VoiceSynthesisOutput> {
    let target = text;
    if (opts.cleanMarkdown) {
      if (typeof text !== "string" || !text.trim() || text.length > MAX_VOICE_TTS_RAW_TEXT || /\x00/.test(text)) fail(400, "invalid_voice_tts_text", `朗读文本应为 1 至 ${MAX_VOICE_TTS_RAW_TEXT} 个字符。`);
      target = prepareSpeechText(text, MAX_VOICE_TTS_TEXT);
      if (!target) fail(400, "voice_tts_nothing_to_speak", "这条内容没有适合朗读的文字。");
    }
    const { tts } = await this.#state();
    if (!tts.enabled && !opts.preview) fail(409, "voice_tts_disabled", "语音合成已关闭。");
    const { resolved: r, apiKey } = await this.#resolveActive("语音合成", tts, VOICE_TTS_ORIGINS);
    if (r) {
      const a = r.protocolAdapter ?? defaultProtocolAdapterForModel("tts", tts.modelId, undefined, r.preset);
      const protocolAdapter = a === "gemini-tts" || a === "minimax-t2a" || a === "openai-speech" || a === "fish-tts" ? a : "openai-speech";
      return synthesizeVoice({ ...tts, provider: tts.provider ?? ttsProv(protocolAdapter, r.preset), protocolAdapter, baseUrl: r.baseUrl }, apiKey, target, { fetch: this.#opts.fetch, signal: sig });
    }
    return synthesizeVoice({ ...tts, provider: tts.provider! }, apiKey, target, { fetch: this.#opts.fetch, signal: sig });
  }

  async liveConfig(opts: { allowDisabled?: boolean } = {}): Promise<VoiceLiveConfiguration> {
    const { call } = await this.#state();
    if (!opts.allowDisabled && !call.enabled) fail(409, "voice_call_disabled", "通话已关闭。");
    const { resolved: r, apiKey } = await this.#resolveActive("通话", call, CALL_ORIGINS);
    const autoAttachFrame = call.autoAttachFrame !== false;
    const adapter = r
      ? (r.protocolAdapter ?? defaultProtocolAdapterForModel("live", call.modelId, undefined, r.preset))
      : adapterForLiveProvider(call.provider);
    if (!isAdaptedLiveModel(adapter, call.modelId)) {
      fail(409, "voice_live_unsupported_model", "当前通话模型暂未适配，请选择已适配的 Live 模型。");
    }
    if (r) {
      const provider = liveProv(adapter);
      return compact({
        provider,
        baseUrl: new URL(r.baseUrl).origin !== CALL_ORIGINS[provider] ? r.baseUrl : undefined,
        ...(provider === "vertex" && r.vertexProject && r.vertexLocation ? { vertexProject: r.vertexProject, vertexLocation: r.vertexLocation } : {}),
        modelId: call.modelId, voice: call.voice, apiKey, autoAttachFrame,
      });
    }
    return { provider: call.provider!, modelId: call.modelId, voice: call.voice, apiKey, autoAttachFrame };
  }

  async previewCallVoice(raw: VoiceLivePreviewRequest, sig?: AbortSignal): Promise<LiveVoicePreviewOutput> {
    const modelId = tok(raw.modelId, "通话模型");
    const voice = typeof raw.voice === "string" ? raw.voice.trim() : "";
    if (!isValidLiveVoiceToken(voice)) fail(400, "voice_live_invalid_voice", "请输入有效的音色 ID。");
    const lang: LiveVoicePreviewLang = raw.lang === "en" ? "en" : "zh";
    const pid = raw.providerId !== undefined && raw.providerId !== "" ? tok(raw.providerId, "通话模型连接") : undefined;
    const resolved = pid ? await this.#resolve(pid, modelId) : undefined;
    const isGeminiTts = resolved?.protocolAdapter === "gemini-tts"
      || (!resolved?.protocolAdapter && inferModelPurpose({ id: modelId }) === "tts"
        && defaultProtocolAdapterForModel("tts", modelId, undefined, resolved?.preset) === "gemini-tts");
    if (isGeminiTts) {
      if (hasStaticLiveVoicePreview("gemini-tts", modelId, voice)) {
        const clip = readStaticLiveVoicePreview("gemini-live", lang, voice);
        if (clip) return clip;
      }
      fail(400, "voice_live_preview_unsupported", "当前模型暂不支持该音色试听。");
    }
    const provider = raw.provider && Object.hasOwn(CALL_ORIGINS, raw.provider)
      ? raw.provider
      : resolved ? liveProv(resolved.protocolAdapter ?? defaultProtocolAdapterForModel("live", modelId, undefined, resolved.preset)) : undefined;
    const adapter = resolved?.protocolAdapter
      ?? (provider ? adapterForLiveProvider(provider) : defaultProtocolAdapterForModel("live", modelId));
    const adaptation = getLiveModelAdaptation(adapter, modelId);
    if (!adaptation.adapted) fail(400, "voice_live_unsupported_model", "当前通话模型暂未适配，暂无法试听。");

    if (hasStaticLiveVoicePreview(adapter, modelId, voice)) {
      const clip = readStaticLiveVoicePreview(adaptation.previewPack ?? "gpt-live", lang, voice);
      if (clip) return clip;
    }

    if (!adaptation.supportsCustomVoice || adaptation.provider !== "openai") {
      fail(400, "voice_live_preview_unsupported", "当前模型暂不支持该音色试听。");
    }

    let apiKey: string | undefined;
    let baseUrl: string | undefined;
    if (pid) {
      if (!resolved) fail(409, "voice_model_required", "所选通话模型不可用，请在模型设置中添加或重新选择。");
      apiKey = resolved.apiKey;
      baseUrl = new URL(resolved.baseUrl).origin !== CALL_ORIGINS.openai ? resolved.baseUrl : undefined;
    } else {
      const { call } = await this.#state();
      if (call.providerId) {
        const saved = await this.#resolve(call.providerId, call.modelId);
        apiKey = saved?.apiKey;
        if (saved?.baseUrl && new URL(saved.baseUrl).origin !== CALL_ORIGINS.openai) baseUrl = saved.baseUrl;
      } else if (call.provider === "openai") {
        apiKey = await this.#key(call, CALL_ORIGINS.openai);
      }
    }
    if (!apiKey) fail(409, "voice_credential_required", "试听自定义音色需要先配置对应模型的 OpenAI API Key。");

    const cacheDir = this.#opts.stateDir ? path.join(this.#opts.stateDir, "cache") : undefined;
    try {
      return await (this.#opts.previewLiveVoice ?? synthesizeOpenAiLiveCustomPreview)({
        baseUrl, apiKey, modelId, voice, lang, cacheDir, signal: sig,
      });
    } catch (e) {
      if (sig?.aborted) throw sig.reason ?? new DOMException("Aborted", "AbortError");
      if (e instanceof VoiceError) throw e;
      throw new VoiceError(502, "voice_live_preview_failed", safeErr(e, [apiKey]));
    }
  }

  async probeCall(sig?: AbortSignal): Promise<VoiceSnapshot> {
    const before = (await this.#state()).call, cfg = await this.liveConfig({ allowDisabled: true }), id = ++this.#probeId;
    let error: string | undefined;
    try { await (this.#opts.probe ?? (await import("./voice-live-adapters.js")).probeVoiceLive)(cfg, { signal: sig }); }
    catch (e) { if (sig?.aborted) throw sig.reason ?? new DOMException("Aborted", "AbortError"); error = safeErr(e, [cfg.apiKey]); }
    let changed = false;
    await this.#q.run(async () => {
      await this.#commit((d) => {
        if (id !== this.#probeId || callIdOf(d.call) !== callIdOf(before)) return;
        d.call.status = error ? "error" : "ready"; d.call.lastCheckedAt = this.#now();
        if (error) d.call.error = error; else delete d.call.error;
        changed = true;
      });
    });
    if (changed) await this.#changed();
    return this.snapshot();
  }

  async resolveTurnIceServers(): Promise<VoiceIceServer[] | undefined> {
    const { call } = await this.#state();
    const turn = call.turn;
    if (!turn?.urls.length) return undefined;
    const sharedSecret = turn.authMode === "hmac" ? await this.#turnSecret(turn.secretRef, TURN_SECRET_ORIGIN) : undefined;
    const credential = turn.authMode === "static" ? await this.#turnSecret(turn.credentialRef, TURN_CRED_ORIGIN) : undefined;
    return mintVoiceTurnIceServers(
      { urls: turn.urls, authMode: turn.authMode, sharedSecret, username: turn.username, credential },
      { nowMs: this.#now() },
    );
  }

  close() { this.#closed = true; this.#opts.asr.close(); }
}
