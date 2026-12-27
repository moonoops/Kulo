import { createHash, randomUUID } from "node:crypto";
import type dns from "node:dns";
import WebSocket from "ws";
import type {
  AssistantPendingActionBinding, HomeAssistantAnnounceConfig, HomeAssistantEntityView, HomeAssistantMigrationAdvice,
  HomeAssistantSentinelConfig, HomeAssistantSnapshot, RawConnectorEvent,
} from "@kulo/protocol";
import type { AssistantLedger } from "../assistant-ledger.js";
import type { DeviceAlertInput, DeviceAlertPermit, PrepareDeviceAlert } from "../device-alert.js";
import type { LocalConnectionVault } from "../connection-vault.js";
import { SerialQueue } from "../core/json-store.js";
import { KuloHttpError } from "../core/errors.js";
import { asRecord, compact, readNonEmptyString } from "../core/validation.js";
import { isPrivateIpAddress, isPrivateIpv4, isPrivateIpv6 } from "../net-policy.js";
import {
  assertSafeHaServiceCall, assertSafeHaServiceCallDeep, curateHomeAssistantEntities, extractHaTargets, isBlockedPhysicalEntity,
  isSomeoneHome, sanitizeServiceData, SPEAKER_TEXT_PATTERN, validateHaAutomationDraft,
  type HaRegistryMetadata, type HaServiceCallCheckInput, type RawHaState, type ValidatedAutomationDraft,
} from "./ha-automation.js";
import {
  adviseHaMigration, deployHaLocalContainer, directLanRequestRaw, HaLanAudioRelay,
  isHomeAssistantPreDispatchError, resolveAndVerifyLanHost, selectPhysicalLanIpv4, validateLanHaUrl,
  type HaCommandRunner, type HaLanRequestOptions,
} from "./ha-lan-audio.js";
import {
  buildHaEvent, HomeAssistantSentinel, isCriticalSafetyTransition, normalizeHaSentinelConfig, type HaImageMime,
} from "./ha-sentinel.js";
import { sniffImageMime } from "./ha-snapshot-archive.js";

export {
  assertSafeHaServiceCall, assertSafeHaServiceCallDeep, curateHomeAssistantEntities, isBlockedPhysicalEntity,
  isHomeAssistantPreDispatchError, isPrivateIpAddress, isPrivateIpv4, isPrivateIpv6, resolveAndVerifyLanHost,
  sanitizeServiceData, validateHaAutomationDraft, validateLanHaUrl, type HaRegistryMetadata, type RawHaState,
};

const HA_VAULT_KEY = "kulo-home-assistant-token";
const CONFIG_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const isOk = (status: number) => status >= 200 && status < 300;
const pos = (n: number) => (n > 0 ? n : undefined);

export const DEFAULT_HA_ANNOUNCE_CONFIG: HomeAssistantAnnounceConfig = {
  enabled: true, useKuloVoiceTts: true, onlyWhenHome: true,
  overrideQuietForCritical: true, quietHours: { start: "23:00", end: "08:00" }, minUrgency: "high",
};

export function normalizeHaAnnounceConfig(raw?: Partial<HomeAssistantAnnounceConfig>, hubSchedule = false): HomeAssistantAnnounceConfig {
  const hhmm = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  // Only an explicitly configured speaker schedule can further limit the Hub policy.
  const quietHours = raw?.quietHours && hhmm.test(raw.quietHours.start) && hhmm.test(raw.quietHours.end)
    ? { start: raw.quietHours.start, end: raw.quietHours.end }
    : !hubSchedule && raw?.quietHours === undefined ? DEFAULT_HA_ANNOUNCE_CONFIG.quietHours : undefined;
  return compact({
    enabled: raw?.enabled !== false,
    defaultSpeakerEntityId: typeof raw?.defaultSpeakerEntityId === "string" && raw.defaultSpeakerEntityId.includes(".") ? raw.defaultSpeakerEntityId.trim() : undefined,
    useKuloVoiceTts: raw?.useKuloVoiceTts !== false, onlyWhenHome: raw?.onlyWhenHome !== false,
    overrideQuietForCritical: raw?.overrideQuietForCritical !== false, quietHours,
    minUrgency: raw?.minUrgency === "normal" ? ("normal" as const) : ("high" as const),
  });
}

export interface HomeAssistantPersistedConfig {
  enabled: boolean; baseUrl?: string; bindingId?: string; sentinel?: HomeAssistantSentinelConfig; announce?: HomeAssistantAnnounceConfig;
}
export interface HomeAssistantServiceHost {
  vault?: LocalConnectionVault; ledger?: AssistantLedger; stateDir?: string; lanAudioRelay?: HaLanAudioRelay;
  persistedConfig(): Promise<HomeAssistantPersistedConfig>;
  saveConfig(next: HomeAssistantPersistedConfig): Promise<void>;
  rememberToken?: (token: string) => void;
  actionBinding?: () => Promise<AssistantPendingActionBinding | undefined>;
  onStatusChanged?: () => Promise<void>;
  canAnnounce?: () => Promise<boolean>;
  prepareDeviceAlert?: PrepareDeviceAlert;
  redact(text: string): string;
  onAlertEvent?: (event: RawConnectorEvent) => void;
  onSituationResolved?: (situationKey: string) => void;
  synthesizeTts?: (text: string) => Promise<{ bytes: Buffer; mimeType: "audio/mpeg" | "audio/wav" } | undefined>;
  lanHttpEndpoint?: () => { lanReachable: boolean; port: number } | undefined;
  completeVisionJson?: (input: { systemPrompt: string; userText: string; imageBase64: string; mimeType: HaImageMime; signal?: AbortSignal }) => Promise<string>;
  commandRunner?: HaCommandRunner;
  dnsLookup?: (hostname: string) => Promise<{ address: string; family: number }>;
  now?: () => number;
  sentinelOptions?: { warmupMs?: number; sweepIntervalMs?: number; offlineAggregateWindowMs?: number };
}

