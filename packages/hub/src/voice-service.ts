import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import {
  defaultProtocolAdapterForModel, defaultVoicesForAdapter, redactSecrets, redactSensitiveText,
  type ModelProtocolAdapter, type VoiceAsrSource, type VoiceAsrStatus, type VoiceLiveProvider,
  type VoiceSettingsInput, type VoiceSnapshot, type VoiceTtsProvider,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { transcribeCloudAudio } from "./voice-asr.js";
import {
  MAX_VOICE_TTS_RAW_TEXT, MAX_VOICE_TTS_TEXT, VOICE_TTS_ORIGINS, cloneDoc, parseVoiceToken,
  prepareSpeechText, synthesizeVoice, type VoiceSynthesisOutput,
} from "./voice-tts.js";

const ORIGIN_ENV = "KULO_API_KEY_ORIGIN";
const CALL_ORIGINS: Readonly<Record<VoiceLiveProvider, string>> = {
  openai: "https://api.openai.com",
  gemini: "https://generativelanguage.googleapis.com",
  vertex: "https://aiplatform.googleapis.com",
};
const DEFAULT_TTS: Omit<StoredTts, keyof StoredCredential> = { enabled: false, modelId: "", voice: "", speed: "normal" };
const DEFAULT_CALL: Omit<StoredCall, keyof StoredCredential> = { enabled: false, modelId: "", voice: "", status: "unverified" };

interface StoredCredential { credentialRef?: string; credentialOrigin?: string }
type StoredTts = Omit<VoiceSnapshot["tts"], "hasCredential"> & StoredCredential;
type StoredCall = Omit<VoiceSnapshot["call"], "hasCredential"> & StoredCredential;
export interface KuloVoiceState {
  revision: number; defaultsMigratedV2?: boolean; asrEnabled: boolean;
  asrSource?: VoiceAsrSource; asrProviderId?: string; asrModelId?: string;
  tts: StoredTts; call: StoredCall; cleanup: Record<string, boolean>;
}
const initialVoiceState = (): KuloVoiceState & JsonObject => ({
  revision: 0, defaultsMigratedV2: true, asrEnabled: true,
  tts: { ...DEFAULT_TTS }, call: { ...DEFAULT_CALL }, cleanup: {},
}) as KuloVoiceState & JsonObject;

export const KuloVoiceDoc = defineDoc<KuloVoiceState & JsonObject>({
  kind: "kulo.voice", version: 1, scope: "session",
  initial: initialVoiceState,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

export class VoiceError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "VoiceError"; }
}
export interface VoiceAsrEngine {
  status(): { status: VoiceAsrStatus; progress?: number; error?: string };
  prepare(): Promise<void>; transcribe(filePath: string, signal?: AbortSignal): Promise<string>; close(): void;
}
export interface ResolvedVoiceModelConnection { baseUrl: string; apiKey?: string; protocolAdapter?: ModelProtocolAdapter; preset?: string }
export interface SyncedVoiceModelCandidate {
  purpose: "asr" | "tts" | "live"; providerId: string; modelId: string;
  protocolAdapter?: ModelProtocolAdapter; preset?: string; voices?: string[]; authenticated?: boolean;
}
export interface VoiceLiveConfiguration { provider: VoiceLiveProvider; baseUrl?: string; modelId: string; voice: string; apiKey: string }
export interface KuloVoiceOptions {
  harness: Harness; credentials: CredentialStore; asr: VoiceAsrEngine;
  resolveModel?: (providerId: string, modelId: string) => Promise<ResolvedVoiceModelConnection | undefined>;
  cloudTranscribe?: typeof transcribeCloudAudio; onChanged?: () => void | Promise<void>;
  fetch?: typeof globalThis.fetch; now?: () => number;
  probe?: (config: VoiceLiveConfiguration, options?: { signal?: AbortSignal }) => Promise<void>;
}

function fail(status: number, code: string, message: string): never { throw new VoiceError(status, code, message); }
function assertFields(value: unknown, allowed: readonly string[]): asserts value is Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some((k) => !allowed.includes(k))) {
    fail(400, "invalid_voice_settings", "语音设置包含不支持的字段。");
  }
}
const checkToken = (value: unknown, label: string): string => parseVoiceToken(value, () => fail(400, "invalid_voice_settings", `${label}无效。`));
function checkKey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 16_384 || /[\x00-\x1f\x7f]/.test(value)) {
    fail(400, "invalid_voice_credential", "API Key 无效。");
  }
  return value.trim() || undefined;
}
function checkBool(value: unknown): boolean {
  if (typeof value !== "boolean") fail(400, "invalid_voice_settings", "语音开关必须是布尔值。");
  return value;
}
const safeError = (err: unknown, secrets: readonly string[] = []): string =>
  redactSecrets(redactSensitiveText(err instanceof Error ? err.message : String(err), secrets)).slice(0, 350) || "语音服务暂不可用。";
