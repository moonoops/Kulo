import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type { CredentialStore } from "@earendil-works/pi-ai";
import * as P from "@kulo/protocol";
import { KuloHttpError, isKuloHttpError } from "./core/errors.js";
import { readBoundedResponseText } from "./core/http-client.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import {
  ORIGIN_ENV, assertAllowedKeys, canonicalFingerprint as fp, cloneDoc as clone,
  isGoogleImageAdapter, isOfficialGoogleImageHost, kset, own, parseUrlNoAuth,
  readBoundApiKey, readSafeId, readSafeText, safeInt, vals,
} from "./capability-helpers.js";

const ADAPTERS: readonly P.MediaAdapterId[] = [
  "openai-image", "gemini-image", "vertex-image", "custom-image", "flow-browser",
];
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const KEYS = {
  cfg: kset("commandId id expectedRevision name adapter baseUrl modelId browserEnvId profileRef credentialProviderId enabled isDefault allowTaskGeneration maxOutputs imageProfile defaults routing customAdapter"),
  pref: kset("name enabled allowTaskGeneration maxOutputs"),
  routing: kset("priority useCases instructions"),
  settings: kset("mode preference instructions rules"),
  rule: kset("id name capabilityId enabled intents keywords formats preference"),
  input: kset("secret cancel"),
};
const PREFS = kset("balanced speed quality cost");
const INTENTS = kset("generate edit animate vector"), FORMATS = kset("png jpeg webp gif svg");
const IC = "invalid_capability", II = "invalid_image_configuration";
const IR = "invalid_image_routing", IN = "invalid_capability_input", RC = "capability_revision_conflict";
const MSG = {
  offline: "浏览器所在设备离线。", noFlow: "该设备尚未提供 Flow 浏览器能力。",
  needKey: "需要填写此服务的 API Key。",
};

export interface SyncedProviderImageSource {
  id: string; name: string; baseUrl: string; api: P.CustomProviderApi;
  preset?: string; vertexProject?: string; vertexLocation?: string; models: readonly P.CustomModelConfig[];
}
interface StoredConnection extends Omit<P.MediaConnectionView, "hasCredential"> { credentialRef?: string }
interface StoredInput extends P.SetupInputRequest {
  connectionId: string; connectionRevision: number; origin?: string;
}
interface CommandReceipt {
  fingerprint: string; capability?: P.CapabilityRecord;
  routing?: P.ImageRoutingSettings; computerUse?: P.ComputerUseSettings;
}
export interface KuloCapabilitiesState {
  revision: number; capabilities: Record<string, P.CapabilityRecord>; connections: Record<string, StoredConnection>;
  commands: Record<string, CommandReceipt>; inputs: Record<string, StoredInput>; cleanup: Record<string, boolean>;
  imageRouting?: P.ImageRoutingSettings; computerUse?: P.ComputerUseSettings;
  dismissedModelCapabilities?: Record<string, string>;
}
export const KuloCapabilitiesDoc = defineDoc<KuloCapabilitiesState & JsonObject>({
  kind: "kulo.capabilities", version: 1, scope: "session",
  initial: () => ({
    revision: 0, capabilities: {}, connections: {}, commands: {}, inputs: {}, cleanup: {},
  }) as KuloCapabilitiesState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
export class CapabilityError extends KuloHttpError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message); this.name = "CapabilityError";
  }
}
export interface KuloCapabilitiesOptions {
  harness: Harness; credentials: CredentialStore;
  resolveProviderApiKey?: (providerId: string, baseUrl: string) => Promise<string | undefined>;
  envs: () => P.EnvNodeDescriptor[];
  browser: (envId: string, request: P.BrowserRequest) => Promise<P.BrowserResult>;
  onChanged?: () => void | Promise<void>; fetch?: typeof globalThis.fetch; now?: () => number;
}
export interface CapabilityPreferenceValues {
  name: string; enabled: boolean; allowTaskGeneration: boolean; maxOutputs: number;
}
export interface RestoreCapabilityPreferencesInput {
  id: string; commandId: string; expectedRevision: number; expectedWorkspaceRevision: number;
  connectionId: string; modelId: string; values: CapabilityPreferenceValues;
}

function fail(status: number, code: string, msg: string): never { throw new CapabilityError(status, code, msg); }
function chk(ok: unknown, status: number, code: string, msg: string): asserts ok { if (!ok) fail(status, code, msg); }
function bad(ok: unknown, code: string, msg: string): asserts ok { if (!ok) fail(400, code, msg); }
function cfl(ok: unknown, code: string, msg: string): asserts ok { if (!ok) fail(409, code, msg); }
const chkKeys = (v: unknown, k: ReadonlySet<string>, code: string, msg: string) =>
  assertAllowedKeys(v, k, () => fail(400, code, msg));
const text = (v: unknown, label: string, max = 256) => readSafeText(v, max, () => fail(400, IC, `${label}无效。`));
const idOf = (v: unknown, label: string) => readSafeId(v, 256, () => fail(400, IC, `${label}无效。`));
const revOf = (v: unknown, min = 1, msg = "请先读取当前能力版本。") =>
  safeInt(v, min) ? v : fail(400, "capability_revision_required", msg);
const defRouting = (): P.ImageRoutingSettings => ({ mode: "auto", preference: "balanced", instructions: "", rules: [] });
const defComputer = (): P.ComputerUseSettings => ({ browserEnabled: true, desktopEnabled: true });
const reqCap = (s: Readonly<KuloCapabilitiesState> | undefined, id: string) =>
  own(s?.capabilities, id) ?? fail(404, "capability_not_found", "能力不存在或已移除。");
const reqConn = (s: Readonly<KuloCapabilitiesState> | undefined, id: string) =>
  own(s?.connections, id) ?? fail(404, "connection_not_found", "能力连接不存在或已移除。");
const assertRev = (c: P.CapabilityRecord, exp: number) => cfl(c.revision === exp, RC, "能力已更新，请重试。");
const pubInput = ({ connectionId: _a, connectionRevision: _b, origin: _c, ...view }: StoredInput) => clone(view);
const isStrList = (v: unknown, maxLen: number, itemMax: number) =>
  Array.isArray(v) && v.length <= maxLen && v.every((s) => typeof s === "string" && s.trim() && s.length <= itemMax);
const imgVal = <T>(run: () => T): T => {
  try { return run(); } catch (e) {
    throw e instanceof CapabilityError ? e
      : new CapabilityError(400, II, e instanceof Error ? e.message : "图像配置无效。");
  }
};
const sortCaps = (caps: P.CapabilityRecord[]) =>
  caps.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
const clearErr = (c: P.CapabilityRecord, force = false) => {
  if (force || c.status === "error" || c.error) { c.status = "unverified"; delete c.error; }
};
const cc = <T extends object>(v: T) =>
  clone(compact(v as unknown as Record<string, unknown>)) as unknown as T;