const sanitizeAnnounceText = (raw: string, redact: (s: string) => string) =>
  redact(raw).replace(/```[\s\S]*?```/g, " ").replace(/`([^`]+)`/g, "$1").replace(/https?:\/\/\S+/gi, "")
    .replace(/[*_~#>|[\]()]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
function isWithinQuietHours(nowTs: number, quiet?: { start: string; end: string }): boolean {
  if (!quiet) return false;
  const start = Number(quiet.start.slice(0, 2)) * 60 + Number(quiet.start.slice(3, 5));
  const end = Number(quiet.end.slice(0, 2)) * 60 + Number(quiet.end.slice(3, 5));
  const dt = new Date(nowTs);
  const cur = dt.getHours() * 60 + dt.getMinutes();
  return start !== end && (start < end ? cur >= start && cur < end : cur >= start || cur < end);
}
const preDispatchError = (msg: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(msg), { preDispatch: true, ...extra });
const assertConfigId = (raw: string, pre = false, msg = "自动化配置 ID 无效。") => {
  const clean = raw.trim();
  if (!CONFIG_ID_RE.test(clean)) throw pre ? preDispatchError(msg) : new Error(msg);
  return clean;
};

interface PendingWs { resolve: (v: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }

class AnnouncementSilenced extends Error {
  readonly preDispatch = true;
  readonly code = "quiet_hours";
  constructor() { super("处于免打扰时段或无法确认设置，未发送提醒。"); }
}

export class HomeAssistantService {
  readonly #host: HomeAssistantServiceHost;
  readonly #configQueue = new SerialQueue();
  #generation = 0;
  readonly #sentinel: HomeAssistantSentinel | null;
  readonly #registry: HaRegistryMetadata = { areas: new Map(), devices: new Map(), entities: new Map() };
  readonly #wsPending = new Map<number, PendingWs>();
  readonly #announceBySit = new Map<string, number>();
  #entities = new Map<string, HomeAssistantEntityView>();
  #sync = { total: 0, filtered: 0, mcp: false, at: undefined as number | undefined, err: undefined as string | undefined };
  #ws: WebSocket | null = null;
  #wsConnected = false;
  #wsDisconnectedAt: number | undefined;
  #wsNextId = 1;
  #wsGen = 0;
  #reconnectTimer: NodeJS.Timeout | null = null;
  #closed = false;

  constructor(host: HomeAssistantServiceHost) {
    this.#host = host;
    this.#sentinel = host.stateDir
      ? new HomeAssistantSentinel({
          stateDir: host.stateDir, ledger: host.ledger,
          getConfig: async () => {
            const config = await this.#host.persistedConfig();
            return normalizeHaSentinelConfig(config.enabled ? config.sentinel : undefined);
          },
          listEntities: () => [...this.#entities.values()], isStale: () => this.isStale(), isWsConnected: () => this.#wsConnected,
          fetchCameraSnapshot: (id, sig) => this.fetchCameraSnapshot(id, sig), completeVisionJson: host.completeVisionJson,
          onEvent: (ev) => host.onAlertEvent?.(ev), onSituationResolved: (k) => host.onSituationResolved?.(k),
          now: host.now, ...(host.sentinelOptions ?? {}),
        })
      : null;
  }

  get sentinel(): HomeAssistantSentinel | null { return this.#sentinel; }
  #now() { return this.#host.now?.() ?? Date.now(); }
  #announceConfig(raw?: Partial<HomeAssistantAnnounceConfig>) {
    return normalizeHaAnnounceConfig(raw, !!this.#host.prepareDeviceAlert);
  }
  async #readToken(cfg: HomeAssistantPersistedConfig): Promise<string | undefined> {
    if (!cfg.baseUrl) return;
    try {
      const saved = await this.#host.vault?.get(HA_VAULT_KEY);
      if (saved?.origin && saved.origin !== URL.parse(cfg.baseUrl)?.origin) return;
      if (cfg.bindingId && saved?.bindingId !== cfg.bindingId) return;
      return readNonEmptyString(saved?.token);
    } catch { return undefined; }
  }
  async #statusChanged() {
    if (this.#closed) return;
    try { await this.#host.onStatusChanged?.(); }
    catch { console.warn("[HomeAssistant] Failed to refresh connection status."); }
  }
  async #lanReq(baseUrl: URL, reqPath: string, opts: Omit<HaLanRequestOptions, "dnsLookup"> = {}) {
    const res = await directLanRequestRaw(baseUrl, reqPath, { ...opts, dnsLookup: this.#host.dnsLookup });
    return { status: res.status, body: res.buffer.toString("utf8") };
  }
  isStale(): boolean { return this.#staleReason() !== undefined; }
  #staleReason(): string | undefined {
    if (this.#sync.err) return this.#sync.err;
    if (this.#sync.at === undefined) return "尚未完成首次同步";
    if (!this.#wsConnected && this.#wsDisconnectedAt !== undefined && this.#now() - this.#wsDisconnectedAt >= 60_000) return "实时连接已断开超过 60 秒";
    return undefined;
  }
  async #bootActive(): Promise<void> {
    await this.syncNow().catch(() => {});
    this.#connectShadowWs();
    await this.#sentinel?.start();
  }
  async start(): Promise<void> {
    const cfg = await this.#host.persistedConfig();
    if (cfg.enabled && cfg.baseUrl) await this.#bootActive();
  }
  #clearState(): void {
    this.#entities.clear();
    this.#registry.areas.clear();
    this.#registry.devices.clear();
    this.#registry.entities.clear();
    this.#sync = { total: 0, filtered: 0, mcp: false, at: undefined, err: undefined };
    this.#wsDisconnectedAt = undefined;
  }

  async actionBinding() {
    const binding = await this.#host.actionBinding?.();
    if (!binding?.connectionId || !binding.connectionRevision || !binding.envId || !binding.sourceVersion || this.#closed) {
      throw preDispatchError("Home Assistant 连接不可用，请检查连接后重新确认。");
    }
    return binding;
  }
  // Serialize confirmed writes with reconfiguration so an authorization for
  // one home can never resolve to a replacement during draft validation.
  runConfirmed(expected: AssistantPendingActionBinding, run: () => Promise<unknown>) {
    return this.#configQueue.run(async () => {
      const current = await this.actionBinding();
      if (expected.driverId !== "home-assistant" || expected.connectionId !== current.connectionId ||
          expected.connectionRevision !== current.connectionRevision || expected.envId !== current.envId ||
          expected.sourceVersion !== current.sourceVersion) throw preDispatchError("Home Assistant 连接已变更，请重新确认。");
      return run();
    });
  }

  async configure(input: {
    enabled?: boolean; baseUrl?: string; token?: string; clearToken?: boolean;
    sentinel?: Partial<HomeAssistantSentinelConfig>; announce?: Partial<HomeAssistantAnnounceConfig>;
  }): Promise<HomeAssistantSnapshot> {
    return this.#configQueue.run(() => this.#configure(input));
  }
  async #configure(input: Parameters<HomeAssistantService["configure"]>[0]): Promise<HomeAssistantSnapshot> {
    if (this.#closed) throw preDispatchError("Home Assistant 服务已停止。");
    const prev = await this.#host.persistedConfig();
    const nextBaseUrl = input.baseUrl === undefined
      ? prev.baseUrl
      : input.baseUrl.trim() ? validateLanHaUrl(input.baseUrl.trim()).toString().replace(/\/$/, "") : undefined;
    const vault = this.#host.vault;
    const token = input.clearToken ? undefined : input.token?.trim();
    const changedOrigin = URL.parse(prev.baseUrl ?? "")?.origin !== URL.parse(nextBaseUrl ?? "")?.origin;
    const changing = Boolean(input.clearToken || token);
    if (token && !nextBaseUrl) throw new KuloHttpError(400, "ha_invalid_url", "请先填写 Home Assistant 地址。");
    if (changing && !vault) throw new KuloHttpError(503, "connection_vault_unavailable", "本地凭据库不可用。");
    const before = changing || changedOrigin ? await vault?.get(HA_VAULT_KEY) : undefined;
    if (changedOrigin && before?.token && !changing) {
      throw new KuloHttpError(409, "ha_token_required", "更换 Home Assistant 地址时，请重新输入或清除令牌。");
    }
    // Older records contained only the token. A new credential is scoped to
    // its origin in the vault and has a non-secret generation in AssistantDoc.
    const bindingId = changing ? randomUUID() : prev.bindingId;
    const nextEnabled = input.enabled ?? prev.enabled;
    if (input.clearToken) await vault!.delete(HA_VAULT_KEY);
    else if (token) {
      this.#host.rememberToken?.(token);
      await vault!.set(HA_VAULT_KEY, { token, origin: new URL(nextBaseUrl!).origin, bindingId: bindingId! });
    }
    try {
      await this.#host.saveConfig(compact({
        enabled: nextEnabled, baseUrl: nextBaseUrl, bindingId,
        sentinel: input.sentinel ? normalizeHaSentinelConfig({ ...normalizeHaSentinelConfig(prev.sentinel), ...input.sentinel }) : prev.sentinel,
        announce: input.announce ? this.#announceConfig({ ...this.#announceConfig(prev.announce), ...input.announce }) : prev.announce,
      }));
    } catch (error) {
      if (changing) await (before ? vault!.set(HA_VAULT_KEY, before) : vault!.delete(HA_VAULT_KEY));
      throw error;
    }
    if (input.enabled !== undefined || input.baseUrl !== undefined || input.token !== undefined || input.clearToken === true) {
      this.#generation++;
      this.#disconnectShadowWs();
      this.#clearState();
      if (nextEnabled && nextBaseUrl) await this.#bootActive();
      else await this.#statusChanged();
    }
    return this.status();
  }

  async #requireConnection(): Promise<{ baseUrl: URL; token: string }> {
    const cfg = await this.#host.persistedConfig();
    if (!cfg.enabled || !cfg.baseUrl) throw preDispatchError("Home Assistant 未启用或未配置地址。");
    const token = await this.#readToken(cfg);
    if (!token) throw preDispatchError("缺少 Home Assistant 访问令牌。");
    try { return { baseUrl: validateLanHaUrl(cfg.baseUrl), token }; }
    catch (err) { throw preDispatchError(err instanceof Error ? err.message : "Home Assistant 地址无效。"); }
  }

  async syncNow(): Promise<{ entities: HomeAssistantEntityView[]; totalCount: number; filteredNoiseCount: number }> {
    const generation = this.#generation;
    const cfg = await this.#host.persistedConfig();
    if (!cfg.enabled || !cfg.baseUrl) throw new Error("尚未启用 Home Assistant 或配置局域网地址");
    const token = await this.#readToken(cfg);
    if (!token) {
      if (generation === this.#generation) await this.#statusChanged();
      throw new Error("尚未配置 Home Assistant 长期访问令牌");
    }
    if (generation !== this.#generation || this.#closed) throw preDispatchError("Home Assistant 连接已变更。");
    const baseUrl = validateLanHaUrl(cfg.baseUrl);
    try {
      const res = await this.#lanReq(baseUrl, "/api/states", { token, timeoutMs: 10_000 });
      if (!isOk(res.status)) throw new Error(`Home Assistant 返回 HTTP ${res.status}，请检查令牌与地址。`);
      const rawStates = JSON.parse(res.body) as RawHaState[];
      if (!Array.isArray(rawStates)) throw new Error("Home Assistant 状态数据格式无效");
      const curated = curateHomeAssistantEntities(rawStates, this.#registry);
      if (generation !== this.#generation || this.#closed) throw preDispatchError("Home Assistant 连接已变更。");
      const mcp = await this.#lanReq(baseUrl, "/api/mcp", { token, timeoutMs: 3_000 }).then((r) => r.status !== 404, () => false);
      if (generation !== this.#generation || this.#closed) throw preDispatchError("Home Assistant 连接已变更。");
      this.#entities = new Map(curated.entities.map((item) => [item.entityId, item]));
      this.#sync = { total: curated.totalCount, filtered: curated.filteredNoiseCount, mcp, at: this.#now(), err: undefined };
      return curated;
    } catch (error) {
      if (generation === this.#generation) this.#sync.err = this.#host.redact(error instanceof Error ? error.message : "无法连接 Home Assistant");
      throw error;
    } finally {
      if (generation === this.#generation) await this.#statusChanged();
    }
  }
  listEntities(filter?: { domain?: string; area?: string; query?: string; includeAttributes?: boolean }) {
    const dom = filter?.domain?.trim().toLowerCase(), area = filter?.area?.trim().toLowerCase(), q = filter?.query?.trim().toLowerCase();
    const list = [...this.#entities.values()].filter((e) =>
      (!dom || e.domain === dom)
      && (!area || (e.area?.toLowerCase().includes(area) ?? false) || e.areaId?.toLowerCase() === area)
      && (!q || e.name.toLowerCase().includes(q) || e.entityId.toLowerCase().includes(q) || (e.area?.toLowerCase().includes(q) ?? false)),
    );
    const entities = filter?.includeAttributes === false ? list.map(({ attributes: _a, ...rest }) => rest) : list, staleReason = this.#staleReason();
    return compact({ entities, totalCount: this.#sync.total, filteredNoiseCount: this.#sync.filtered, stale: staleReason !== undefined, staleReason });
  }
  async #fetchScriptConfig(slug: string): Promise<Record<string, unknown> | undefined> {
    if (!/^[a-z0-9_]{1,120}$/i.test(slug)) return undefined;
    try {
      const { baseUrl, token } = await this.#requireConnection();
      const res = await this.#lanReq(baseUrl, `/api/config/script/config/${encodeURIComponent(slug)}`, { token, timeoutMs: 6_000 });
      return isOk(res.status) ? asRecord(JSON.parse(res.body)) : undefined;
    } catch { return undefined; }
  }
  async callService(input: {
    domain: string; service: string; entityId?: string; serviceData?: Record<string, unknown>;
    triggerSource: "user_direct" | "user_confirmed_l2" | "external_untrusted";
  }): Promise<{ ok: boolean; states?: unknown }> {
    const generation = this.#generation;
    const announcements: HaServiceCallCheckInput[] = [];
    const cleanData = sanitizeServiceData(input.serviceData);
    const normEntityId = input.entityId?.trim() ? input.entityId.trim().toLowerCase() : undefined;
    await assertSafeHaServiceCallDeep({
      domain: input.domain, service: input.service, entityId: normEntityId,
      deviceClass: normEntityId ? (this.#entities.get(normEntityId) ?? this.#entities.get(input.entityId!.trim()))?.deviceClass : undefined,
      serviceData: cleanData, triggerSource: input.triggerSource,
      context: {
        entities: this.#entities, stale: this.#entities.size > 0 ? this.isStale() : false,
        fetchScriptConfig: (s) => this.#fetchScriptConfig(s), onAnnouncement: action => announcements.push(action),
      },
    });
    const { baseUrl, token } = await this.#requireConnection();
    if (this.#closed || generation !== this.#generation) throw preDispatchError("Home Assistant 连接已变更。");
    const domain = input.domain.trim().toLowerCase(), service = input.service.trim().toLowerCase();
    if (!/^[a-z0-9_]{1,40}$/.test(domain) || !/^[a-z0-9_]{1,64}$/.test(service)) throw preDispatchError("Home Assistant 服务名格式无效。");
    const beforeDispatch = announcements.length ? await this.#prepareServiceAlert(generation, announcements) : undefined;
    const res = await this.#lanReq(baseUrl, `/api/services/${domain}/${service}`, {
      method: "POST", token, body: compact({ ...(cleanData ?? {}), entity_id: normEntityId }), timeoutMs: 10_000,
      beforeDispatch,
    });
    if (!isOk(res.status)) throw new KuloHttpError(res.status, "ha_service_failed", `Home Assistant 执行失败 (HTTP ${res.status})`);
    let states: unknown;
    try {
      states = JSON.parse(res.body);
    } catch { /* ignore */ }
    void this.syncNow().catch(() => {});
    return { ok: true, states };
  }

  async fetchCameraSnapshot(cameraEntityId: string, signal?: AbortSignal): Promise<{ bytes: Buffer; mimeType: HaImageMime }> {
    const norm = cameraEntityId.trim().toLowerCase();
    if (!/^camera\.[a-z0-9_]{1,120}$/.test(norm)) throw new Error("无效的摄像头实体 ID。");
    if (!normalizeHaSentinelConfig((await this.#host.persistedConfig()).sentinel).visionCameraAllowlist.some((x) => x.trim().toLowerCase() === norm)) {
      throw new KuloHttpError(403, "ha_camera_not_authorized", `隐私保护：摄像头「${norm}」未获查看授权。`);
    }
    const { baseUrl, token } = await this.#requireConnection();
    const res = await directLanRequestRaw(baseUrl, `/api/camera_proxy/${encodeURIComponent(norm)}`, {
      token, accept: "image/jpeg,image/png,image/webp", timeoutMs: 8_000, maxBytes: 2 * 1024 * 1024, signal, dnsLookup: this.#host.dnsLookup,
    });
    if (!isOk(res.status)) throw new Error(`抓取摄像头快照失败 (HTTP ${res.status})`);
    const mimeType = sniffImageMime(res.buffer);
    if (!mimeType) throw new Error("摄像头返回的数据不是有效图片。");
    return { bytes: res.buffer, mimeType };
  }

  listAutomations(): HomeAssistantEntityView[] { return [...this.#entities.values()].filter((e) => e.domain === "automation"); }
  async getAutomationConfig(configId: string): Promise<Record<string, unknown>> {
    const cleanId = assertConfigId(configId, false, "自动化配置 ID（configId）无效，请使用 attributes.id。");
    const { baseUrl, token } = await this.#requireConnection();
    const res = await this.#lanReq(baseUrl, `/api/config/automation/config/${encodeURIComponent(cleanId)}`, { token, timeoutMs: 8_000 });
    if (!isOk(res.status)) throw new Error(`读取自动化配置失败 (HTTP ${res.status})`);
    return JSON.parse(res.body) as Record<string, unknown>;
  }
  validateAutomationDraft(rawDraft: Record<string, unknown>): Promise<ValidatedAutomationDraft> {
    return validateHaAutomationDraft(rawDraft, { entities: this.#entities, stale: this.isStale(), fetchScriptConfig: (s) => this.#fetchScriptConfig(s) });
  }

  async #mutateAutomation(
    cleanId: string, method: "POST" | "DELETE", errCode: string, errLabel: string,
    opts: {
      body?: unknown; alias?: string; recordBackup?: boolean; snapshotFirst?: boolean;
      beforeMutate?: (prev: string | undefined, prevStatus: number | undefined) => string | undefined;
    },
  ): Promise<string | undefined> {
    const { baseUrl, token } = await this.#requireConnection();
    const ep = `/api/config/automation/config/${encodeURIComponent(cleanId)}`;
    const prevRes = opts.snapshotFirst
      ? await this.#lanReq(baseUrl, ep, { token, timeoutMs: 5_000 }).then(
          (r) => ({ status: r.status, body: isOk(r.status) ? r.body : undefined }),
          () => ({ status: undefined, body: undefined }),
        )
      : { status: undefined, body: undefined };
    const prev = prevRes.body;
    const resolvedAlias = opts.beforeMutate ? (opts.beforeMutate(prev, prevRes.status) ?? opts.alias) : opts.alias;
    const res = await this.#lanReq(baseUrl, ep, { method, token, body: opts.body, timeoutMs: 10_000 });
    if (!isOk(res.status)) throw new KuloHttpError(res.status, errCode, `${errLabel} (HTTP ${res.status})`);
    const backup = opts.recordBackup && (method === "POST" || prev)
      ? await this.#host.ledger?.recordHaAutomationBackup(compact({
          automationId: cleanId, alias: resolvedAlias ?? cleanId, previousConfigJson: prev,
          appliedConfigJson: JSON.stringify(method === "DELETE" ? { deleted: true } : opts.body),
        }))
      : undefined;
    await this.#lanReq(baseUrl, "/api/services/automation/reload", { method: "POST", token, body: {}, timeoutMs: 8_000 }).catch(() => {});
    void this.syncNow().catch(() => {});
    return backup?.id;
  }

  async upsertAutomation(input: { configId: string; config: Record<string, unknown> }) {
    const cleanId = assertConfigId(input.configId, true);
    let validated: ValidatedAutomationDraft;
    try { validated = await this.validateAutomationDraft(input.config); }
    catch (err) { throw preDispatchError(err instanceof Error ? err.message : "自动化草稿校验失败。", { code: (err as { code?: string })?.code }); }
    const backupId = await this.#mutateAutomation(cleanId, "POST", "ha_automation_upsert_failed", "写入 Home Assistant 自动化失败", {
      body: { id: cleanId, ...validated.normalized }, alias: validated.alias, recordBackup: true, snapshotFirst: true,
    });
    return compact({ ok: true, configId: cleanId, alias: validated.alias, backupId });
  }

  async deleteAutomation(configId: string) {
    const securityRe = /(?:alarm|security|smoke|gas|leak|门锁|安防|烟雾|燃气|漏水)/i;
    const cleanId = assertConfigId(configId, true);
    const matched = this.listAutomations().find((a) => a.configId === cleanId);
    if (matched && !matched.editable) throw preDispatchError(`自动化「${matched.name}」为只读 YAML 配置，无法删除。`);
    if (securityRe.test(`${cleanId} ${matched?.name ?? ""} ${matched?.entityId ?? ""}`)) {
      throw preDispatchError(`物理安防红线：禁止删除安防类自动化「${matched?.name ?? cleanId}」。`, { code: "ha_physical_security_blocked", status: 403 });
    }
    const backupId = await this.#mutateAutomation(cleanId, "DELETE", "ha_automation_delete_failed", "删除 Home Assistant 自动化失败", {
      alias: matched?.name ?? cleanId, recordBackup: true, snapshotFirst: true,
      beforeMutate: (prev, prevStatus) => {
        if (!prev) {
          if (prevStatus === 404 && !matched) {
            throw preDispatchError(`自动化「${cleanId}」不存在或为只读 YAML 配置，无法删除。`, { status: 404 });
          }
          throw preDispatchError(`无法读取自动化「${matched?.name ?? cleanId}」的实时配置，已取消删除以防误删只读或安防自动化。`);
        }
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(prev) as Record<string, unknown>; }
        catch { throw preDispatchError(`自动化「${matched?.name ?? cleanId}」配置格式异常，无法核验安防红线。`); }
        if (!asRecord(parsed)) throw preDispatchError(`自动化「${matched?.name ?? cleanId}」配置格式异常，无法核验安防红线。`);
        const liveAlias = typeof parsed.alias === "string" ? parsed.alias.trim() : "";
        if (parsed.editable === false) {
          throw preDispatchError(`自动化「${liveAlias || matched?.name || cleanId}」为只读 YAML 配置，无法删除。`);
        }
        if (securityRe.test(`${cleanId} ${liveAlias} ${matched?.name ?? ""} ${matched?.entityId ?? ""}`)) {
          throw preDispatchError(`物理安防红线：禁止删除安防类自动化「${liveAlias || matched?.name || cleanId}」。`, { code: "ha_physical_security_blocked", status: 403 });
        }
        return liveAlias || undefined;
      },
    });
    return compact({ ok: true, configId: cleanId, backupId });
  }

  async restoreAutomationBackup(options: { backupId?: string; configId?: string } = {}): Promise<{
    ok: boolean; restoredAction: "reverted" | "deleted_new"; configId: string; alias: string;
  }> {
    if (!this.#host.ledger) throw new Error("本地备份账本不可用。");
    const backup = await this.#host.ledger.getHaAutomationBackup({ backupId: options.backupId, automationId: options.configId });
    if (!backup) throw new Error("没有可撤销的自动化配置记录。");
    const isDelete = !backup.previousConfigJson;
    await this.#mutateAutomation(
      backup.automationId, isDelete ? "DELETE" : "POST", "ha_automation_restore_failed",
      isDelete ? "撤销新建自动化失败" : "恢复旧自动化配置失败", { body: isDelete ? undefined : JSON.parse(backup.previousConfigJson!) },
    );
    return { ok: true, restoredAction: isDelete ? "deleted_new" : "reverted", configId: backup.automationId, alias: backup.alias };
  }

  async getHistory(input: { entityIds: string[]; hours?: number }) {
    const ids = [...new Set(input.entityIds.map((s) => s.trim()).filter((s) => /^[a-z0-9_]+\.[a-z0-9_]+$/i.test(s)))].slice(0, 5);
    if (!ids.length) throw new Error("请提供 1 至 5 个有效的实体 ID。");
    const hours = Math.max(1, Math.min(168, Number.isFinite(input.hours) ? Math.round(input.hours!) : 24));
    const since = new Date(this.#now() - hours * 3_600_000).toISOString();
    const { baseUrl, token } = await this.#requireConnection();
    const q = `/api/history/period/${encodeURIComponent(since)}?filter_entity_id=${encodeURIComponent(ids.join(","))}&minimal_response&no_attributes`;
    const res = await this.#lanReq(baseUrl, q, { token, timeoutMs: 12_000, maxBytes: 512 * 1024 });
    if (!isOk(res.status)) throw new Error(`读取历史记录失败 (HTTP ${res.status})`);
    const raw = JSON.parse(res.body) as unknown;
    const series = Array.isArray(raw)
      ? raw.filter((g): g is unknown[] => Array.isArray(g) && g.length > 0).map((group) => ({
          entityId: typeof asRecord(group[0])?.entity_id === "string" ? (asRecord(group[0])!.entity_id as string) : "unknown",
          samples: group.slice(-40).map((row) => {
            const r = asRecord(row);
            return { state: String(r?.state ?? ""), at: String(r?.last_changed ?? r?.last_updated ?? "") };
          }),
        }))
      : [];
    return { since, series };
  }

  async getTraces(configId: string): Promise<{ configId: string; traces: unknown[] }> {
    const cleanId = assertConfigId(configId);
    if (!this.#wsConnected) throw new Error("Home Assistant WebSocket 未连接，无法读取执行轨迹。");
    const list = await this.sendWsCommand("trace/list", { domain: "automation", item_id: cleanId }, 8_000), traces: unknown[] = [];
    for (const item of Array.isArray(list) ? list.slice(0, 5) : []) {
      const rec = asRecord(item), runId = typeof rec?.run_id === "string" ? rec.run_id : undefined;
      if (!runId) continue;
      const detail = await this.sendWsCommand("trace/get", { domain: "automation", item_id: cleanId, run_id: runId }, 6_000).then(asRecord, () => undefined);
      traces.push(compact({
        runId, timestamp: rec!.timestamp, state: rec!.state, scriptExecution: detail ? rec!.script_execution : undefined,
        error: detail ? detail.error ?? rec!.error : rec!.error, trigger: detail ? rec!.trigger : undefined,
      }));
    }
    return { configId: cleanId, traces };
  }
  #listSpeakers() {
    return [...this.#entities.values()].filter(
      (e) => e.domain === "media_player" || (e.domain === "text" && (SPEAKER_TEXT_PATTERN.test(e.entityId) || SPEAKER_TEXT_PATTERN.test(e.name))),
    );
  }
  async #prepareServiceAlert(generation: number, actions: HaServiceCallCheckInput[]) {
    const call = actions[0]!, data = call.serviceData;
    const key = call.domain.trim().toLowerCase() + "." + call.service.trim().toLowerCase();
    const targets = extractHaTargets(call.entityId, data, call.target);
    const speakers = extractHaTargets(undefined, { entity_id: data?.media_player_entity_id }).entityIds;
    const recipients = extractHaTargets(undefined, { entity_id: data?.target }).entityIds;
    const ids = speakers.length ? speakers : [...targets.entityIds, ...targets.deviceIds];
    const target = ids.length === 1 && /^[a-z0-9_.-]{1,160}$/i.test(ids[0]!) ? ids[0]! : key;
    // Never pass through URLs, raw service payloads, script parameters or credentials.
    const plain = [data?.title, data?.message, data?.text, data?.value].filter(v => typeof v === "string").join(" ");
    const text = sanitizeAnnounceText(plain, s => this.#host.redact(s)) || key;
    const auth = await this.#prepareAnnouncement(generation, { eventId: randomUUID(), target, kind: "ha_service", text });
    if (auth.smart && (actions.length > 1 || ids.length > 1 || ids.includes("all") ||
        targets.areaIds.length || targets.floorIds.length || targets.labelIds.length ||
        recipients.length > 1 || recipients.includes("all"))) throw new AnnouncementSilenced();
    return auth.beforeDispatch;
  }

  async #prepareAnnouncement(generation: number, alert: Omit<DeviceAlertInput, "createdAt" | "expiresAt">) {
    const current = () => !this.#closed && this.#generation === generation;
    const review = this.#host.prepareDeviceAlert;
    let permit: DeviceAlertPermit | undefined;
    if (!current()) throw new AnnouncementSilenced();
    if (review) {
      const createdAt = this.#now();
      try { permit = await review({ ...alert, createdAt, expiresAt: createdAt + 90_000 }); }
      catch { console.warn("[HomeAssistant] Notification policy could not be verified."); }
      if (!permit || !current()) throw new AnnouncementSilenced();
    }
    // Recheck the same grant after DNS and synthesis, and before serving each LAN audio range.
    const beforeDispatch = async () => {
      try {
        const allowed = permit ? await permit.recheck() && permit.isCurrent() : await this.#host.canAnnounce?.();
        if (allowed === true && current()) return;
      } catch { console.warn("[HomeAssistant] Notification policy could not be verified."); }
      throw new AnnouncementSilenced();
    };
    await beforeDispatch();
    return { smart: permit?.eventId !== undefined, beforeDispatch };
  }

  async announce(input: {
    text: string; speakerEntityId?: string; urgency?: "low" | "normal" | "high"; critical?: boolean; situationId?: string; force?: boolean;
  }): Promise<{ ok: boolean; skippedReason?: string; channel?: "kulo_tts_lan" | "ha_text" | "ha_tts"; speakerEntityId?: string }> {
    try { return await this.#announce(input); }
    catch (error) {
      if (error instanceof AnnouncementSilenced) return { ok: false, skippedReason: error.code };
      throw error;
    }
  }

  async #announce(input: Parameters<HomeAssistantService["announce"]>[0]): ReturnType<HomeAssistantService["announce"]> {
    const generation = this.#generation;
    const cfg = await this.#host.persistedConfig();
    if (!cfg.enabled || !cfg.baseUrl) return { ok: false, skippedReason: "ha_disabled" };
    const acfg = this.#announceConfig(cfg.announce), now = this.#now();
    if (!input.force) {
      const urgency = input.urgency ?? (input.critical ? "high" : "normal");
      for (const [id, sent] of this.#announceBySit) if (now - sent >= 300_000) this.#announceBySit.delete(id);
      const hit = ([
        [!acfg.enabled, "announce_disabled"],
        [!input.critical && acfg.minUrgency === "high" && urgency !== "high", "below_urgency_threshold"],
        [!input.critical && acfg.onlyWhenHome && !isSomeoneHome(this.#entities.values()), "nobody_home"],
        [(!input.critical || !acfg.overrideQuietForCritical) && isWithinQuietHours(now, acfg.quietHours), "quiet_hours"],
      ] as Array<[boolean, string]>).find(([c]) => c);
      if (hit) return { ok: false, skippedReason: hit[1] };
    }
    const cleanText = sanitizeAnnounceText(input.text, (s) => this.#host.redact(s));
    if (!cleanText) return { ok: false, skippedReason: "empty_text" };
    const dedupe = input.situationId && createHash("sha256").update(JSON.stringify([input.situationId, cleanText])).digest("hex");
    const speakers = this.#listSpeakers(), media = speakers.filter((s) => s.domain === "media_player"), texts = speakers.filter((s) => s.domain === "text");
    const exp = input.speakerEntityId?.trim() || acfg.defaultSpeakerEntityId;
    const chosenMedia = exp?.startsWith("media_player.")
      ? media.find((s) => s.entityId === exp) ?? { entityId: exp, domain: "media_player", name: exp, state: "idle" }
      : media.length === 1 ? media[0] : media.find((s) => /xiaoai|小爱|speaker|音箱/i.test(`${s.entityId} ${s.name}`));
    const chosenText = exp?.startsWith("text.")
      ? texts.find((s) => s.entityId === exp) ?? { entityId: exp, domain: "text", name: exp, state: "" }
      : texts.length === 1 ? texts[0] : texts.find((s) => chosenMedia?.deviceId && s.deviceId === chosenMedia.deviceId) ?? texts[0];
    if (!chosenMedia && !chosenText) return { ok: false, skippedReason: "no_speaker_found" };
    const { baseUrl, token } = await this.#requireConnection();
    const lanEp = this.#host.lanHttpEndpoint?.();
    const lanIp = acfg.useKuloVoiceTts && chosenMedia && this.#host.synthesizeTts && this.#host.lanAudioRelay && lanEp?.lanReachable && lanEp.port > 0
      ? selectPhysicalLanIpv4(cfg.baseUrl) : undefined;
    const target = exp || (lanIp && chosenMedia ? chosenMedia.entityId : chosenText?.entityId ?? chosenMedia!.entityId);
    const { smart, beforeDispatch } = await this.#prepareAnnouncement(generation, {
      eventId: input.situationId ? "situation:" + input.situationId : randomUUID(), target, kind: "ha_announce", text: cleanText,
    });
    // Smart permits already deduplicate the source event, even when two events have identical private previews.
    if (!smart && dedupe && !input.force && this.#announceBySit.has(dedupe)) return { ok: false, skippedReason: "situation_cooldown" };
    let attempted = false;
    const postOk = (speaker: string, p: string, body: Record<string, unknown>) => {
      // A smart exception is for one speaker and one POST. A network failure might still mean it played.
      if (smart && (attempted || speaker !== target)) return false;
      attempted = true;
      return this.#lanReq(baseUrl, p, { method: "POST", token, body, timeoutMs: 8_000, beforeDispatch })
        .then((r) => isOk(r.status), (error) => {
          if (error instanceof AnnouncementSilenced) throw error;
          return false;
        });
    };
    const succeed = (channel: "kulo_tts_lan" | "ha_text" | "ha_tts", speakerEntityId: string) => {
      if (dedupe) this.#announceBySit.set(dedupe, now);
      return { ok: true, channel, speakerEntityId };
    };
    if (lanIp && chosenMedia && (!smart || chosenMedia.entityId === target)) {
      try {
        const synth = await this.#host.synthesizeTts!(cleanText);
        if (synth && synth.bytes.byteLength > 0) {
          const clipId = this.#host.lanAudioRelay!.store(synth.bytes, synth.mimeType, beforeDispatch);
          if (await postOk(chosenMedia.entityId, "/api/services/media_player/play_media", {
            entity_id: chosenMedia.entityId, media_content_id: `http://${lanIp}:${lanEp!.port}/_ha-tts/${clipId}`, media_content_type: "music",
          })) return succeed("kulo_tts_lan", chosenMedia.entityId);
        }
      } catch (error) {
        if (error instanceof AnnouncementSilenced) throw error;
        // An unavailable LAN relay may fall back to the HA speaker services.
      }
    }
    type Attempt = ["ha_text" | "ha_tts", string, string, Record<string, unknown>];
    const attempts: Attempt[] = [
      ...(chosenText ? [["ha_text", chosenText.entityId, "/api/services/text/set_value", { entity_id: chosenText.entityId, value: cleanText }] as Attempt] : []),
      ...(chosenMedia ? [
        ["ha_text", chosenMedia.entityId, "/api/services/xiaomi_miot/intelligent_speaker", { entity_id: chosenMedia.entityId, text: cleanText, execute: false }] as Attempt,
        ["ha_tts", chosenMedia.entityId, "/api/services/tts/speak", { media_player_entity_id: chosenMedia.entityId, message: cleanText, cache: false }] as Attempt,
      ] : []),
    ];
    for (const [channel, speakerId, endpoint, body] of attempts) if (await postOk(speakerId, endpoint, body)) return succeed(channel, speakerId);
    return { ok: false, skippedReason: "speaker_service_failed" };
  }

  adviseMigration(configDir?: string): Promise<HomeAssistantMigrationAdvice> { return adviseHaMigration(configDir, this.#host.commandRunner); }
  deployLocalContainer(input: { confirmed: boolean; configDir?: string; installXiaomiHome?: boolean }) { return deployHaLocalContainer(input, this.#host.commandRunner); }

  async status(options: { includeMigration?: boolean } = {}): Promise<HomeAssistantSnapshot> {
    const cfg = await this.#host.persistedConfig(), token = await this.#readToken(cfg);
    const stale = cfg.enabled && Boolean(cfg.baseUrl) && Boolean(token) ? this.isStale() : false;
    return compact({
      enabled: cfg.enabled,
      connected: Boolean(cfg.enabled && cfg.baseUrl && token && !this.#sync.err && this.#sync.at !== undefined),
      baseUrl: cfg.baseUrl, hasToken: Boolean(token),
      mcpSupported: this.#sync.at !== undefined ? this.#sync.mcp : undefined,
      totalEntities: pos(this.#sync.total), curatedEntities: pos(this.#entities.size),
      filteredNoiseCount: pos(this.#sync.filtered), areaCount: pos(this.#registry.areas.size),
      automationCount: pos(this.listAutomations().length), speakerCount: pos(this.#listSpeakers().length),
      wsConnected: this.#wsConnected, stale: stale ? true : undefined, staleReason: stale ? this.#staleReason() : undefined,
      lastSyncAt: this.#sync.at, error: this.#sync.err,
      sentinel: normalizeHaSentinelConfig(cfg.sentinel), announce: this.#announceConfig(cfg.announce),
      migration: options.includeMigration ? await this.adviseMigration() : undefined,
    });
  }

  sendWsCommand(type: string, payload: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<unknown> {
    const ws = this.#ws;
    if (!ws || !this.#wsConnected || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Home Assistant WebSocket 未连接。"));
    const id = this.#wsNextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#wsPending.delete(id);
        reject(new Error(`Home Assistant WS 指令 ${type} 超时`));
      }, timeoutMs).unref();
      this.#wsPending.set(id, { resolve, reject, timer });
      try { ws.send(JSON.stringify({ id, type, ...payload })); }
      catch (err) {
        clearTimeout(timer);
        this.#wsPending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async #refreshRegistriesAndResync(): Promise<void> {
    const generation = this.#generation;
    const loadMap = <T>(raw: unknown, target: Map<string, T>, key: string, build: (r: Record<string, unknown>) => T | undefined) => {
      if (!Array.isArray(raw)) return;
      target.clear();
      for (const r of raw.map(asRecord)) {
        const k = r?.[key];
        const v = r && typeof k === "string" ? build(r) : undefined;
        if (typeof k === "string" && v !== undefined) target.set(k, v);
      }
    };
    try {
      const [areas, devices, entities] = await Promise.all(
        ["config/area_registry/list", "config/device_registry/list", "config/entity_registry/list"]
          .map((t) => this.sendWsCommand(t, {}, 8_000).catch(() => null)),
      );
      if (generation !== this.#generation || this.#closed) return;
      loadMap(areas, this.#registry.areas, "area_id", (r) => (typeof r.name === "string" ? r.name : undefined));
      loadMap(devices, this.#registry.devices, "id", (r) => compact({
        areaId: typeof r.area_id === "string" ? r.area_id : undefined,
        name: typeof r.name_by_user === "string" ? r.name_by_user : typeof r.name === "string" ? r.name : undefined,
      }));
      loadMap(entities, this.#registry.entities, "entity_id", (r) => {
        const labels = Array.isArray(r.labels) ? r.labels.filter((l): l is string => typeof l === "string").slice(0, 8) : undefined;
        return compact({
          areaId: typeof r.area_id === "string" ? r.area_id : undefined,
          deviceId: typeof r.device_id === "string" ? r.device_id : undefined,
          labels: labels?.length ? labels : undefined, disabledBy: typeof r.disabled_by === "string" ? r.disabled_by : null,
        });
      });
      await this.syncNow().catch(() => {});
    } catch { /* non-fatal */ }
  }

  #connectShadowWs(): void {
    if (this.#closed) return;
    const gen = ++this.#wsGen;
    void (async () => {
      const cfg = await this.#host.persistedConfig(), token = await this.#readToken(cfg);
      if (!cfg.enabled || !cfg.baseUrl || !token || this.#closed || gen !== this.#wsGen) return;
      let baseUrl: URL, resolved: { address: string; family: number };
      try {
        baseUrl = validateLanHaUrl(cfg.baseUrl);
        resolved = await resolveAndVerifyLanHost(baseUrl.hostname, this.#host.dnsLookup);
      } catch { return; }
      if (this.#closed || gen !== this.#wsGen) return;
      const wsUrl = `${baseUrl.protocol === "https:" ? "wss:" : "ws:"}//${baseUrl.host}${baseUrl.pathname.replace(/\/$/, "")}/api/websocket`;
      this.#disconnectShadowWs(false);
      const ws = new WebSocket(wsUrl, {
        handshakeTimeout: 8_000, maxPayload: 8 * 1024 * 1024, followRedirects: false,
        lookup: ((_h: string, _o: unknown, cb: (e: NodeJS.ErrnoException | null, a: string, f: number) => void) => cb(null, resolved.address, resolved.family)) as unknown as typeof dns.lookup,
      });
      this.#ws = ws;
      ws.on("message", (raw) => this.#onWsMessage(ws, token, raw.toString("utf8")));
      ws.on("close", () => {
        if (this.#ws !== ws) return;
        this.#ws = null;
        this.#wsConnected = false;
        this.#wsDisconnectedAt = this.#now();
        this.#rejectAllPendingWs("Home Assistant WebSocket 已断开");
        if (!this.#closed) {
          this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            this.#connectShadowWs();
          }, 15_000).unref();
        }
      });
      ws.on("error", () => {});
    })();
  }
  #onWsMessage(ws: WebSocket, token: string, raw: string): void {
    if (this.#ws !== ws) return;
    try {
      const msg = asRecord(JSON.parse(raw));
      if (!msg) return;
      if (msg.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: token }));
      else if (msg.type === "auth_ok") {
        this.#wsConnected = true;
        this.#wsDisconnectedAt = undefined;
        ws.send(JSON.stringify({ id: this.#wsNextId++, type: "subscribe_events", event_type: "state_changed" }));
        void this.#refreshRegistriesAndResync();
      } else if (msg.type === "result" && typeof msg.id === "number") {
        const p = this.#wsPending.get(msg.id);
        if (!p) return;
        this.#wsPending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.success === false) {
          const errMsg = asRecord(msg.error)?.message;
          p.reject(new Error(typeof errMsg === "string" ? errMsg : "HA WS command failed"));
        } else p.resolve(msg.result);
      } else if (msg.type === "event") {
        const data = asRecord(asRecord(msg.event)?.data) as { new_state?: RawHaState } | undefined;
        if (data?.new_state) this.#handleStateChanged(data.new_state);
      }
    } catch { /* ignore */ }
  }
  #handleStateChanged(nextState: RawHaState): void {
    const curated = curateHomeAssistantEntities([nextState], this.#registry).entities[0];
    if (!curated) return;
    const prev = this.#entities.get(curated.entityId);
    this.#entities.set(curated.entityId, curated);
    this.#sync.at = this.#now();
    if (this.#sentinel) return this.#sentinel.onEntityChanged(prev, curated);
    if (this.#host.onAlertEvent && isCriticalSafetyTransition(prev, curated)) {
      const now = this.#now();
      this.#host.onAlertEvent(buildHaEvent(
        `ha:${curated.entityId}:${now}`, curated.entityId, curated.area || "Home Assistant",
        `${curated.name} 告警`, `设备「${curated.name}」状态变为 ${curated.state}（${curated.entityId}）。`, now,
      ));
    }
  }
  #rejectAllPendingWs(reason: string): void {
    for (const [id, p] of this.#wsPending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.#wsPending.delete(id);
    }
  }
  #disconnectShadowWs(bumpGen = true): void {
    if (bumpGen) this.#wsGen++;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#rejectAllPendingWs("Home Assistant WebSocket 已关闭");
    const ws = this.#ws;
    this.#ws = null;
    this.#wsConnected = false;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close();
        else ws.terminate();
      } catch { /* ignore */ }
    }
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#generation++;
    this.#disconnectShadowWs();
    await this.#sentinel?.close();
  }
}