const callIdentity = (c: StoredCall) =>
  JSON.stringify([c.providerId ?? "", c.provider ?? "", c.modelId, c.voice, c.credentialRef, c.credentialOrigin]);
const ttsProviderFromAdapter = (a?: ModelProtocolAdapter, preset?: string): VoiceTtsProvider =>
  a === "gemini-tts" ? "gemini" : a === "fish-tts" ? "fish-audio"
    : a === "minimax-t2a" ? (preset === "minimax" ? "minimax-global" : "minimax-cn") : "openai";
const liveProviderFromAdapter = (a?: ModelProtocolAdapter): VoiceLiveProvider =>
  a === "vertex-live" ? "vertex" : a === "gemini-live" ? "gemini" : "openai";

function syncEndpointSection<P extends string, T extends { provider?: P; providerId?: string; modelId: string; voice: string } & StoredCredential>(
  current: T,
  list: readonly SyncedVoiceModelCandidate[],
  purpose: "tts" | "live",
  makeReset: () => T,
  makePicked: (c: SyncedVoiceModelCandidate, provider: P, voice: string) => T,
  deriveProvider: (adapter?: ModelProtocolAdapter, preset?: string) => P,
): T | undefined {
  let next = current;
  let dirty = false;
  const matched = Boolean(next.providerId && next.modelId && list.some((c) => c.providerId === next.providerId && c.modelId === next.modelId));
  if (next.providerId && !matched) { next = makeReset(); dirty = true; }
  if (!next.providerId && !next.credentialRef && !next.modelId) {
    const pick = list.find((c) => c.authenticated) ?? list[0];
    if (pick) {
      const adapter = pick.protocolAdapter ?? defaultProtocolAdapterForModel(purpose, pick.modelId, undefined, pick.preset);
      const voice = pick.voices?.find((v) => v.trim()) ?? defaultVoicesForAdapter(adapter)[0] ?? "";
      next = makePicked(pick, deriveProvider(adapter, pick.preset), voice);
      dirty = true;
    }
  }
  return dirty ? next : undefined;
}

export class KuloVoiceService {
  readonly #opts: KuloVoiceOptions;
  readonly #queue = new SerialQueue();
  #preparation?: Promise<void>;
  #asrError?: string;
  #probeId = 0;
  #closed = false;

  constructor(options: KuloVoiceOptions) { this.#opts = options; }
  #now = () => this.#opts.now?.() ?? Date.now();
  async #state(): Promise<Readonly<KuloVoiceState>> {
    return (await this.#opts.harness.snapshot(KuloVoiceDoc, BACKGROUND_CONTEXT)) ?? initialVoiceState();
  }
  async #changed(): Promise<void> { if (!this.#closed) await this.#opts.onChanged?.(); }
  #prepareInBackground(): void { void this.prepareAsr().catch(() => undefined); }
  #resolveModel = (pid?: string, mid = "") => (pid ? this.#opts.resolveModel?.(pid, mid) : Promise.resolve(undefined));

  async #cleanup(): Promise<void> {
    for (const ref of Object.keys((await this.#state()).cleanup)) {
      await this.#opts.credentials.delete(ref);
      await this.#opts.harness.commit(async (tx) => { delete (await tx.doc(KuloVoiceDoc)).cleanup[ref]; }, BACKGROUND_CONTEXT);
    }
  }

  async #key(stored: StoredCredential, origin: string): Promise<string | undefined> {
    if (!stored.credentialRef || stored.credentialOrigin !== origin) return undefined;
    const cred = await this.#opts.credentials.read(stored.credentialRef);
    return cred?.type === "api_key" && cred.env?.[ORIGIN_ENV] === origin && cred.key?.trim() ? cred.key : undefined;
  }

  async #resolveActive<P extends string>(
    label: string,
    cfg: { provider?: P; providerId?: string; modelId: string } & StoredCredential,
    origins: Readonly<Record<P, string>>,
  ): Promise<{ resolved?: ResolvedVoiceModelConnection; apiKey: string }> {
    if (!cfg.modelId) fail(409, "voice_model_required", `请先在模型设置中添加并选择${label}模型。`);
    if (cfg.providerId) {
      const resolved = await this.#resolveModel(cfg.providerId, cfg.modelId);
      if (!resolved) fail(409, "voice_model_required", `所选${label}模型已不可用，请重新选择。`);
      if (!resolved.apiKey) fail(409, "voice_credential_required", `请先在模型设置中配置${label}模型的 API Key。`);
      return { resolved, apiKey: resolved.apiKey };
    }
    if (!cfg.provider) fail(409, "voice_model_required", `请先在模型设置中添加并选择${label}模型。`);
    const key = await this.#key(cfg, origins[cfg.provider]);
    if (!key) fail(409, "voice_credential_required", `请先配置${label} API Key。`);
    return { apiKey: key };
  }