function cancelInputs(s: KuloCapabilitiesState, capId: string) {
  for (const r of vals(s.inputs)) if (r.capabilityId === capId && r.status === "pending") r.status = "cancelled";
}
function dropCap(s: KuloCapabilitiesState, capId: string) {
  delete s.capabilities[capId];
  if (s.imageRouting) s.imageRouting.rules = s.imageRouting.rules.filter((r) => r.capabilityId !== capId);
  cancelInputs(s, capId);
}
function readReceipt<K extends "capability" | "routing" | "computerUse">(
  s: Readonly<KuloCapabilitiesState> | undefined, cmd: string, sig: string, field?: K,
): NonNullable<CommandReceipt[K]> | true | undefined {
  const prior = own(s?.commands, cmd);
  if (!prior) return undefined;
  cfl(prior.fingerprint === sig && (!field || prior[field]), "capability_command_conflict", "同一操作标识不能用于不同操作。");
  return field ? clone(prior[field]!) : true;
}
function resetConnCaps(s: KuloCapabilitiesState, connId: string, now: number, force = false) {
  for (const c of vals(s.capabilities)) {
    if (c.connectionId !== connId) continue;
    clearErr(c, force); c.revision++; c.updatedAt = now;
  }
}

function normUrl(value: unknown, adapter: P.MediaAdapterId): string {
  bad(!(adapter === "custom-image" && value === undefined), "invalid_capability_url", "请填写自定义服务地址。");
  const fb = adapter === "openai-image" ? "https://api.openai.com/v1"
    : adapter === "vertex-image" ? "https://aiplatform.googleapis.com/v1" : "https://generativelanguage.googleapis.com/v1beta";
  const url = parseUrlNoAuth(value === undefined ? fb : text(value, "服务地址", 2048), () => fail(400, "invalid_capability_url", "服务地址无效。"));
  const p = url.pathname.replace(/\/+$/, ""), vtx = P.isOfficialVertexBaseUrl(url.toString());
  if (adapter === "vertex-image") {
    url.pathname = !p ? "/v1" : vtx && /\/v1beta$/i.test(p) ? p.replace(/\/v1beta$/i, "/v1")
      : !p.split("/").some((s) => /^v\d+(?:beta\d*)?$/.test(s)) ? `${p}/v1` : p;
  } else if (!p) url.pathname = adapter === "openai-image" || vtx ? "/v1" : "/v1beta";
  else if (adapter === "gemini-image" && url.hostname !== "generativelanguage.googleapis.com" && !vtx && /\/v1$/i.test(p)) {
    url.pathname = p.replace(/\/v1$/i, "/v1beta");
  } else if (adapter === "openai-image" && url.hostname !== "api.openai.com" && /\/v1beta$/i.test(p)) {
    url.pathname = p.replace(/\/v1beta$/i, "/v1");
  }
  return url.toString().replace(/\/+$/, "");
}

function presetAllows(p: P.ImageModelProfile, base: P.ImageModelProfile) {
  return !p.formats.some((f) => !base.formats.includes(f)) && (!p.supportsEdit || base.supportsEdit)
    && p.maxReferences <= base.maxReferences
    && !(["supportsTransparency", "supportsComplexity", "supportsCustomSize", "supportsGrounding"] as const)
      .some((k) => p[k] === true && base[k] !== true)
    && !(["qualities", "thinkingLevels", "aspectRatios"] as const)
      .some((k) => (p[k] ?? []).some((v) => !(base[k] as readonly string[] | undefined)?.includes(v)));
}

function inferAdapter(
  m: P.CustomModelConfig, p: SyncedProviderImageSource,
): Exclude<P.MediaAdapterId, "flow-browser"> {
  if (m.protocolAdapter === "custom-image" && m.customImageAdapter) return "custom-image";
  if (p.api === "google-vertex" && (!m.protocolAdapter || isGoogleImageAdapter(m.protocolAdapter))) return "vertex-image";
  if (m.protocolAdapter === "vertex-image" || m.protocolAdapter === "gemini-image" || m.protocolAdapter === "openai-image") {
    return m.protocolAdapter;
  }
  const fb = P.defaultProtocolAdapterForModel("image", m.id, p.api, p.preset);
  return fb === "vertex-image" || fb === "gemini-image" ? fb : "openai-image";
}

function resolveSyncedEntry(p: SyncedProviderImageSource, m: P.CustomModelConfig) {
  if (P.inferModelPurpose(m) !== "image") return undefined;
  const adapter = inferAdapter(m, p), modelId = isGoogleImageAdapter(adapter) ? P.cleanGoogleImageModelId(m.id) : m.id.trim();
  if (!modelId || !MODEL_RE.test(modelId) || (adapter === "openai-image" && /^dall-e-/i.test(modelId))) return undefined;
  const preset = P.getImageModelPreset(adapter, modelId);
  let baseUrl: string, profile: P.ImageModelProfile, customAdapter: P.CustomImageAdapter | undefined;
  try {
    const raw = p.api === "google-vertex" && adapter === "vertex-image"
      ? P.resolveVertexImageBaseUrl(p.baseUrl, { vertexProject: p.vertexProject, vertexLocation: p.vertexLocation }) : p.baseUrl;
    baseUrl = normUrl(raw, adapter);
    if (preset) {
      const fmts = m.imageProfile?.formats?.filter((f) => preset.profile.formats.includes(f));
      const edit = m.imageProfile?.supportsEdit !== undefined ? m.imageProfile.supportsEdit && preset.profile.supportsEdit : undefined;
      profile = P.validateImageModelProfile(compact({
        ...preset.profile, formats: fmts?.length ? fmts : preset.profile.formats,
        supportsEdit: edit ?? preset.profile.supportsEdit,
        maxReferences: edit !== undefined ? (edit ? preset.profile.maxReferences : 0) : preset.profile.maxReferences,
      }));
    } else {
      profile = P.validateImageModelProfile(m.imageProfile ?? {
        formats: isGoogleImageAdapter(adapter) ? ["jpeg", "png"] : ["png", "jpeg", "webp"], supportsEdit: true, maxReferences: 4,
      });
    }
    if (adapter === "custom-image") {
      customAdapter = P.validateCustomImageAdapter(m.customImageAdapter!);
      if (profile.supportsEdit && !customAdapter.edit) return undefined;
    }
  } catch { return undefined; }
  const fbDef = { format: profile.formats[0] ?? "png", count: 1 };
  let defaults: NonNullable<P.CapabilityRecord["defaults"]>;
  try { defaults = P.normalizeImageGenerationParameters(m.imageDefaults ?? preset?.defaults ?? fbDef, profile, adapter); }
  catch { defaults = fbDef; }
  const capabilityId = `cap-model-${fp({ providerId: p.id, modelId }).slice(0, 20)}`;
  const connectionId = `media-model-${fp({ providerId: p.id, adapter, baseUrl, customAdapter: customAdapter ?? null }).slice(0, 20)}`;
  const capabilityName = (m.name?.trim() || modelId).slice(0, 100);
  return {
    capabilityId, connectionId, providerId: p.id, providerName: (p.name?.trim() || p.id).slice(0, 100),
    capabilityName, adapter, baseUrl, modelId, profile, defaults, customAdapter,
    syncSignature: fp({ connectionId, modelId, capabilityName, profile, defaults }),
  };
}