  async initialize(options: { prepareAsr?: boolean } = {}): Promise<void> {
    await this.#queue.run(async () => {
      await this.#cleanup();
      const persisted = await this.#opts.harness.snapshot(KuloVoiceDoc, BACKGROUND_CONTEXT);
      if (persisted && !persisted.defaultsMigratedV2) {
        await this.#opts.harness.commit(async (tx) => {
          const doc = await tx.doc(KuloVoiceDoc);
          if (doc.defaultsMigratedV2) return;
          if (!doc.tts.providerId && !doc.tts.credentialRef && !doc.tts.enabled) {
            doc.tts = { ...DEFAULT_TTS, speed: doc.tts.speed ?? "normal" };
          }
          if (!doc.call.providerId && !doc.call.credentialRef && !doc.call.enabled) doc.call = { ...DEFAULT_CALL };
          doc.defaultsMigratedV2 = true;
        }, BACKGROUND_CONTEXT);
      }
    });
    const st = await this.#state();
    if (options.prepareAsr !== false && st.asrEnabled && st.asrSource !== "provider" && this.#opts.asr.status().status === "unprepared") {
      this.#prepareInBackground();
    }
  }

  async syncProviderModels(candidates: readonly SyncedVoiceModelCandidate[]): Promise<boolean> {
    if (this.#closed) return false;
    const by = {
      asr: candidates.filter((c) => c.purpose === "asr"),
      tts: candidates.filter((c) => c.purpose === "tts"),
      live: candidates.filter((c) => c.purpose === "live"),
    };
    const asrGone = (st: Pick<KuloVoiceState, "asrSource" | "asrProviderId" | "asrModelId">) =>
      st.asrSource === "provider" && !by.asr.some((c) => c.providerId === st.asrProviderId && c.modelId === st.asrModelId);
    const computeNext = (st: KuloVoiceState) => ({
      resetAsr: asrGone(st),
      tts: syncEndpointSection(st.tts, by.tts, "tts", () => ({ ...DEFAULT_TTS, speed: st.tts.speed ?? "normal" }),
        (c, provider, voice) => ({ enabled: false, provider, providerId: c.providerId, modelId: c.modelId, voice, speed: st.tts.speed ?? "normal" }),
        ttsProviderFromAdapter),
      call: syncEndpointSection<VoiceLiveProvider, StoredCall>(st.call, by.live, "live", () => ({ ...DEFAULT_CALL }),
        (c, provider, voice) => ({ enabled: false, provider, providerId: c.providerId, modelId: c.modelId, voice, status: "unverified" as const }),
        (a) => liveProviderFromAdapter(a)),
    });
    let changed = false;
    await this.#queue.run(async () => {
      const pre = computeNext(await this.#state());
      if (!pre.resetAsr && !pre.tts && !pre.call) return;
      await this.#opts.harness.commit(async (tx) => {
        const doc = await tx.doc(KuloVoiceDoc);
        const upd = computeNext(doc);
        if (upd.resetAsr) { delete doc.asrSource; delete doc.asrProviderId; delete doc.asrModelId; }
        if (upd.tts) doc.tts = upd.tts;
        if (upd.call) doc.call = upd.call;
        if (upd.resetAsr || upd.tts || upd.call) { doc.revision++; changed = true; }
      }, BACKGROUND_CONTEXT);
    });
    if (changed) await this.#changed();
    return changed;
  }

  async snapshot(): Promise<VoiceSnapshot> {
    const st = await this.#state();
    const { credentialRef: _tr, credentialOrigin: _to, ...tts } = cloneDoc(st.tts);
    const { credentialRef: _cr, credentialOrigin: _co, ...call } = cloneDoc(st.call);
    const [ttsRes, callRes] = await Promise.all([
      this.#resolveModel(st.tts.providerId, st.tts.modelId),
      this.#resolveModel(st.call.providerId, st.call.modelId),
    ]);
    const ttsHasKey = st.tts.providerId ? Boolean(ttsRes?.apiKey) : Boolean(st.tts.provider && await this.#key(st.tts, VOICE_TTS_ORIGINS[st.tts.provider]));
    const callHasKey = st.call.providerId ? Boolean(callRes?.apiKey) : Boolean(st.call.provider && await this.#key(st.call, CALL_ORIGINS[st.call.provider]));
    let asrView: VoiceSnapshot["asr"];
    if (st.asrSource === "provider" && st.asrProviderId && st.asrModelId) {
      const asrRes = await this.#resolveModel(st.asrProviderId, st.asrModelId);
      const hasCredential = Boolean(asrRes?.apiKey);
      asrView = compact({
        enabled: st.asrEnabled, source: "provider" as const, providerId: st.asrProviderId, modelId: st.asrModelId,
        hasCredential, status: hasCredential ? ("ready" as const) : ("unprepared" as const),
        error: !hasCredential && st.asrEnabled
          ? (asrRes ? "请先在模型设置中为此连接配置 API Key。" : "所选识别模型已移除，请重新选择或切换回本地模型。") : undefined,
      });
    } else {
      const asr = this.#opts.asr.status();
      if (asr.error) asr.error = safeError(asr.error);
      asrView = {
        enabled: st.asrEnabled, ...(st.asrSource ? { source: st.asrSource } : {}), ...asr,
        ...(this.#asrError && asr.status !== "preparing" && asr.status !== "ready" ? { status: "error" as const, error: this.#asrError } : {}),
      };
    }
    return { revision: st.revision, asr: asrView, tts: { ...tts, hasCredential: ttsHasKey }, call: { ...call, hasCredential: callHasKey } };
  }

  async #parseEndpoint<P extends string>(
    kind: "tts" | "live",
    raw: { enabled: boolean; provider?: P; providerId?: string; modelId: string; voice: string; apiKey?: string },
    origins: Readonly<Record<P, string>>,
    deriveProvider: (adapter?: ModelProtocolAdapter, preset?: string) => P,
  ) {
    const label = kind === "tts" ? "合成" : "通话", full = kind === "tts" ? "语音合成" : "通话";
    const enabled = checkBool(raw.enabled);
    const providerId = raw.providerId !== undefined && raw.providerId !== "" ? checkToken(raw.providerId, `${label}模型连接`) : undefined;
    const key = checkKey(raw.apiKey);
    if (!providerId && !(typeof raw.modelId === "string" && raw.modelId.trim()) && !key) {
      if (enabled) fail(409, "voice_model_required", `请先在模型设置中添加并选择可用的${full}模型。`);
      return { config: undefined, key: undefined };
    }
    const modelId = checkToken(raw.modelId, `${label}模型`), voice = checkToken(raw.voice, `${label}音色`);
    if (providerId) {
      const resolved = await this.#resolveModel(providerId, modelId);
      if (enabled && !resolved) fail(409, "voice_model_required", `所选${full}模型不可用，请在模型设置中添加或重新选择。`);
      const adapter = resolved?.protocolAdapter ?? defaultProtocolAdapterForModel(kind, modelId, undefined, resolved?.preset);
      const provider = raw.provider && Object.hasOwn(origins, raw.provider) ? raw.provider : deriveProvider(adapter, resolved?.preset);
      return { config: { enabled, provider, providerId, modelId, voice }, key: undefined };
    }
    if (typeof raw.provider !== "string" || !Object.hasOwn(origins, raw.provider)) {
      fail(400, "invalid_voice_settings", `请选择支持的${full}服务。`);
    }
    return { config: { enabled, provider: raw.provider, modelId, voice }, key };
  }

  async configure(raw: VoiceSettingsInput): Promise<VoiceSnapshot> {
    assertFields(raw, ["expectedRevision", "asr", "tts", "call"]);
    if (!Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0) fail(400, "voice_revision_required", "请先读取当前语音设置版本。");
    if (raw.asr === undefined && raw.tts === undefined && raw.call === undefined) fail(400, "invalid_voice_settings", "没有需要保存的语音设置。");
    let nextAsr: { enabled: boolean; source?: VoiceAsrSource; providerId?: string; modelId?: string } | undefined;
    if (raw.asr !== undefined) {
      assertFields(raw.asr, ["enabled", "source", "providerId", "modelId"]);
      const enabled = checkBool(raw.asr.enabled), source = raw.asr.source;
      if (source !== undefined && source !== "local" && source !== "provider") fail(400, "invalid_voice_settings", "请选择支持的语音识别来源。");
      nextAsr = source === "provider"
        ? { enabled, source, providerId: checkToken(raw.asr.providerId, "识别模型连接"), modelId: checkToken(raw.asr.modelId, "识别模型") }
        : source === "local" ? { enabled, source } : { enabled };
    }
    let nextTts: Omit<StoredTts, keyof StoredCredential> | undefined, ttsKey: string | undefined;
    if (raw.tts !== undefined) {
      assertFields(raw.tts, ["enabled", "provider", "providerId", "modelId", "voice", "speed", "apiKey"]);
      if (!["slow", "normal", "fast"].includes(raw.tts.speed)) fail(400, "invalid_voice_settings", "请选择有效语速。");
      const p = await this.#parseEndpoint("tts", raw.tts, VOICE_TTS_ORIGINS, ttsProviderFromAdapter);
      ttsKey = p.key; nextTts = p.config ? { ...p.config, speed: raw.tts.speed } : { ...DEFAULT_TTS, speed: raw.tts.speed };
    }
    let nextCall: Omit<StoredCall, keyof StoredCredential> | undefined, callKey: string | undefined;
    if (raw.call !== undefined) {
      assertFields(raw.call, ["enabled", "provider", "providerId", "modelId", "voice", "apiKey"]);
      const p = await this.#parseEndpoint("live", raw.call, CALL_ORIGINS, (a) => liveProviderFromAdapter(a));
      callKey = p.key; nextCall = p.config ? { ...p.config, status: "unverified" } : { ...DEFAULT_CALL };
    }
    let prepare = false;
    await this.#queue.run(async () => {
      const before = await this.#state();
      if (before.revision !== raw.expectedRevision) fail(409, "voice_revision_conflict", "语音设置已更新，请刷新后重试。");
      if (nextAsr?.enabled && (nextAsr.source ?? before.asrSource) === "provider") {
        const resolved = await this.#resolveModel(nextAsr.providerId ?? before.asrProviderId, nextAsr.modelId ?? before.asrModelId);
        if (!resolved) fail(409, "voice_model_required", "所选语音识别模型不可用，请在模型设置中添加或重新选择。");
        if (!resolved.apiKey) fail(409, "voice_credential_required", "请先在模型设置中为此识别模型配置 API Key。");
      }
      const writes: Array<{ ref: string; key: string; origin: string }> = [];
      const replace = async <T extends { enabled: boolean; provider?: string; providerId?: string; modelId: string } & StoredCredential>(
        old: T, next: T, key?: string, origin?: string,
      ): Promise<T> => {
        if (next.providerId) {
          const r = await this.#resolveModel(next.providerId, next.modelId);
          if (next.enabled && !r) fail(409, "voice_model_required", "所选语音模型不可用，请在模型设置中添加或重新选择。");
          if (next.enabled && !r?.apiKey) fail(409, "voice_credential_required", "请先在模型设置中为此模型连接配置有效的 API Key。");
          return { ...next };
        }
        if (!next.modelId || !origin) {
          if (next.enabled) fail(409, "voice_model_required", "请先在模型设置中添加并选择可用的语音模型。");
          return { ...next };
        }
        const reuse = !old.providerId && old.provider === next.provider && old.credentialOrigin === origin;
        const ref = key ? `voice:${randomUUID()}` : reuse ? old.credentialRef : undefined;
        if (next.enabled && !key && (!ref || !(await this.#key(old, origin)))) fail(409, "voice_credential_required", "请先填写此语音服务的 API Key。");
        if (key && ref) writes.push({ ref, key, origin });
        return { ...next, ...(ref ? { credentialRef: ref, credentialOrigin: origin } : {}) };
      };
      const tts = nextTts ? await replace<StoredTts>(before.tts, nextTts, ttsKey, nextTts.provider ? VOICE_TTS_ORIGINS[nextTts.provider] : undefined) : cloneDoc(before.tts);
      const call = nextCall ? await replace<StoredCall>(before.call, nextCall, callKey, nextCall.provider ? CALL_ORIGINS[nextCall.provider] : undefined) : cloneDoc(before.call);
      if (nextCall && !callKey && callIdentity(call) === callIdentity(before.call)) {
        call.status = before.call.status;
        if (before.call.lastCheckedAt !== undefined) call.lastCheckedAt = before.call.lastCheckedAt;
        if (before.call.error !== undefined) call.error = before.call.error;
      }
      if (writes.length) {
        await this.#opts.harness.commit(async (tx) => {
          const doc = await tx.doc(KuloVoiceDoc);
          for (const w of writes) doc.cleanup[w.ref] = true;
        }, BACKGROUND_CONTEXT);
      }
      try {
        for (const w of writes) {
          try { await this.#opts.credentials.modify(w.ref, async () => ({ type: "api_key", key: w.key, env: { [ORIGIN_ENV]: w.origin } })); }
          catch { fail(500, "voice_credential_write_failed", "未能保存语音 API Key，请重试。"); }
        }
        await this.#opts.harness.commit(async (tx) => {
          const doc = await tx.doc(KuloVoiceDoc);
          if (doc.revision !== raw.expectedRevision) fail(409, "voice_revision_conflict", "语音设置已更新，请刷新后重试。");
          for (const [old, next] of [[doc.tts, tts], [doc.call, call]] as const) {
            if (old.credentialRef && old.credentialRef !== next.credentialRef) doc.cleanup[old.credentialRef] = true;
            if (next.credentialRef) delete doc.cleanup[next.credentialRef];
          }
          if (nextAsr) {
            doc.asrEnabled = nextAsr.enabled;
            if (nextAsr.source === "local") { delete doc.asrSource; delete doc.asrProviderId; delete doc.asrModelId; }
            else if (nextAsr.source === "provider") { doc.asrSource = "provider"; doc.asrProviderId = nextAsr.providerId; doc.asrModelId = nextAsr.modelId; }
          }
          doc.tts = cloneDoc(tts); doc.call = cloneDoc(call); doc.revision++;
          prepare = doc.asrEnabled && doc.asrSource !== "provider" && (!before.asrEnabled || before.asrSource === "provider");
        }, BACKGROUND_CONTEXT);
      } finally { await this.#cleanup(); }
    });
    await this.#changed();
    if (prepare) this.#prepareInBackground();
    return this.snapshot();
  }

  async prepareAsr(): Promise<void> {
    if (this.#closed) fail(409, "voice_service_closed", "语音服务已关闭。");
    const st = await this.#state();
    if (!st.asrEnabled) fail(409, "voice_asr_disabled", "语音转文本已关闭。");
    if (st.asrSource === "provider") return;
    if (this.#preparation) return this.#preparation;
    this.#asrError = undefined;
    return (this.#preparation = (async () => {
      try { await this.#opts.asr.prepare(); }
      catch (err) { this.#asrError = safeError(err); throw new VoiceError(503, "voice_asr_prepare_failed", this.#asrError); }
      finally { await this.#changed(); }
    })().finally(() => { this.#preparation = undefined; }));
  }

  async transcribe(filePath: string, signal?: AbortSignal): Promise<string> {
    const st = await this.#state();
    if (!st.asrEnabled) fail(409, "voice_asr_disabled", "语音转文本已关闭。");
    signal?.throwIfAborted();
    const run = async (work: () => Promise<string>, secrets: readonly string[] = []) => {
      try { return await work(); }
      catch (err) {
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
        throw new VoiceError(502, "voice_asr_failed", safeError(err, secrets));
      }
    };
    if (st.asrSource === "provider" && st.asrProviderId && st.asrModelId) {
      const resolved = await this.#resolveModel(st.asrProviderId, st.asrModelId);
      if (!resolved?.apiKey) fail(409, "voice_credential_required", "请先在模型设置中配置语音识别模型的 API Key。");
      return run(
        () => (this.#opts.cloudTranscribe ?? transcribeCloudAudio)(
          filePath, { baseUrl: resolved.baseUrl, apiKey: resolved.apiKey!, modelId: st.asrModelId! }, { fetch: this.#opts.fetch, signal },
        ),
        [resolved.apiKey],
      );
    }
    await this.prepareAsr();
    signal?.throwIfAborted();
    return run(() => this.#opts.asr.transcribe(filePath, signal));
  }

  async synthesize(text: string, signal?: AbortSignal, options: { preview?: boolean; cleanMarkdown?: boolean } = {}): Promise<VoiceSynthesisOutput> {
    let targetText = text;
    if (options.cleanMarkdown) {
      if (typeof text !== "string" || !text.trim() || text.length > MAX_VOICE_TTS_RAW_TEXT || /\x00/.test(text)) {
        fail(400, "invalid_voice_tts_text", `朗读文本应为 1 至 ${MAX_VOICE_TTS_RAW_TEXT} 个字符。`);
      }
      targetText = prepareSpeechText(text, MAX_VOICE_TTS_TEXT);
      if (!targetText) fail(400, "voice_tts_nothing_to_speak", "这条内容没有适合朗读的文字。");
    }
    const { tts } = await this.#state();
    if (!tts.enabled && !options.preview) fail(409, "voice_tts_disabled", "语音合成已关闭。");
    const { resolved, apiKey } = await this.#resolveActive("语音合成", tts, VOICE_TTS_ORIGINS);
    if (resolved) {
      const raw = resolved.protocolAdapter ?? defaultProtocolAdapterForModel("tts", tts.modelId, undefined, resolved.preset);
      const protocolAdapter = raw === "gemini-tts" || raw === "minimax-t2a" || raw === "openai-speech" || raw === "fish-tts" ? raw : "openai-speech";
      return synthesizeVoice(
        { ...tts, provider: tts.provider ?? ttsProviderFromAdapter(protocolAdapter, resolved.preset), protocolAdapter, baseUrl: resolved.baseUrl },
        apiKey, targetText, { fetch: this.#opts.fetch, signal },
      );
    }
    return synthesizeVoice({ ...tts, provider: tts.provider! }, apiKey, targetText, { fetch: this.#opts.fetch, signal });
  }

  async liveConfig(options: { allowDisabled?: boolean } = {}): Promise<VoiceLiveConfiguration> {
    const { call } = await this.#state();
    if (!options.allowDisabled && !call.enabled) fail(409, "voice_call_disabled", "通话已关闭。");
    const { resolved, apiKey } = await this.#resolveActive("通话", call, CALL_ORIGINS);
    if (resolved) {
      const provider = liveProviderFromAdapter(resolved.protocolAdapter ?? defaultProtocolAdapterForModel("live", call.modelId, undefined, resolved.preset));
      const baseUrl = new URL(resolved.baseUrl).origin !== CALL_ORIGINS[provider] ? resolved.baseUrl : undefined;
      return compact({ provider, baseUrl, modelId: call.modelId, voice: call.voice, apiKey });
    }
    return { provider: call.provider!, modelId: call.modelId, voice: call.voice, apiKey };
  }

  async probeCall(signal?: AbortSignal): Promise<VoiceSnapshot> {
    const before = (await this.#state()).call, config = await this.liveConfig({ allowDisabled: true }), id = ++this.#probeId;
    let error: string | undefined;
    try { await (this.#opts.probe ?? (await import("./voice-live-adapters.js")).probeVoiceLive)(config, { signal }); }
    catch (cause) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      error = safeError(cause, [config.apiKey]);
    }
    let changed = false;
    await this.#queue.run(async () => {
      await this.#opts.harness.commit(async (tx) => {
        const doc = await tx.doc(KuloVoiceDoc);
        if (id !== this.#probeId || callIdentity(doc.call) !== callIdentity(before)) return;
        doc.call.status = error ? "error" : "ready"; doc.call.lastCheckedAt = this.#now();
        if (error) doc.call.error = error; else delete doc.call.error;
        changed = true;
      }, BACKGROUND_CONTEXT);
    });
    if (changed) await this.#changed();
    return this.snapshot();
  }

  close(): void { this.#closed = true; this.#opts.asr.close(); }
}