export class KuloCapabilities {
  readonly #o: KuloCapabilitiesOptions;
  readonly #q = new SerialQueue();
  constructor(options: KuloCapabilitiesOptions) { this.#o = options; }

  #now = () => this.#o.now?.() ?? Date.now();
  #changed = () => this.#o.onChanged?.();
  #state = () => this.#o.harness.snapshot(KuloCapabilitiesDoc, BACKGROUND_CONTEXT);
  #commit = <T>(fn: (s: KuloCapabilitiesState) => T | Promise<T>) =>
    this.#o.harness.commit(async (tx) => fn(await tx.doc(KuloCapabilitiesDoc)), BACKGROUND_CONTEXT);
  #env = (conn: StoredConnection) => this.#o.envs().find((e) => e.id === conn.browserEnvId);

  #commitCmd<K extends "capability" | "routing" | "computerUse">(
    cmd: string, sig: string, field: K, fn: (s: KuloCapabilitiesState) => NonNullable<CommandReceipt[K]>,
  ) {
    return this.#q.run(() => this.#commit((s) => {
      const prior = readReceipt(s, cmd, sig, field);
      if (prior && prior !== true) return { value: prior, revision: s.revision };
      const value = clone(fn(s));
      s.revision++; s.commands[cmd] = { fingerprint: sig, [field]: value };
      return { value, revision: s.revision };
    }));
  }

  async initialize(): Promise<void> {
    await this.#q.run(async () => {
      await this.#commit((s) => {
        let changed = false;
        const migrated = new Set<string>();
        for (const conn of vals(s.connections)) {
          if (conn.adapter !== "gemini-image" || !conn.baseUrl || !P.isOfficialVertexBaseUrl(conn.baseUrl)) continue;
          conn.adapter = "vertex-image";
          try { conn.baseUrl = P.resolveVertexImageBaseUrl(conn.baseUrl); } catch { /* retain */ }
          conn.revision++; migrated.add(conn.id); changed = true;
        }
        for (const cap of vals(s.capabilities)) {
          let dirty = false;
          if (migrated.has(cap.connectionId)) {
            const cleanId = P.cleanGoogleImageModelId(cap.modelId);
            if (cleanId) cap.modelId = cleanId;
            clearErr(cap); dirty = true;
          }
          if (cap.kind === "image" && !cap.imageProfile) {
            const preset = P.getImageModelPreset(reqConn(s, cap.connectionId).adapter, cap.modelId);
            if (preset) {
              Object.assign(cap, { imageProfile: clone(preset.profile), defaults: clone(preset.defaults), formats: [...preset.profile.formats], supportsEdit: preset.profile.supportsEdit });
              dirty = true;
            }
          }
          if (dirty) { cap.revision++; cap.updatedAt = this.#now(); changed = true; }
        }
        if (changed) s.revision++;
      });
      await this.#cleanup();
    });
  }

  #device(conn: StoredConnection) {
    const dev = this.#env(conn);
    cfl(dev?.online, "browser_device_offline", MSG.offline);
    cfl(dev!.capabilities.includes("flow-browser"), "browser_dependency_missing", MSG.noFlow);
    return dev!;
  }

  async #boundKey(conn: StoredConnection) {
    if (!conn.origin || !conn.baseUrl || new URL(conn.baseUrl).origin !== conn.origin) return undefined;
    if (conn.credentialProviderId) return this.#o.resolveProviderApiKey?.(conn.credentialProviderId, conn.baseUrl);
    return readBoundApiKey((ref) => this.#o.credentials.read(ref), conn.credentialRef, conn.origin, conn.baseUrl);
  }

  async #connView(conn: StoredConnection): Promise<P.MediaConnectionView> {
    const { credentialRef: _r, ...view } = clone(conn);
    return { ...view, hasCredential: conn.customAdapter?.auth.type === "none" || Boolean(await this.#boundKey(conn)) };
  }

  async #capView(cap: P.CapabilityRecord, conn: StoredConnection): Promise<P.CapabilityRecord> {
    const res = clone(cap);
    if (!res.enabled) { res.status = "disabled"; delete res.error; return res; }
    if (conn.adapter === "flow-browser") {
      const dev = this.#env(conn);
      if (!dev?.online) { res.status = "offline"; res.error = MSG.offline; }
      else if (!dev.capabilities.includes("flow-browser")) { res.status = "missing_dependency"; res.error = MSG.noFlow; }
    } else if (conn.customAdapter?.auth.type !== "none" && !await this.#boundKey(conn)) {
      res.status = "needs_auth"; res.error = MSG.needKey;
    }
    return res;
  }

  async #afterCap(saved: P.CapabilityRecord): Promise<P.CapabilityRecord> {
    await this.#changed();
    const s = await this.#state(), cur = own(s?.capabilities, saved.id);
    return cur ? this.#capView(cur, reqConn(s, cur.connectionId)) : saved;
  }

  async snapshot(): Promise<P.CapabilitySnapshot> {
    const s = await this.#state();
    const conns = vals(s?.connections).sort((a, b) => a.id.localeCompare(b.id));
    const caps = sortCaps(vals(s?.capabilities));
    return {
      revision: s?.revision ?? 0,
      connections: await Promise.all(conns.map((c) => this.#connView(c))),
      capabilities: await Promise.all(caps.map((c) => this.#capView(c, reqConn(s, c.connectionId)))),
      imageRouting: clone(s?.imageRouting ?? defRouting()),
      computerUse: clone(s?.computerUse ?? defComputer()),
    };
  }

  #defaults(s: KuloCapabilitiesState, kind: P.MediaKind, preferred?: string) {
    const cands = sortCaps(vals(s.capabilities).filter((c) => c.kind === kind && c.enabled));
    const chosen = cands.find((c) => c.id === preferred) ?? cands.find((c) => c.isDefault) ?? cands[0];
    for (const c of vals(s.capabilities)) {
      if (c.kind === kind && c.isDefault !== (c.id === chosen?.id)) {
        c.isDefault = c.id === chosen?.id; c.revision++; c.updatedAt = this.#now();
      }
    }
  }

  #retireUnused(s: KuloCapabilitiesState) {
    const used = new Set(vals(s.capabilities).map((c) => c.connectionId));
    for (const c of vals(s.connections)) {
      if (used.has(c.id)) continue;
      delete s.connections[c.id];
      if (c.credentialRef && !vals(s.connections).some((x) => x.credentialRef === c.credentialRef)) s.cleanup[c.credentialRef] = true;
    }
  }

  async #cleanup() {
    for (const ref of Object.keys((await this.#state())?.cleanup ?? {})) {
      try { await this.#o.credentials.delete(ref); } catch { fail(500, "capability_cleanup_pending", "旧凭证清理未完成，请重试。"); }
      await this.#commit((s) => { delete s.cleanup[ref]; });
    }
  }

  async configure(raw: P.CapabilityConfigurationInput): Promise<P.CapabilityRecord> {
    const saved = await this.#q.run(async () => {
      chkKeys(raw, KEYS.cfg, IC, "配置包含不支持的字段，凭证必须使用保密输入。");
      const cmd = idOf(raw.commandId, "操作标识"), adapter = raw.adapter, isFlow = adapter === "flow-browser";
      bad(ADAPTERS.includes(adapter), "unsupported_media_adapter", "尚未支持该媒体接口。");
      const name = text(raw.name, "能力名称", 100), supplied = text(raw.modelId, "模型标识", 200);
      const modelId = isGoogleImageAdapter(adapter) ? P.cleanGoogleImageModelId(supplied) : supplied;
      bad(isFlow || MODEL_RE.test(modelId), "invalid_capability_model", "模型标识无效。");
      bad((["enabled", "isDefault", "allowTaskGeneration"] as const).every((k) => raw[k] === undefined || typeof raw[k] === "boolean"), IC, "能力开关无效。");
      bad(raw.maxOutputs === undefined || safeInt(raw.maxOutputs, 1, 8), IC, "生成数量上限应为 1 至 8。");
      const sig = fp({ action: "configure", input: { ...raw, commandId: cmd, name, modelId } });
      const before = await this.#state(), prev = readReceipt(before, cmd, sig, "capability");
      if (prev && prev !== true) { await this.#cleanup(); return prev; }
      const old = raw.id !== undefined ? reqCap(before, idOf(raw.id, "能力标识")) : undefined;
      if (old) assertRev(old, revOf(raw.expectedRevision)); else bad(raw.expectedRevision === undefined, IC, "新增能力不需要旧版本。");
      const oldConn = old ? reqConn(before, old.connectionId) : undefined;
      for (const [cond, code, msg] of [
        [adapter === "openai-image" && /^dall-e-/i.test(modelId), "unsupported_media_model", "尚未接入 DALL-E 协议。"],
        [adapter !== "custom-image" && raw.customAdapter !== undefined, II, "只有自定义图像接口使用请求映射。"],
        [isFlow && (raw.imageProfile !== undefined || raw.defaults !== undefined), II, "Flow 视频不使用图像参数。"],
        [isFlow && (raw.baseUrl !== undefined || raw.credentialProviderId !== undefined), IC, "浏览器连接不使用 API 地址或密钥。"],
        [!isFlow && (raw.browserEnvId !== undefined || raw.profileRef !== undefined), IC, "API 连接不使用浏览器会话。"],
      ] as const) bad(!cond, code, msg);
      const sameModel = oldConn?.adapter === adapter && old?.modelId === modelId;
      const profile = isFlow ? undefined : imgVal(() => P.validateImageModelProfile(
        raw.imageProfile ?? (sameModel ? old!.imageProfile : undefined) ?? P.getImageModelProfile(adapter, modelId)
        ?? fail(400, "image_profile_required", "此模型尚无图像能力声明。"),
      ));
      const preset = P.getImageModelPreset(adapter, modelId);
      if (preset && profile) bad(presetAllows(profile, preset.profile), "invalid_image_profile", "模型声明超出预设支持能力。");
      const defaults = profile ? imgVal(() => P.normalizeImageGenerationParameters(
        raw.defaults ?? (sameModel ? old!.defaults : undefined) ?? preset?.defaults ?? {}, profile, adapter,
      )) : undefined;
      bad(!(defaults?.count !== undefined && defaults.count > (raw.maxOutputs ?? old?.maxOutputs ?? 1)), II, "默认图片数量超过输出上限。");
      const rawRt = raw.routing ?? old?.routing;
      if (rawRt !== undefined) {
        chkKeys(rawRt, KEYS.routing, IR, "图像调用偏好无效。");
        bad((rawRt.priority === undefined || (Number.isInteger(rawRt.priority) && rawRt.priority >= -100 && rawRt.priority <= 100))
          && (rawRt.useCases === undefined || isStrList(rawRt.useCases, 20, 80))
          && (rawRt.instructions === undefined || (typeof rawRt.instructions === "string" && rawRt.instructions.length <= 2000)),
        IR, "图像调用偏好无效。");
      }
      const customAdapter = adapter === "custom-image" ? imgVal(() => P.validateCustomImageAdapter(raw.customAdapter ?? oldConn?.customAdapter!)) : undefined;
      bad(!(customAdapter && profile?.supportsEdit && !customAdapter.edit), II, "请补充参考图编辑接口。");
      const baseUrl = isFlow ? undefined : normUrl(raw.baseUrl ?? (oldConn?.adapter === adapter ? oldConn.baseUrl : undefined), adapter);
      const credProv = raw.credentialProviderId === null ? undefined
        : raw.credentialProviderId !== undefined ? idOf(raw.credentialProviderId, "模型连接标识")
        : oldConn?.adapter === adapter ? oldConn.credentialProviderId : undefined;
      cfl(!credProv || await this.#o.resolveProviderApiKey?.(credProv, baseUrl!), "capability_provider_credential_unavailable", "模型连接无同源 API Key 可复用。");
      const browserEnvId = isFlow ? idOf(raw.browserEnvId ?? oldConn?.browserEnvId, "浏览器设备") : undefined;
      const exBr = isFlow ? vals(before?.connections).find((c) => c.adapter === adapter && c.browserEnvId === browserEnvId) : undefined;
      const profileRef = isFlow
        ? raw.profileRef ?? (oldConn?.adapter === adapter && oldConn.browserEnvId === browserEnvId ? oldConn.profileRef : exBr?.profileRef) ?? `flow-${randomUUID()}`
        : undefined;
      bad(!profileRef || /^[A-Za-z0-9_-]{1,100}$/.test(profileRef), IC, "浏览器会话标识无效。");
      if (isFlow) this.#device({ id: "", name, adapter, browserEnvId, profileRef, revision: 1 });
      const epKey = fp({
        adapter, baseUrl, browserEnvId, profileRef, credentialProviderId: credProv, customAdapter,
        ...(raw.credentialProviderId === null ? { newCredentialCommand: cmd } : {}),
      });
      const keepConn = raw.credentialProviderId !== null && oldConn?.adapter === adapter && oldConn.baseUrl === baseUrl
        && oldConn.browserEnvId === browserEnvId && oldConn.profileRef === profileRef
        && oldConn.credentialProviderId === credProv && fp(oldConn.customAdapter ?? null) === fp(customAdapter ?? null);
      const connectionId = keepConn ? oldConn.id : `media-${epKey.slice(0, 24)}`, capId = old?.id ?? `cap-${randomUUID()}`;
      const meta: { kind: P.MediaKind; formats: P.MediaOutputFormat[]; supportsEdit: boolean } = isFlow
        ? { kind: "video", formats: ["mp4"], supportsEdit: false }
        : { kind: "image", formats: [...profile!.formats], supportsEdit: profile!.supportsEdit };
      const now = this.#now(), routing = rawRt ? clone(rawRt) : undefined;
      const out = await this.#commit((s) => {
        const receipt = readReceipt(s, cmd, sig, "capability");
        if (receipt && receipt !== true) return receipt;
        const cur = old ? reqCap(s, old.id) : undefined;
        if (cur) assertRev(cur, revOf(raw.expectedRevision));
        else bad(Object.keys(s.capabilities).length < 128, "capability_limit", "能力数量已达上限。");
        if (!own(s.connections, connectionId)) {
          const origin = baseUrl ? new URL(baseUrl).origin : undefined;
          const reuseRef = raw.credentialProviderId !== null && oldConn?.origin === origin && oldConn?.customAdapter?.auth.type === customAdapter?.auth.type;
          const credentialRef = isFlow || credProv || customAdapter?.auth.type === "none" ? undefined
            : reuseRef ? oldConn?.credentialRef ?? `media:${connectionId}` : `media:${connectionId}`;
          s.connections[connectionId] = cc<StoredConnection>({
            id: connectionId, name, adapter, baseUrl, origin, browserEnvId, profileRef,
            credentialProviderId: credProv, customAdapter, credentialRef, revision: 1,
          });
        }
        s.capabilities[capId] = cc<P.CapabilityRecord>({
          id: capId, name, connectionId, modelId, ...meta,
          enabled: raw.enabled ?? cur?.enabled ?? true, isDefault: raw.isDefault ?? cur?.isDefault ?? false,
          allowTaskGeneration: raw.allowTaskGeneration ?? cur?.allowTaskGeneration ?? (meta.kind === "image"),
          maxOutputs: raw.maxOutputs ?? cur?.maxOutputs ?? 1, imageProfile: profile, defaults, routing,
          revision: (cur?.revision ?? 0) + 1, status: "unverified", createdAt: cur?.createdAt ?? now, updatedAt: now,
        });
        this.#defaults(s, meta.kind, raw.isDefault === true ? capId : undefined);
        if (cur && cur.kind !== meta.kind) this.#defaults(s, cur.kind);
        cancelInputs(s, capId); this.#retireUnused(s); s.revision++;
        const committed = clone(s.capabilities[capId]!);
        s.commands[cmd] = { fingerprint: sig, capability: committed };
        return committed;
      });
      await this.#cleanup();
      return out;
    });
    return this.#afterCap(saved);
  }

  async setEnabled(id: string, enabled: boolean, expectedRevision: number, commandId: string): Promise<P.CapabilityRecord> {
    bad(typeof enabled === "boolean", IC, "能力开关无效。");
    const capId = idOf(id, "能力标识"), cmd = idOf(commandId, "操作标识"), expected = revOf(expectedRevision);
    const { value } = await this.#commitCmd(cmd, fp({ action: "set-enabled", capabilityId: capId, enabled, expected }), "capability", (s) => {
      const cap = reqCap(s, capId);
      assertRev(cap, expected);
      cap.enabled = enabled; cap.revision++; cap.updatedAt = this.#now();
      this.#defaults(s, cap.kind); cancelInputs(s, capId);
      return cap;
    });
    return this.#afterCap(value);
  }

  async restorePreferences(input: RestoreCapabilityPreferencesInput): Promise<P.CapabilityRecord> {
    const id = idOf(input.id, "能力标识"), cmd = idOf(input.commandId, "操作标识"), expRev = revOf(input.expectedRevision);
    revOf(input.expectedWorkspaceRevision, 0, "请先读取能力目录版本。");
    const v = input.values;
    chkKeys(v, KEYS.pref, IC, "恢复值无效。");
    bad(typeof v.enabled === "boolean" && typeof v.allowTaskGeneration === "boolean" && safeInt(v.maxOutputs, 1, 8), IC, "恢复值无效。");
    const restored = { ...v, name: text(v.name, "能力名称", 100) };
    const { value } = await this.#commitCmd(cmd, fp({ action: "restore-preferences", ...input, values: restored }), "capability", (s) => {
      cfl(s.revision === input.expectedWorkspaceRevision, RC, "能力目录已变化。");
      const cur = reqCap(s, id);
      assertRev(cur, expRev);
      cfl(cur.connectionId === input.connectionId && cur.modelId === input.modelId, RC, "能力连接或模型已变化。");
      const otherDef = vals(s.capabilities).some((c) => c.id !== id && c.kind === cur.kind && c.enabled && c.isDefault);
      cfl(!((cur.isDefault && !restored.enabled) || (restored.enabled && !cur.isDefault && !otherDef)), "capability_default_changed", "默认能力关系已改变。");
      Object.assign(cur, restored, { revision: cur.revision + 1, updatedAt: this.#now() });
      cancelInputs(s, id);
      return cur;
    });
    return this.#afterCap(value);
  }

  async remove(id: string, expectedRevision: number, commandId: string): Promise<P.CapabilitySnapshot> {
    await this.#q.run(async () => {
      const capId = idOf(id, "能力标识"), cmd = idOf(commandId, "操作标识"), expected = revOf(expectedRevision);
      const sig = fp({ action: "remove", capabilityId: capId, expected });
      await this.#commit((s) => {
        if (readReceipt(s, cmd, sig)) return;
        const cap = reqCap(s, capId);
        assertRev(cap, expected);
        if (capId.startsWith("cap-model-")) {
          s.dismissedModelCapabilities ??= {};
          s.dismissedModelCapabilities[capId] = fp({ connectionId: cap.connectionId, modelId: cap.modelId });
        }
        dropCap(s, capId); this.#retireUnused(s); this.#defaults(s, cap.kind);
        s.commands[cmd] = { fingerprint: sig }; s.revision++;
      });
      await this.#cleanup();
    });
    await this.#changed();
    return this.snapshot();
  }

  async requestInput(id: string, kind: "secret" | "browser", clientId: string): Promise<P.SetupInputRequest> {
    const req = await this.#q.run(async () => {
      const capId = idOf(id, "能力标识"), client = idOf(clientId, "客户端标识");
      bad(kind === "secret" || kind === "browser", IN, "不支持的配置输入。");
      const s = await this.#state(), cap = reqCap(s, capId), conn = reqConn(s, cap.connectionId);
      bad((conn.adapter === "flow-browser") === (kind === "browser"), IN, "输入方式与连接不匹配。");
      cfl(!(kind === "secret" && conn.credentialProviderId), "capability_credential_source_conflict", "请先选择使用独立新密钥。");
      if (kind === "browser") this.#device(conn);
      const now = this.#now();
      return this.#commit((d) => {
        assertRev(reqCap(d, capId), cap.revision);
        for (const ex of vals(d.inputs)) {
          if (ex.status === "pending" && ex.expiresAt <= now) ex.status = "expired";
          if (ex.clientId === client && ex.capabilityId === capId && ex.kind === kind
            && ex.status === "pending" && ex.expectedRevision === cap.revision) return pubInput(ex);
        }
        const inp = cc<StoredInput>({
          id: `input-${randomUUID()}`, kind, label: kind === "secret" ? "API Key" : "连接主 Chrome",
          clientId: client, capabilityId: capId, expectedRevision: cap.revision, connectionId: conn.id,
          connectionRevision: conn.revision, origin: conn.origin, envId: conn.browserEnvId,
          status: "pending", createdAt: now, expiresAt: now + 900_000,
        });
        d.inputs[inp.id] = inp; d.revision++;
        return pubInput(inp);
      });
    });
    if (kind === "browser") {
      const s = await this.#state(), conn = reqConn(s, reqCap(s, req.capabilityId).connectionId);
      try { await this.#o.browser(conn.browserEnvId!, { action: "open", profileRef: conn.profileRef! }); }
      catch { fail(502, "browser_open_failed", "未能打开 Flow 浏览器。"); }
    }
    await this.#changed();
    return req;
  }

  async listInputs(clientId?: string): Promise<P.SetupInputRequest[]> {
    if (!clientId) return [];
    const client = idOf(clientId, "客户端标识"), now = this.#now();
    return vals((await this.#state())?.inputs).filter((i) => i.clientId === client)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((i) => pubInput({ ...i, status: i.status === "pending" && i.expiresAt <= now ? "expired" : i.status }));
  }

  async submitInput(inputId: string, clientId: string, values: { secret?: string; cancel?: boolean }): Promise<void> {
    await this.#q.run(async () => {
      const id = idOf(inputId, "输入请求标识"), client = idOf(clientId, "客户端标识");
      chkKeys(values, KEYS.input, IN, "配置输入无效。");
      const s = await this.#state(), req = own(s?.inputs, id) ?? fail(404, "capability_input_not_found", "输入请求不存在。");
      chk(req.clientId === client, 403, "capability_input_forbidden", "该输入请求属于另一台浏览器。");
      if (req.status === "completed") return;
      cfl(req.status === "pending" && req.expiresAt > this.#now(), "capability_input_expired", "配置输入已失效。");
      const match = (doc: Readonly<KuloCapabilitiesState> | undefined) => {
        const cap = reqCap(doc, req.capabilityId); assertRev(cap, req.expectedRevision);
        const conn = reqConn(doc, cap.connectionId);
        cfl(conn.id === req.connectionId && conn.revision === req.connectionRevision && conn.origin === req.origin, "capability_input_stale", "连接已修改，请重新发起。");
        return { cap, conn };
      };
      const { cap, conn } = match(s);
      if (values.cancel === true) { await this.#commit((d) => { d.inputs[id]!.status = "cancelled"; d.revision++; }); return; }
      bad(values.cancel === undefined || typeof values.cancel === "boolean", IN, "配置输入无效。");
      if (req.kind === "secret") {
        const sec = typeof values.secret === "string" ? values.secret.trim() : "";
        bad(sec && values.secret!.length <= 16_384 && !/[\x00-\x20\x7f]/.test(sec), "invalid_capability_secret", "API Key 无效。");
        bad(conn.credentialRef && conn.origin, IN, "此连接不能保存 API Key。");
        try { await this.#o.credentials.modify(conn.credentialRef, async () => ({ type: "api_key", key: sec, env: { [ORIGIN_ENV]: conn.origin! } })); }
        catch { fail(500, "capability_credential_write_failed", "未能保存 API Key。"); }
        await this.#commit((d) => {
          match(d).conn.revision++; resetConnCaps(d, conn.id, this.#now(), true); d.inputs[id]!.status = "completed";
          for (const o of vals(d.inputs)) if (o.id !== id && o.connectionId === conn.id && o.status === "pending") o.status = "cancelled";
          d.revision++;
        });
      } else {
        bad(values.secret === undefined, IN, "浏览器登录不需要提交凭证文本。");
        cfl((await this.#checkInternal(cap.id, true)).status === "ready", "browser_login_pending", "Flow 标签页尚未连接。");
        await this.#commit((d) => { d.inputs[id]!.status = "completed"; d.revision++; });
      }
    });
    await this.#changed();
  }

  async #checkInternal(id: string, takeover = false): Promise<P.CapabilityRecord> {
    const s = await this.#state(), cap = reqCap(s, idOf(id, "能力标识")), conn = reqConn(s, cap.connectionId);
    if (!cap.enabled) return this.#capView(cap, conn);
    let status: P.CapabilityStatus = "unverified", error: string | undefined;
    if (conn.adapter === "flow-browser") {
      try {
        this.#device(conn);
        const res = await this.#o.browser(conn.browserEnvId!, compact({ action: "check" as const, profileRef: conn.profileRef!, takeover: takeover || undefined }));
        chk(res.profileRef === conn.profileRef, 502, "browser_profile_mismatch", "浏览器会话不匹配。");
        status = res.status === "ready" ? "ready" : res.status === "needs_login" ? "needs_auth" : "unverified";
        if (status !== "ready") error = status === "needs_auth" ? "请在目标设备的主 Chrome 中连接 Flow 标签页。" : "Flow 会话需要检查。";
      } catch (e) {
        const c = e instanceof CapabilityError ? e.code : undefined;
        status = c === "browser_device_offline" ? "offline" : c === "browser_dependency_missing" ? "missing_dependency" : "error";
        error = status === "offline" ? MSG.offline : status === "missing_dependency" ? MSG.noFlow : "未能检查 Flow 浏览器连接。";
      }
    } else {
      const key = await this.#boundKey(conn);
      if (!key && conn.customAdapter?.auth.type !== "none") { status = "needs_auth"; error = MSG.needKey; }
      else if (conn.adapter === "custom-image") error = "接口已配置，尚未验证生成。";
      else if (conn.adapter === "vertex-image") error = "Vertex AI API Key 不提供模型元数据预检，可通过试生成验证。";
      else {
        try {
          const headers: Record<string, string> = conn.adapter === "gemini-image"
            ? { "x-goog-api-key": key!, ...(!isOfficialGoogleImageHost(conn.baseUrl) ? { Authorization: `Bearer ${key}` } : {}) }
            : { Authorization: `Bearer ${key}` };
          const res = await (this.#o.fetch ?? globalThis.fetch)(`${conn.baseUrl}/models/${encodeURIComponent(cap.modelId)}`, {
            method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(10_000),
          });
          if (res.ok) {
            let matched = false;
            try {
              const p: unknown = JSON.parse(await readBoundedResponseText(res, 64 * 1024));
              matched = isRecord(p) && (conn.adapter === "gemini-image" ? p.name === `models/${P.cleanGoogleImageModelId(cap.modelId)}` : p.id === cap.modelId);
            } catch (err) {
              if (isKuloHttpError(err) && err.code === "upstream_response_too_large") fail(502, "media_metadata_too_large", "模型信息过大。");
            }
            if (matched) status = "ready"; else error = "连接已响应，尚未核对模型。";
          } else if (res.status === 401 || res.status === 403) { status = "needs_auth"; error = "服务未接受当前凭证或模型权限。"; }
          else if (res.status === 404 || res.status === 405) error = "服务未提供该模型的连接检查。";
          else { status = "error"; error = "服务连接检查失败。"; }
          await res.body?.cancel();
        } catch { status = "error"; error = "无法连接此服务。"; }
      }
    }
    await this.#commit((d) => {
      const cur = reqCap(d, cap.id); assertRev(cur, cap.revision);
      cur.status = status; if (error) cur.error = error; else delete cur.error;
      cur.lastCheckedAt = cur.updatedAt = this.#now(); d.revision++;
    });
    const next = await this.#state();
    return this.#capView(reqCap(next, cap.id), reqConn(next, cap.connectionId));
  }

  async check(id: string, _clientId?: string): Promise<P.CapabilityRecord> {
    const r = await this.#q.run(() => this.#checkInternal(id));
    await this.#changed();
    return r;
  }

  async computerUseSettings() {
    const s = await this.#state();
    return { computerUse: clone(s?.computerUse ?? defComputer()), revision: s?.revision ?? 0 };
  }
  async routingSettings() {
    const s = await this.#state();
    return { settings: clone(s?.imageRouting ?? defRouting()), revision: s?.revision ?? 0 };
  }

  async configureComputerUse(input: P.ComputerUseConfigurationInput) {
    const cmd = idOf(input?.commandId, "操作标识");
    bad(safeInt(input?.expectedRevision) && typeof input.browserEnabled === "boolean"
      && typeof input.desktopEnabled === "boolean", "invalid_computer_use", "电脑操控开关参数无效。");
    const next: P.ComputerUseSettings = { browserEnabled: input.browserEnabled, desktopEnabled: input.desktopEnabled };
    const sig = fp({ action: "computer-use", ...next, expectedRevision: input.expectedRevision });
    const { value, revision } = await this.#commitCmd(cmd, sig, "computerUse", (s) => {
      cfl(s.revision === input.expectedRevision, RC, "电脑操控配置已更新。");
      s.computerUse = clone(next); return next;
    });
    await this.#changed();
    return { computerUse: value, revision };
  }

  async configureRouting(input: P.ImageRoutingConfigurationInput) {
    const cmd = idOf(input?.commandId, "操作标识"), s = input?.settings;
    bad(safeInt(input?.expectedRevision), IR, "图像调用规则无效。");
    chkKeys(s, KEYS.settings, IR, "图像调用规则无效。");
    bad(["auto", "default"].includes(s.mode) && PREFS.has(s.preference) && typeof s.instructions === "string"
      && s.instructions.length <= 4000 && Array.isArray(s.rules) && s.rules.length <= 40, IR, "图像调用规则无效。");
    const { value, revision } = await this.#commitCmd(cmd, fp({ action: "image-routing", ...input }), "routing", (doc) => {
      cfl(doc.revision === input.expectedRevision, RC, "图像配置已更新。");
      const ids = new Set<string>();
      for (const r of s.rules) {
        chkKeys(r, KEYS.rule, IR, "调用规则字段无效。");
        bad(typeof r.enabled === "boolean", IR, "调用规则字段无效。");
        idOf(r.id, "规则标识"); text(r.name, "规则名称", 100);
        bad(!ids.has(r.id), IR, "调用规则标识重复。"); ids.add(r.id);
        bad(reqCap(doc, r.capabilityId).kind === "image", IR, "调用规则需要图像模型。");
        bad((r.intents === undefined || (Array.isArray(r.intents) && r.intents.length <= 4 && r.intents.every((i) => INTENTS.has(i))))
          && (r.formats === undefined || (Array.isArray(r.formats) && r.formats.length <= 5 && r.formats.every((f) => FORMATS.has(f))))
          && (r.keywords === undefined || isStrList(r.keywords, 20, 100)) && (r.preference === undefined || PREFS.has(r.preference)),
        IR, "调用规则条件无效。");
      }
      doc.imageRouting = clone(s); return s;
    });
    await this.#changed();
    return { settings: value, revision };
  }

  async markGenerated(id: string, expectedRevision: number): Promise<void> {
    await this.#q.run(() => this.#commit((s) => {
      const cap = own(s.capabilities, id);
      if (!cap || cap.revision !== expectedRevision) return;
      cap.lastGeneratedAt = this.#now(); cap.status = "ready"; delete cap.error; s.revision++;
    }));
    await this.#changed();
  }

  async resolve(id: string | undefined, kind: P.MediaKind, format?: P.MediaOutputFormat, request?: Partial<P.MediaJobRequest>) {
    bad(kind === "image" || kind === "video", "invalid_media_kind", "生成类型无效。");
    let snap = await this.snapshot();
    const p = request?.parameters, refs = request?.inputAssetIds?.length ?? 0;
    const fmt = format ?? p?.format ?? (request?.intent === "animate" ? "gif" : request?.intent === "vector" ? "svg" : undefined);
    const intent = request?.intent ?? (refs ? "edit" : fmt === "gif" ? "animate" : fmt === "svg" ? "vector" : "generate");
    const byCap = (x: string) => snap.capabilities.find((c) => c.id === x);
    const byConn = (x: string) => snap.connections.find((c) => c.id === x);
    const okParams = (c: P.CapabilityRecord) => {
      if (!request || kind !== "image") return true;
      const conn = byConn(c.connectionId);
      const prof = c.imageProfile ?? (conn ? P.getImageModelProfile(conn.adapter, c.modelId) : undefined);
      if (!conn || !prof) return false;
      const pv = compact({
        ...p, format: fmt, count: request.count, aspectRatio: request.aspectRatio, quality: request.quality,
      }) as Record<string, unknown>;
      if (isGoogleImageAdapter(conn.adapter) && typeof pv.quality === "string"
        && ["0.5K", "1K", "2K", "4K"].includes(pv.quality)) { pv.size = pv.quality; delete pv.quality; }
      try { P.normalizeImageGenerationParameters(P.mergeImageGenerationParameters(c.defaults, pv), prof, conn.adapter); return true; }
      catch { return false; }
    };
    const avail = snap.capabilities.filter((c) => c.kind === kind && c.enabled && (!fmt || c.formats.includes(fmt))
      && (!request || request.source?.setupClientId || c.allowTaskGeneration)
      && (kind !== "image" || c.status === "ready" || c.status === "unverified")
      && (!(refs || intent === "edit") || c.supportsEdit) && (!refs || refs <= (c.imageProfile?.maxReferences ?? 16))
      && (request?.count ?? p?.count ?? 1) <= c.maxOutputs
      && (p?.background !== "transparent" || c.imageProfile?.supportsTransparency) && okParams(c));
    const routing = snap.imageRouting ?? defRouting(), pref = request?.preference ?? routing.preference;
    const prompt = request?.prompt?.toLocaleLowerCase() ?? "";
    const rule = !id && kind === "image" && routing.mode === "auto"
      ? routing.rules.find((r) => r.enabled && avail.some((c) => c.id === r.capabilityId)
        && (!r.intents?.length || r.intents.includes(intent))
        && (!r.formats?.length || (Boolean(fmt) && r.formats.includes(fmt!)))
        && (!r.preference || r.preference === pref)
        && (!r.keywords?.length || r.keywords.some((kw) => prompt.includes(kw.toLocaleLowerCase())))) : undefined;
    const score = (c: P.CapabilityRecord) => (c.routing?.priority ?? 0) + (c.isDefault ? (pref === "balanced" ? 30 : 1) : 0)
      + ((pref === "speed" ? c.imageProfile?.speed : pref === "quality" ? c.imageProfile?.quality
        : pref === "cost" ? c.imageProfile?.cost : undefined) ?? 0) * 10
      + (c.routing?.useCases?.some((w) => prompt.includes(w.toLocaleLowerCase())) ? 40 : 0);
    const chosen = id ? byCap(id) : rule ? avail.find((c) => c.id === rule.capabilityId)
      : kind === "image" && routing.mode === "auto"
        ? [...avail].sort((a, b) => score(b) - score(a) || a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0]
      : avail.find((c) => c.isDefault) ?? avail[0];
    chk(chosen, 404, "media_capability_missing", "尚未配置支持此请求的生成能力。");
    bad(chosen.kind === kind && (!fmt || chosen.formats.includes(fmt)), "unsupported_media_format", "不支持此类型或格式。");
    cfl(chosen.enabled, "media_capability_disabled", "此生成能力已停用。");
    if (byConn(chosen.connectionId)?.adapter === "flow-browser") { await this.check(chosen.id); snap = await this.snapshot(); }
    const cap = byCap(chosen.id) ?? fail(404, "capability_not_found", "能力不存在。");
    const conn = byConn(cap.connectionId) ?? fail(404, "connection_not_found", "能力连接不存在。");
    cfl(!(conn.adapter === "flow-browser" && cap.status !== "ready"), `media_capability_${cap.status}`, cap.error ?? "Flow 会话尚未就绪。");
    cfl(cap.status === "ready" || cap.status === "unverified", `media_capability_${cap.status}`, cap.error ?? "此生成能力暂不可用。");
    const selectionReason = id ? "用户指定模型" : rule ? `匹配规则：${rule.name}` : routing.mode === "default" ? "使用默认模型"
      : pref === "balanced" ? "按任务能力与默认偏好选择" : `按${pref === "speed" ? "速度" : pref === "quality" ? "质量" : "成本"}偏好选择`;
    return { capability: clone(cap), connection: clone(conn), selectionReason };
  }

  async apiKey(connectionId: string, expectedOrigin?: string): Promise<string> {
    const conn = reqConn(await this.#state(), idOf(connectionId, "连接标识"));
    bad(conn.adapter !== "flow-browser", "browser_has_no_api_key", "浏览器连接不使用 API Key。");
    cfl(expectedOrigin === undefined || conn.origin === expectedOrigin, "media_connection_changed", "服务地址已变化。");
    return conn.customAdapter?.auth.type === "none" ? "" : (await this.#boundKey(conn)) ?? fail(409, "media_credential_missing", "需要重新填写 API Key。");
  }

  async connection(id: string) { return this.#connView(reqConn(await this.#state(), idOf(id, "连接标识"))); }

  async syncProviderImageModels(providers: readonly SyncedProviderImageSource[]): Promise<void> {
    let changed = false;
    await this.#q.run(async () => {
      const desired = new Map<string, NonNullable<ReturnType<typeof resolveSyncedEntry>>>();
      const vertexUrls = new Map<string, { url: string; origin: string }>();
      for (const p of providers) {
        if (!p.id?.trim() || !p.baseUrl?.trim()) continue;
        if (p.api === "google-vertex") {
          try {
            const url = normUrl(P.resolveVertexImageBaseUrl(p.baseUrl, { vertexProject: p.vertexProject, vertexLocation: p.vertexLocation }), "vertex-image");
            vertexUrls.set(p.id, { url, origin: new URL(url).origin });
          } catch { /* ignore */ }
        }
        for (const m of p.models ?? []) { const e = resolveSyncedEntry(p, m); if (e) desired.set(e.capabilityId, e); }
      }
      await this.#commit((s) => {
        const now = this.#now();
        for (const conn of vals(s.connections)) {
          if (conn.id.startsWith("media-model-") || !conn.credentialProviderId || !conn.baseUrl || !P.isOfficialVertexBaseUrl(conn.baseUrl)) continue;
          const t = vertexUrls.get(conn.credentialProviderId);
          if (!t || t.origin !== conn.origin) continue;
          if (conn.adapter !== "gemini-image" && !(conn.adapter === "vertex-image" && conn.baseUrl !== t.url && /\/(?:v1|v1beta)$/i.test(conn.baseUrl) && t.url.includes("/projects/"))) continue;
          conn.adapter = "vertex-image"; conn.baseUrl = t.url; conn.revision++; resetConnCaps(s, conn.id, now); changed = true;
        }
        for (const ex of vals(s.capabilities)) {
          if (!ex.id.startsWith("cap-model-") || desired.has(ex.id)) continue;
          dropCap(s, ex.id); if (s.dismissedModelCapabilities) delete s.dismissedModelCapabilities[ex.id]; changed = true;
        }
        for (const item of desired.values()) {
          const dismissed = own(s.dismissedModelCapabilities, item.capabilityId);
          if (dismissed === fp({ connectionId: item.connectionId, modelId: item.modelId })) continue;
          if (dismissed && s.dismissedModelCapabilities) delete s.dismissedModelCapabilities[item.capabilityId];
          const exConn = own(s.connections, item.connectionId), nextOrigin = new URL(item.baseUrl).origin;
          if (!exConn || exConn.name !== item.providerName || exConn.baseUrl !== item.baseUrl || exConn.origin !== nextOrigin) {
            s.connections[item.connectionId] = cc<StoredConnection>({
              id: item.connectionId, name: item.providerName, adapter: item.adapter, baseUrl: item.baseUrl,
              origin: nextOrigin, credentialProviderId: item.providerId, customAdapter: item.customAdapter, revision: (exConn?.revision ?? 0) + 1,
            });
            changed = true;
          }
          const cur = own(s.capabilities, item.capabilityId);
          if (!cur && Object.keys(s.capabilities).length >= 128) continue;
          const prevSig = cur ? fp({ connectionId: cur.connectionId, modelId: cur.modelId, capabilityName: cur.name, profile: cur.imageProfile, defaults: cur.defaults }) : undefined;
          if (!cur || prevSig !== item.syncSignature) {
            const sameConn = cur?.connectionId === item.connectionId;
            s.capabilities[item.capabilityId] = cc<P.CapabilityRecord>({
              id: item.capabilityId, name: item.capabilityName, connectionId: item.connectionId, modelId: item.modelId,
              kind: "image", formats: [...item.profile.formats], supportsEdit: item.profile.supportsEdit,
              enabled: cur?.enabled ?? true, isDefault: cur?.isDefault ?? false, allowTaskGeneration: cur?.allowTaskGeneration ?? true,
              maxOutputs: cur?.maxOutputs ?? 1, imageProfile: item.profile, defaults: item.defaults, routing: cur?.routing,
              lastGeneratedAt: sameConn ? cur?.lastGeneratedAt : undefined,
              revision: (cur?.revision ?? 0) + 1, status: sameConn ? cur!.status : "unverified", createdAt: cur?.createdAt ?? now, updatedAt: now,
            });
            changed = true;
          }
        }
        if (changed) { this.#defaults(s, "image"); this.#retireUnused(s); s.revision++; }
      });
      if (changed) await this.#cleanup();
    });
    if (changed) await this.#changed();
  }
}
