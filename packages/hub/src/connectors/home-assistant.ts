import type dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import type {
  HomeAssistantAnnounceConfig, HomeAssistantEntityView, HomeAssistantMigrationAdvice,
  HomeAssistantSentinelConfig, HomeAssistantSnapshot, RawConnectorEvent,
} from "@kulo/protocol";
import type { AssistantLedger } from "../assistant-ledger.js";
import type { LocalConnectionVault } from "../connection-vault.js";
import { KuloHttpError } from "../core/errors.js";
import { asRecord, compact, readNonEmptyString } from "../core/validation.js";
import { buildAugmentedHostPath, findHostExecutable } from "../host-path.js";
import { isPrivateIpAddress, isPrivateIpv4, isPrivateIpv6 } from "../net-policy.js";
import {
  assertSafeHaServiceCall, assertSafeHaServiceCallDeep, curateHomeAssistantEntities,
  isBlockedPhysicalEntity, sanitizeServiceData, SPEAKER_TEXT_PATTERN, validateHaAutomationDraft,
  type HaRegistryMetadata, type RawHaState, type ValidatedAutomationDraft,
} from "./ha-automation.js";
import {
  directLanRequestRaw, HaLanAudioRelay, isHomeAssistantPreDispatchError, resolveAndVerifyLanHost,
  selectPhysicalLanIpv4, validateLanHaUrl, type HaLanRequestOptions,
} from "./ha-lan-audio.js";
import { HomeAssistantSentinel, isCriticalSafetyTransition, normalizeHaSentinelConfig, type HaImageMime } from "./ha-sentinel.js";

export {
  assertSafeHaServiceCall, assertSafeHaServiceCallDeep, curateHomeAssistantEntities, isBlockedPhysicalEntity,
  isHomeAssistantPreDispatchError, isPrivateIpAddress, isPrivateIpv4, isPrivateIpv6, resolveAndVerifyLanHost,
  sanitizeServiceData, validateHaAutomationDraft, validateLanHaUrl, type HaRegistryMetadata, type RawHaState,
};

const HA_VAULT_KEY = "kulo-home-assistant-token";
const DEFAULT_CONFIG_DIR = path.join(os.homedir(), ".kulo-homeassistant");
const XIAOMI_TARBALL = "https://github.com/XiaoMi/ha_xiaomi_home/archive/refs/heads/main.tar.gz";
const CONFIG_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const EXTRA_BINS = [path.join(os.homedir(), ".orbstack/bin")];
const isOk = (status: number) => status >= 200 && status < 300;
const pos = (n: number) => (n > 0 ? n : undefined);

export const DEFAULT_HA_ANNOUNCE_CONFIG: HomeAssistantAnnounceConfig = {
  enabled: true, useKuloVoiceTts: true, onlyWhenHome: true,
  overrideQuietForCritical: true, quietHours: { start: "23:00", end: "08:00" }, minUrgency: "high",
};

export function normalizeHaAnnounceConfig(raw?: Partial<HomeAssistantAnnounceConfig>): HomeAssistantAnnounceConfig {
  const hhmm = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const quietHours = raw?.quietHours && hhmm.test(raw.quietHours.start) && hhmm.test(raw.quietHours.end)
    ? { start: raw.quietHours.start, end: raw.quietHours.end }
    : raw?.quietHours === undefined ? DEFAULT_HA_ANNOUNCE_CONFIG.quietHours : undefined;
  return compact({
    enabled: raw?.enabled !== false,
    defaultSpeakerEntityId: typeof raw?.defaultSpeakerEntityId === "string" && raw.defaultSpeakerEntityId.includes(".")
      ? raw.defaultSpeakerEntityId.trim() : undefined,
    useKuloVoiceTts: raw?.useKuloVoiceTts !== false,
    onlyWhenHome: raw?.onlyWhenHome !== false,
    overrideQuietForCritical: raw?.overrideQuietForCritical !== false,
    quietHours,
    minUrgency: raw?.minUrgency === "normal" ? ("normal" as const) : ("high" as const),
  });
}

export interface HomeAssistantPersistedConfig {
  enabled: boolean; baseUrl?: string; sentinel?: HomeAssistantSentinelConfig; announce?: HomeAssistantAnnounceConfig;
}
export interface HomeAssistantServiceHost {
  vault?: LocalConnectionVault; ledger?: AssistantLedger; stateDir?: string; lanAudioRelay?: HaLanAudioRelay;
  persistedConfig(): Promise<HomeAssistantPersistedConfig>;
  saveConfig(next: HomeAssistantPersistedConfig): Promise<void>;
  redact(text: string): string;
  onAlertEvent?: (event: RawConnectorEvent) => void;
  onSituationResolved?: (situationKey: string) => void;
  synthesizeTts?: (text: string) => Promise<{ bytes: Buffer; mimeType: "audio/mpeg" | "audio/wav" } | undefined>;
  lanHttpEndpoint?: () => { lanReachable: boolean; port: number } | undefined;
  completeVisionJson?: (input: {
    systemPrompt: string; userText: string; imageBase64: string; mimeType: HaImageMime; signal?: AbortSignal;
  }) => Promise<string>;
  commandRunner?: (cmd: string, args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  dnsLookup?: (hostname: string) => Promise<{ address: string; family: number }>;
  now?: () => number;
  sentinelOptions?: { warmupMs?: number; sweepIntervalMs?: number; offlineAggregateWindowMs?: number };
}

function sniffImageMime(b: Buffer): HaImageMime | undefined {
  if (b.length < 12) return undefined;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  return b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : undefined;
}

const findBinary = (name: string) => findHostExecutable(name, { extraDirs: EXTRA_BINS });
const probePort8123 = (): Promise<boolean> => new Promise((resolve) => {
  const s = net.createConnection({ host: "127.0.0.1", port: 8123, timeout: 600 }, () => { s.destroy(); resolve(true); });
  s.on("error", () => resolve(false)).on("timeout", () => { s.destroy(); resolve(false); });
});

function defaultRunCommand(cmd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: { PATH: buildAugmentedHostPath({ extraDirs: EXTRA_BINS }), HOME: os.homedir(), TMPDIR: os.tmpdir() },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    const out: Buffer[] = [], err: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000).unref();
    child.stdout.on("data", (c: Buffer) => { if (out.length < 64) out.push(c); });
    child.stderr.on("data", (c: Buffer) => { if (err.length < 64) err.push(c); });
    child.once("error", (e) => { clearTimeout(timer); resolve({ ok: false, stdout: "", stderr: e.message }); });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

const sanitizeAnnounceText = (raw: string, redact: (s: string) => string) =>
  redact(raw).replace(/```[\s\S]*?```/g, " ").replace(/`([^`]+)`/g, "$1").replace(/https?:\/\/\S+/gi, "")
    .replace(/[*_~#>|[\]()]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);

function isWithinQuietHours(nowTs: number, quiet?: { start: string; end: string }): boolean {
  if (!quiet) return false;
  const toMin = (s: string) => { const [h, m] = s.split(":").map(Number); return (h ?? 0) * 60 + (m ?? 0); };
  const [start, end] = [toMin(quiet.start), toMin(quiet.end)];
  const dt = new Date(nowTs), cur = dt.getHours() * 60 + dt.getMinutes();
  return start !== end && (start < end ? cur >= start && cur < end : cur >= start || cur < end);
}

const preDispatchError = (msg: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(msg), { preDispatch: true, ...extra });
const assertConfigId = (raw: string, pre = false, msg = "自动化配置 ID 无效。") => {
  const clean = raw.trim();
  if (!CONFIG_ID_RE.test(clean)) throw pre ? preDispatchError(msg) : new Error(msg);
  return clean;
};

interface PendingWs { resolve: (v: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }

export class HomeAssistantService {
  readonly #host: HomeAssistantServiceHost;
  readonly #sentinel: HomeAssistantSentinel | null;
  readonly #registry: HaRegistryMetadata = { areas: new Map(), devices: new Map(), entities: new Map() };
  readonly #wsPending = new Map<number, PendingWs>();
  readonly #announceTs: number[] = [];
  readonly #announceBySit = new Map<string, number>();
  #entities = new Map<string, HomeAssistantEntityView>();
  #totalEntities = 0;
  #filteredNoiseCount = 0;
  #mcpSupported = false;
  #ws: WebSocket | null = null;
  #wsConnected = false;
  #wsDisconnectedAt: number | undefined;
  #wsNextId = 1;
  #reconnectTimer: NodeJS.Timeout | null = null;
  #lastSyncAt: number | undefined;
  #lastError: string | undefined;
  #closed = false;

  constructor(host: HomeAssistantServiceHost) {
    this.#host = host;
    this.#sentinel = host.stateDir
      ? new HomeAssistantSentinel({
          stateDir: host.stateDir, ledger: host.ledger,
          getConfig: async () => normalizeHaSentinelConfig((await this.#host.persistedConfig()).sentinel),
          listEntities: () => [...this.#entities.values()], isStale: () => this.isStale(), isWsConnected: () => this.#wsConnected,
          fetchCameraSnapshot: (id, sig) => this.fetchCameraSnapshot(id, sig), completeVisionJson: host.completeVisionJson,
          onEvent: (ev) => host.onAlertEvent?.(ev), onSituationResolved: (k) => host.onSituationResolved?.(k),
          now: host.now, ...(host.sentinelOptions ?? {}),
        })
      : null;
  }

  get sentinel(): HomeAssistantSentinel | null { return this.#sentinel; }
  #now() { return this.#host.now?.() ?? Date.now(); }
  #runCmd() { return this.#host.commandRunner ?? defaultRunCommand; }

  async #readToken(): Promise<string | undefined> {
    try { return readNonEmptyString((await this.#host.vault?.get(HA_VAULT_KEY))?.token); }
    catch { return undefined; }
  }

  async #lanReq(baseUrl: URL, reqPath: string, opts: Omit<HaLanRequestOptions, "dnsLookup"> = {}) {
    const res = await directLanRequestRaw(baseUrl, reqPath, { ...opts, dnsLookup: this.#host.dnsLookup });
    return { status: res.status, body: res.buffer.toString("utf8") };
  }

  async #snapshotAutomation(baseUrl: URL, token: string, cleanId: string): Promise<string | undefined> {
    try {
      const res = await this.#lanReq(baseUrl, `/api/config/automation/config/${encodeURIComponent(cleanId)}`, { token, timeoutMs: 5_000 });
      return isOk(res.status) ? res.body : undefined;
    } catch { return undefined; }
  }

  async #applyAutomation(
    baseUrl: URL, token: string, cleanId: string, method: "POST" | "DELETE", errCode: string, errLabel: string, body?: unknown,
  ): Promise<void> {
    const res = await this.#lanReq(baseUrl, `/api/config/automation/config/${encodeURIComponent(cleanId)}`, { method, token, body, timeoutMs: 10_000 });
    if (!isOk(res.status)) throw new KuloHttpError(res.status, errCode, `${errLabel} (HTTP ${res.status})`);
  }

  async #reloadAndSync(baseUrl: URL, token: string): Promise<void> {
    await this.#lanReq(baseUrl, "/api/services/automation/reload", { method: "POST", token, body: {}, timeoutMs: 8_000 }).catch(() => {});
    void this.syncNow().catch(() => {});
  }

  isStale(): boolean { return this.#staleReason() !== undefined; }
  #staleReason(): string | undefined {
    if (this.#lastError) return this.#lastError;
    if (this.#lastSyncAt === undefined) return "尚未完成首次同步";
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
    this.#entities.clear(); this.#registry.areas.clear(); this.#registry.devices.clear(); this.#registry.entities.clear();
    this.#totalEntities = this.#filteredNoiseCount = 0;
    this.#lastSyncAt = this.#wsDisconnectedAt = undefined;
  }

  async configure(input: {
    enabled?: boolean; baseUrl?: string; token?: string; clearToken?: boolean;
    sentinel?: Partial<HomeAssistantSentinelConfig>; announce?: Partial<HomeAssistantAnnounceConfig>;
  }): Promise<HomeAssistantSnapshot> {
    const prev = await this.#host.persistedConfig();
    const nextBaseUrl = input.baseUrl === undefined
      ? prev.baseUrl
      : input.baseUrl.trim() ? validateLanHaUrl(input.baseUrl.trim()).toString().replace(/\/$/, "") : undefined;
    if (input.clearToken) await this.#host.vault?.delete(HA_VAULT_KEY).catch(() => {});
    else if (typeof input.token === "string" && input.token.trim()) {
      if (!this.#host.vault) throw new Error("本地凭据库不可用，无法安全保存 Home Assistant 令牌。");
      await this.#host.vault.set(HA_VAULT_KEY, { token: input.token.trim() });
    }
    const nextEnabled = typeof input.enabled === "boolean" ? input.enabled : prev.enabled;
    await this.#host.saveConfig(compact({
      enabled: nextEnabled, baseUrl: nextBaseUrl,
      sentinel: input.sentinel ? normalizeHaSentinelConfig({ ...normalizeHaSentinelConfig(prev.sentinel), ...input.sentinel }) : prev.sentinel,
      announce: input.announce ? normalizeHaAnnounceConfig({ ...normalizeHaAnnounceConfig(prev.announce), ...input.announce }) : prev.announce,
    }));
    if (input.enabled !== undefined || input.baseUrl !== undefined || input.token !== undefined || input.clearToken === true) {
      this.#disconnectShadowWs();
      this.#lastError = undefined;
      if (nextEnabled && nextBaseUrl) await this.#bootActive();
      else this.#clearState();
    }
    return this.status();
  }

  async #requireConnection(): Promise<{ baseUrl: URL; token: string }> {
    const cfg = await this.#host.persistedConfig();
    if (!cfg.enabled || !cfg.baseUrl) throw preDispatchError("Home Assistant 连接未启用或尚未配置地址。");
    const token = await this.#readToken();
    if (!token) throw preDispatchError("缺少 Home Assistant 访问令牌。");
    try { return { baseUrl: validateLanHaUrl(cfg.baseUrl), token }; }
    catch (err) { throw preDispatchError(err instanceof Error ? err.message : "Home Assistant 地址无效。"); }
  }

  async syncNow(): Promise<{ entities: HomeAssistantEntityView[]; totalCount: number; filteredNoiseCount: number }> {
    const cfg = await this.#host.persistedConfig();
    if (!cfg.baseUrl) throw new Error("尚未配置 Home Assistant 局域网地址");
    const token = await this.#readToken();
    if (!token) throw new Error("尚未配置 Home Assistant 长期访问令牌（Long-Lived Access Token）");
    const baseUrl = validateLanHaUrl(cfg.baseUrl);
    try {
      const res = await this.#lanReq(baseUrl, "/api/states", { token, timeoutMs: 10_000 });
      if (!isOk(res.status)) throw new Error(`Home Assistant 返回 HTTP ${res.status}，请检查令牌与地址。`);
      const rawStates = JSON.parse(res.body) as RawHaState[];
      if (!Array.isArray(rawStates)) throw new Error("Home Assistant 状态数据格式无效");
      const curated = curateHomeAssistantEntities(rawStates, this.#registry);
      this.#entities = new Map(curated.entities.map((item) => [item.entityId, item]));
      this.#totalEntities = curated.totalCount;
      this.#filteredNoiseCount = curated.filteredNoiseCount;
      this.#lastSyncAt = this.#now();
      this.#lastError = undefined;
      this.#mcpSupported = await this.#lanReq(baseUrl, "/api/mcp", { token, timeoutMs: 3_000 }).then((r) => r.status !== 404, () => false);
      return curated;
    } catch (error) {
      this.#lastError = this.#host.redact(error instanceof Error ? error.message : "无法连接 Home Assistant");
      throw error;
    }
  }

  listEntities(filter?: { domain?: string; area?: string; query?: string; includeAttributes?: boolean }) {
    let list = [...this.#entities.values()];
    if (filter?.domain) { const d = filter.domain.trim().toLowerCase(); list = list.filter((e) => e.domain === d); }
    if (filter?.area) {
      const t = filter.area.trim().toLowerCase();
      list = list.filter((e) => (e.area?.toLowerCase().includes(t) ?? false) || e.areaId?.toLowerCase() === t);
    }
    if (filter?.query) {
      const q = filter.query.trim().toLowerCase();
      list = list.filter((e) => e.name.toLowerCase().includes(q) || e.entityId.toLowerCase().includes(q) || (e.area?.toLowerCase().includes(q) ?? false));
    }
    const entities = filter?.includeAttributes === false ? list.map(({ attributes: _a, ...rest }) => rest) : list;
    const staleReason = this.#staleReason();
    return compact({ entities, totalCount: this.#totalEntities, filteredNoiseCount: this.#filteredNoiseCount, stale: staleReason !== undefined, staleReason });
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
    const cleanData = sanitizeServiceData(input.serviceData);
    await assertSafeHaServiceCallDeep({
      domain: input.domain, service: input.service, entityId: input.entityId,
      deviceClass: input.entityId ? this.#entities.get(input.entityId)?.deviceClass : undefined,
      serviceData: cleanData, triggerSource: input.triggerSource,
      context: { entities: this.#entities, stale: this.#entities.size > 0 ? this.isStale() : false, fetchScriptConfig: (s) => this.#fetchScriptConfig(s) },
    });
    const { baseUrl, token } = await this.#requireConnection();
    const domain = input.domain.trim().toLowerCase(), service = input.service.trim().toLowerCase();
    if (!/^[a-z0-9_]{1,40}$/.test(domain) || !/^[a-z0-9_]{1,64}$/.test(service)) throw preDispatchError("Home Assistant 服务名格式无效。");
    const res = await this.#lanReq(baseUrl, `/api/services/${domain}/${service}`, {
      method: "POST", token, body: compact({ ...(cleanData ?? {}), entity_id: input.entityId }), timeoutMs: 10_000,
    });
    if (!isOk(res.status)) throw new KuloHttpError(res.status, "ha_service_failed", `Home Assistant 执行失败 (HTTP ${res.status})`);
    let states: unknown;
    try { states = JSON.parse(res.body); } catch { /* ignore */ }
    void this.syncNow().catch(() => {});
    return { ok: true, states };
  }

  async fetchCameraSnapshot(cameraEntityId: string, signal?: AbortSignal): Promise<{ bytes: Buffer; mimeType: HaImageMime }> {
    const norm = cameraEntityId.trim();
    if (!/^camera\.[a-z0-9_]{1,120}$/i.test(norm)) throw new Error("无效的摄像头实体 ID。");
    const sentinelCfg = normalizeHaSentinelConfig((await this.#host.persistedConfig()).sentinel);
    if (!sentinelCfg.visionCameraAllowlist.includes(norm)) {
      throw new KuloHttpError(403, "ha_camera_not_authorized", `隐私保护：摄像头「${norm}」未获用户查看授权，禁止抓取画面。`);
    }
    const { baseUrl, token } = await this.#requireConnection();
    const res = await directLanRequestRaw(baseUrl, `/api/camera_proxy/${encodeURIComponent(norm)}`, {
      token, accept: "image/jpeg,image/png,image/webp", timeoutMs: 8_000, maxBytes: 2 * 1024 * 1024, signal, dnsLookup: this.#host.dnsLookup,
    });
    if (!isOk(res.status)) throw new Error(`抓取摄像头快照失败 (HTTP ${res.status})`);
    const mimeType = sniffImageMime(res.buffer);
    if (!mimeType) throw new Error("摄像头返回的数据不是有效的图片格式。");
    return { bytes: res.buffer, mimeType };
  }

  listAutomations(): HomeAssistantEntityView[] { return [...this.#entities.values()].filter((e) => e.domain === "automation"); }

  async getAutomationConfig(configId: string): Promise<Record<string, unknown>> {
    const cleanId = assertConfigId(configId, false, "自动化配置 ID（configId）无效，请使用 attributes.id 而非 automation.* 实体名。");
    const { baseUrl, token } = await this.#requireConnection();
    const res = await this.#lanReq(baseUrl, `/api/config/automation/config/${encodeURIComponent(cleanId)}`, { token, timeoutMs: 8_000 });
    if (!isOk(res.status)) throw new Error(`读取自动化配置失败 (HTTP ${res.status})`);
    return JSON.parse(res.body) as Record<string, unknown>;
  }

  validateAutomationDraft(rawDraft: Record<string, unknown>): Promise<ValidatedAutomationDraft> {
    return validateHaAutomationDraft(rawDraft, {
      entities: this.#entities, stale: this.isStale(), fetchScriptConfig: (slug) => this.#fetchScriptConfig(slug),
    });
  }

  async upsertAutomation(input: { configId: string; config: Record<string, unknown> }) {
    const cleanId = assertConfigId(input.configId, true);
    let validated: ValidatedAutomationDraft;
    try { validated = await this.validateAutomationDraft(input.config); }
    catch (err) { throw preDispatchError(err instanceof Error ? err.message : "自动化草稿校验失败。", { code: (err as { code?: string })?.code }); }
    const { baseUrl, token } = await this.#requireConnection();
    const previousConfigJson = await this.#snapshotAutomation(baseUrl, token, cleanId);
    const payload = { id: cleanId, ...validated.normalized };
    await this.#applyAutomation(baseUrl, token, cleanId, "POST", "ha_automation_upsert_failed", "写入 Home Assistant 自动化失败", payload);
    const backup = await this.#host.ledger?.recordHaAutomationBackup(
      compact({ automationId: cleanId, alias: validated.alias, previousConfigJson, appliedConfigJson: JSON.stringify(payload) }),
    );
    await this.#reloadAndSync(baseUrl, token);
    return compact({ ok: true, configId: cleanId, alias: validated.alias, backupId: backup?.id });
  }

  async deleteAutomation(configId: string) {
    const cleanId = assertConfigId(configId, true);
    const matched = this.listAutomations().find((a) => a.configId === cleanId);
    if (matched && !matched.editable) throw preDispatchError(`自动化「${matched.name}」为手写 YAML 只读配置，无法通过接口删除。`);
    if (matched && /(?:alarm|security|smoke|gas|leak|门锁|安防|烟雾|燃气|漏水)/i.test(`${matched.name} ${matched.entityId}`)) {
      throw preDispatchError(`物理安防红线：禁止删除疑似安防告警类自动化「${matched.name}」。`, { code: "ha_physical_security_blocked", status: 403 });
    }
    const { baseUrl, token } = await this.#requireConnection();
    const previousConfigJson = await this.#snapshotAutomation(baseUrl, token, cleanId);
    await this.#applyAutomation(baseUrl, token, cleanId, "DELETE", "ha_automation_delete_failed", "删除 Home Assistant 自动化失败");
    const backup = previousConfigJson
      ? await this.#host.ledger?.recordHaAutomationBackup({
          automationId: cleanId, alias: matched?.name ?? cleanId, previousConfigJson, appliedConfigJson: JSON.stringify({ deleted: true }),
        })
      : undefined;
    await this.#reloadAndSync(baseUrl, token);
    return compact({ ok: true, configId: cleanId, backupId: backup?.id });
  }

  async restoreAutomationBackup(options: { backupId?: string; configId?: string } = {}): Promise<{
    ok: boolean; restoredAction: "reverted" | "deleted_new"; configId: string; alias: string;
  }> {
    if (!this.#host.ledger) throw new Error("本地备份账本不可用。");
    const backup = await this.#host.ledger.getHaAutomationBackup({ backupId: options.backupId, automationId: options.configId });
    if (!backup) throw new Error("没有可撤销的 Home Assistant 自动化配置记录。");
    const { baseUrl, token } = await this.#requireConnection();
    const isDelete = !backup.previousConfigJson;
    await this.#applyAutomation(
      baseUrl, token, backup.automationId, isDelete ? "DELETE" : "POST", "ha_automation_restore_failed",
      isDelete ? "撤销新建自动化失败" : "恢复旧自动化配置失败", isDelete ? undefined : JSON.parse(backup.previousConfigJson!),
    );
    await this.#reloadAndSync(baseUrl, token);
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
    if (!this.#wsConnected) throw new Error("当前未建立 Home Assistant WebSocket 实时连接，暂无法读取执行轨迹。");
    const list = await this.sendWsCommand("trace/list", { domain: "automation", item_id: cleanId }, 8_000);
    const traces: unknown[] = [];
    for (const item of Array.isArray(list) ? list.slice(0, 5) : []) {
      const rec = asRecord(item), runId = typeof rec?.run_id === "string" ? rec.run_id : undefined;
      if (!runId) continue;
      const detail = await this.sendWsCommand("trace/get", { domain: "automation", item_id: cleanId, run_id: runId }, 6_000).then(asRecord, () => undefined);
      traces.push(detail
        ? { runId, timestamp: rec!.timestamp, state: rec!.state, scriptExecution: rec!.script_execution, error: detail.error ?? rec!.error, trigger: rec!.trigger }
        : { runId, timestamp: rec!.timestamp, state: rec!.state, error: rec!.error });
    }
    return { configId: cleanId, traces };
  }

  #listSpeakers() {
    return [...this.#entities.values()].filter(
      (e) => e.domain === "media_player" || (e.domain === "text" && (SPEAKER_TEXT_PATTERN.test(e.entityId) || SPEAKER_TEXT_PATTERN.test(e.name))),
    );
  }
  #isSomeoneHome() {
    const people = [...this.#entities.values()].filter((e) => e.domain === "person");
    return !people.length || people.some((p) => p.state.toLowerCase() === "home");
  }

  async announce(input: {
    text: string; speakerEntityId?: string; urgency?: "low" | "normal" | "high";
    critical?: boolean; situationId?: string; force?: boolean;
  }): Promise<{ ok: boolean; skippedReason?: string; channel?: "kulo_tts_lan" | "ha_text" | "ha_tts"; speakerEntityId?: string }> {
    const cfg = await this.#host.persistedConfig();
    if (!cfg.enabled || !cfg.baseUrl) return { ok: false, skippedReason: "ha_disabled" };
    const acfg = normalizeHaAnnounceConfig(cfg.announce), now = this.#now();
    if (!input.force) {
      if (!acfg.enabled) return { ok: false, skippedReason: "announce_disabled" };
      const urgency = input.urgency ?? (input.critical ? "high" : "normal");
      if (!input.critical && acfg.minUrgency === "high" && urgency !== "high") return { ok: false, skippedReason: "below_urgency_threshold" };
      if (!input.critical && acfg.onlyWhenHome && !this.#isSomeoneHome()) return { ok: false, skippedReason: "nobody_home" };
      if ((!input.critical || !acfg.overrideQuietForCritical) && isWithinQuietHours(now, acfg.quietHours)) return { ok: false, skippedReason: "quiet_hours" };
      const last = input.situationId ? this.#announceBySit.get(input.situationId) : undefined;
      if (last && now - last < 300_000) return { ok: false, skippedReason: "situation_cooldown" };
      while (this.#announceTs.length && now - this.#announceTs[0]! >= 60_000) this.#announceTs.shift();
      if (this.#announceTs.length >= 2) return { ok: false, skippedReason: "rate_limited" };
    }
    const cleanText = sanitizeAnnounceText(input.text, (s) => this.#host.redact(s));
    if (!cleanText) return { ok: false, skippedReason: "empty_text" };

    const speakers = this.#listSpeakers();
    const mediaPlayers = speakers.filter((s) => s.domain === "media_player");
    const textSpeakers = speakers.filter((s) => s.domain === "text");
    const explicitId = input.speakerEntityId?.trim() || acfg.defaultSpeakerEntityId;
    const chosenMedia = explicitId?.startsWith("media_player.")
      ? mediaPlayers.find((s) => s.entityId === explicitId) ?? { entityId: explicitId, domain: "media_player", name: explicitId, state: "idle" }
      : mediaPlayers.length === 1 ? mediaPlayers[0] : mediaPlayers.find((s) => /xiaoai|小爱|speaker|音箱/i.test(`${s.entityId} ${s.name}`));
    const chosenText = explicitId?.startsWith("text.")
      ? textSpeakers.find((s) => s.entityId === explicitId) ?? { entityId: explicitId, domain: "text", name: explicitId, state: "" }
      : textSpeakers.length === 1 ? textSpeakers[0] : textSpeakers.find((s) => chosenMedia?.deviceId && s.deviceId === chosenMedia.deviceId) ?? textSpeakers[0];
    if (!chosenMedia && !chosenText) return { ok: false, skippedReason: "no_speaker_found" };

    const { baseUrl, token } = await this.#requireConnection();
    const postOk = (p: string, body: Record<string, unknown>) =>
      this.#lanReq(baseUrl, p, { method: "POST", token, body, timeoutMs: 8_000 }).then((r) => isOk(r.status), () => false);
    const succeed = (channel: "kulo_tts_lan" | "ha_text" | "ha_tts", speakerEntityId: string) => {
      this.#announceTs.push(now);
      if (input.situationId) this.#announceBySit.set(input.situationId, now);
      return { ok: true, channel, speakerEntityId };
    };

    const lanEp = this.#host.lanHttpEndpoint?.();
    const lanIp = acfg.useKuloVoiceTts && chosenMedia && this.#host.synthesizeTts && this.#host.lanAudioRelay && lanEp?.lanReachable && lanEp.port > 0
      ? selectPhysicalLanIpv4(cfg.baseUrl) : undefined;
    if (lanIp && chosenMedia) {
      try {
        const synth = await this.#host.synthesizeTts!(cleanText);
        if (synth && synth.bytes.byteLength > 0) {
          const clipId = this.#host.lanAudioRelay!.store(synth.bytes, synth.mimeType);
          if (await postOk("/api/services/media_player/play_media", {
            entity_id: chosenMedia.entityId, media_content_id: `http://${lanIp}:${lanEp!.port}/_ha-tts/${clipId}`, media_content_type: "music",
          })) return succeed("kulo_tts_lan", chosenMedia.entityId);
        }
      } catch { /* fallback to native HA playback */ }
    }
    type Attempt = ["ha_text" | "ha_tts", string, string, Record<string, unknown>];
    const attempts: Attempt[] = [
      ...(chosenText ? [["ha_text", chosenText.entityId, "/api/services/text/set_value", { entity_id: chosenText.entityId, value: cleanText }] as Attempt] : []),
      ...(chosenMedia ? [
        ["ha_text", chosenMedia.entityId, "/api/services/xiaomi_miot/intelligent_speaker", { entity_id: chosenMedia.entityId, text: cleanText, execute: false }] as Attempt,
        ["ha_tts", chosenMedia.entityId, "/api/services/tts/speak", { media_player_entity_id: chosenMedia.entityId, message: cleanText, cache: false }] as Attempt,
      ] : []),
    ];
    for (const [channel, speakerId, endpoint, body] of attempts) if (await postOk(endpoint, body)) return succeed(channel, speakerId);
    return { ok: false, skippedReason: "speaker_service_failed" };
  }

  async adviseMigration(configDir: string = DEFAULT_CONFIG_DIR): Promise<HomeAssistantMigrationAdvice> {
    const [orbExe, dockerExe] = [findBinary("orb"), findBinary("docker")];
    const containerRunning = dockerExe
      ? (await this.#runCmd()(dockerExe, ["ps", "--filter", "name=^/homeassistant$", "--format", "{{.Names}}"])).stdout.includes("homeassistant")
      : false;
    const port8123Reachable = await probePort8123();
    const xiaomiHomeInstalled = fs.existsSync(path.join(configDir, "custom_components", "xiaomi_home", "manifest.json"));
    const steps = [
      !orbExe && !dockerExe
        ? "1. 安装轻量容器引擎 OrbStack（macOS 首选：`brew install --cask orbstack`）并启动。"
        : !containerRunning && !port8123Reachable
          ? "1. 在 Kulo 一键拉起本机 Home Assistant（自动预装小米官方无损集成 `XiaoMi/ha_xiaomi_home`，数据落在 ~/.kulo-homeassistant）。"
          : "1. 已检测到本机 Home Assistant 服务就绪（http://127.0.0.1:8123）。",
      xiaomiHomeInstalled
        ? "2. 已预装小米官方无损集成 `XiaoMi/ha_xiaomi_home`，打开 http://127.0.0.1:8123 建号后在「添加集成」中直接搜索「Xiaomi Home」扫码登录米家（原米家 App 与自动化 100% 保留）。"
        : "2. 在 Home Assistant 安装小米官方无损集成 `XiaoMi/ha_xiaomi_home` 并扫码登录米家账号（原米家 App 与自动化 100% 保留不受影响）。",
      "3. 在 Home Assistant 个人资料 → 安全页生成长期访问令牌，粘贴到 Kulo 设置弹窗即可完成局域网连接。",
    ];
    return { dockerAvailable: Boolean(dockerExe), orbStackAvailable: Boolean(orbExe), containerRunning, port8123Reachable, xiaomiHomeInstalled, configDir, steps };
  }

  async #preinstallXiaomiHome(configDir: string): Promise<boolean> {
    const targetDir = path.join(configDir, "custom_components", "xiaomi_home");
    if (fs.existsSync(path.join(targetDir, "manifest.json"))) return true;
    const [curlExe, tarExe] = [findBinary("curl"), findBinary("tar")];
    if (!curlExe || !tarExe) return false;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-ha-xiaomi-")), tarPath = path.join(tmpDir, "xiaomi_home.tar.gz");
    try {
      const dl = await this.#runCmd()(curlExe, ["-fsSL", "--max-time", "30", "--max-filesize", "20971520", "-o", tarPath, XIAOMI_TARBALL]);
      if (!dl.ok || !fs.existsSync(tarPath)) return false;
      const extractDir = path.join(tmpDir, "extracted");
      fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
      if (!(await this.#runCmd()(tarExe, ["-xzf", tarPath, "-C", extractDir])).ok) return false;
      const top = fs.readdirSync(extractDir).find((e) => fs.existsSync(path.join(extractDir, e, "custom_components", "xiaomi_home", "manifest.json")));
      if (!top) return false;
      fs.mkdirSync(path.dirname(targetDir), { recursive: true, mode: 0o700 });
      fs.cpSync(path.join(extractDir, top, "custom_components", "xiaomi_home"), targetDir, { recursive: true });
      return fs.existsSync(path.join(targetDir, "manifest.json"));
    } catch { return false; }
    finally { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }

  async deployLocalContainer(input: { confirmed: boolean; configDir?: string; installXiaomiHome?: boolean }) {
    const configDir = input.configDir ? path.resolve(input.configDir) : DEFAULT_CONFIG_DIR;
    const advice = await this.adviseMigration(configDir);
    if (!input.confirmed) return { requiresConfirmation: true, advice };
    const dockerExe = findBinary("docker");
    if (!dockerExe) throw new Error("未检测到 docker / OrbStack CLI，请先安装并启动 OrbStack（brew install --cask orbstack）。");
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const xiaomiHomeInstalled = (advice.xiaomiHomeInstalled ?? false)
      || (input.installXiaomiHome !== false && await this.#preinstallXiaomiHome(configDir).catch(() => false));
    if (!advice.containerRunning && !(await this.#runCmd()(dockerExe, ["start", "homeassistant"])).ok) {
      const created = await this.#runCmd()(dockerExe, [
        "run", "-d", "--name", "homeassistant", "--restart=unless-stopped",
        "-e", `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"}`,
        "-v", `${configDir}:/config`, "-p", "127.0.0.1:8123:8123", "ghcr.io/home-assistant/home-assistant:stable",
      ]);
      if (!created.ok) throw new Error(`启动 Home Assistant 容器失败：${created.stderr.slice(0, 300)}`);
    }
    return { advice: await this.adviseMigration(configDir), started: true, xiaomiHomeInstalled, url: "http://127.0.0.1:8123" };
  }

  async status(options: { includeMigration?: boolean } = {}): Promise<HomeAssistantSnapshot> {
    const [cfg, token] = await Promise.all([this.#host.persistedConfig(), this.#readToken()]);
    const stale = cfg.enabled && Boolean(cfg.baseUrl) && Boolean(token) ? this.isStale() : false;
    return compact({
      enabled: cfg.enabled,
      connected: Boolean(cfg.enabled && cfg.baseUrl && token && !this.#lastError && this.#lastSyncAt !== undefined),
      baseUrl: cfg.baseUrl, hasToken: Boolean(token),
      mcpSupported: this.#lastSyncAt !== undefined ? this.#mcpSupported : undefined,
      totalEntities: pos(this.#totalEntities), curatedEntities: pos(this.#entities.size),
      filteredNoiseCount: pos(this.#filteredNoiseCount), areaCount: pos(this.#registry.areas.size),
      automationCount: pos(this.listAutomations().length), speakerCount: pos(this.#listSpeakers().length),
      wsConnected: this.#wsConnected,
      stale: stale ? true : undefined, staleReason: stale ? this.#staleReason() : undefined,
      lastSyncAt: this.#lastSyncAt, error: this.#lastError,
      sentinel: normalizeHaSentinelConfig(cfg.sentinel), announce: normalizeHaAnnounceConfig(cfg.announce),
      migration: options.includeMigration ? await this.adviseMigration() : undefined,
    });
  }

  sendWsCommand(type: string, payload: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<unknown> {
    const ws = this.#ws;
    if (!ws || !this.#wsConnected || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Home Assistant WebSocket 未连接。"));
    const id = this.#wsNextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#wsPending.delete(id); reject(new Error(`Home Assistant WS 指令 ${type} 超时`)); }, timeoutMs).unref();
      this.#wsPending.set(id, { resolve, reject, timer });
      try { ws.send(JSON.stringify({ id, type, ...payload })); }
      catch (err) { clearTimeout(timer); this.#wsPending.delete(id); reject(err instanceof Error ? err : new Error(String(err))); }
    });
  }

  async #refreshRegistriesAndResync(): Promise<void> {
    try {
      const [areas, devices, entities] = await Promise.all(
        ["config/area_registry/list", "config/device_registry/list", "config/entity_registry/list"]
          .map((t) => this.sendWsCommand(t, {}, 8_000).catch(() => null)),
      );
      if (Array.isArray(areas)) {
        this.#registry.areas.clear();
        for (const r of areas.map(asRecord)) if (typeof r?.area_id === "string" && typeof r.name === "string") this.#registry.areas.set(r.area_id, r.name);
      }
      if (Array.isArray(devices)) {
        this.#registry.devices.clear();
        for (const r of devices.map(asRecord)) if (typeof r?.id === "string") {
          this.#registry.devices.set(r.id, compact({
            areaId: typeof r.area_id === "string" ? r.area_id : undefined,
            name: typeof r.name_by_user === "string" ? r.name_by_user : typeof r.name === "string" ? r.name : undefined,
          }));
        }
      }
      if (Array.isArray(entities)) {
        this.#registry.entities.clear();
        for (const r of entities.map(asRecord)) if (typeof r?.entity_id === "string") {
          const labels = Array.isArray(r.labels) ? r.labels.filter((l): l is string => typeof l === "string").slice(0, 8) : undefined;
          this.#registry.entities.set(r.entity_id, compact({
            areaId: typeof r.area_id === "string" ? r.area_id : undefined,
            deviceId: typeof r.device_id === "string" ? r.device_id : undefined,
            labels: labels?.length ? labels : undefined,
            disabledBy: typeof r.disabled_by === "string" ? r.disabled_by : null,
          }));
        }
      }
      await this.syncNow().catch(() => {});
    } catch { /* non-fatal */ }
  }

  #connectShadowWs(): void {
    if (this.#closed) return;
    void (async () => {
      const [cfg, token] = await Promise.all([this.#host.persistedConfig(), this.#readToken()]);
      if (!cfg.enabled || !cfg.baseUrl || !token || this.#closed) return;
      let baseUrl: URL, resolved: { address: string; family: number };
      try { baseUrl = validateLanHaUrl(cfg.baseUrl); resolved = await resolveAndVerifyLanHost(baseUrl.hostname, this.#host.dnsLookup); }
      catch { return; }
      if (this.#closed) return;
      const wsUrl = `${baseUrl.protocol === "https:" ? "wss:" : "ws:"}//${baseUrl.host}${baseUrl.pathname.replace(/\/$/, "")}/api/websocket`;
      this.#disconnectShadowWs();
      const ws = new WebSocket(wsUrl, {
        handshakeTimeout: 8_000, maxPayload: 8 * 1024 * 1024, followRedirects: false,
        lookup: ((_h: string, _o: unknown, cb: (e: NodeJS.ErrnoException | null, a: string, f: number) => void) => {
          cb(null, resolved.address, resolved.family);
        }) as unknown as typeof dns.lookup,
      });
      this.#ws = ws;
      ws.on("message", (raw) => {
        if (this.#ws !== ws) return;
        try {
          const msg = asRecord(JSON.parse(raw.toString("utf8")));
          if (!msg) return;
          if (msg.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: token }));
          else if (msg.type === "auth_ok") {
            this.#wsConnected = true; this.#wsDisconnectedAt = undefined;
            ws.send(JSON.stringify({ id: this.#wsNextId++, type: "subscribe_events", event_type: "state_changed" }));
            void this.#refreshRegistriesAndResync();
          } else if (msg.type === "result" && typeof msg.id === "number") {
            const p = this.#wsPending.get(msg.id);
            if (!p) return;
            this.#wsPending.delete(msg.id); clearTimeout(p.timer);
            if (msg.success === false) {
              const errMsg = asRecord(msg.error)?.message;
              p.reject(new Error(typeof errMsg === "string" ? errMsg : "HA WS command failed"));
            } else p.resolve(msg.result);
          } else if (msg.type === "event") {
            const data = asRecord(asRecord(msg.event)?.data) as { new_state?: RawHaState } | undefined;
            if (data?.new_state) this.#handleStateChanged(data.new_state);
          }
        } catch { /* ignore malformed frame */ }
      });
      ws.on("close", () => {
        if (this.#ws !== ws) return;
        this.#ws = null; this.#wsConnected = false; this.#wsDisconnectedAt = this.#now();
        this.#rejectAllPendingWs("Home Assistant WebSocket 已断开");
        if (!this.#closed) this.#reconnectTimer = setTimeout(() => { this.#reconnectTimer = null; this.#connectShadowWs(); }, 15_000).unref();
      });
      ws.on("error", () => {});
    })();
  }

  #handleStateChanged(nextState: RawHaState): void {
    const curated = curateHomeAssistantEntities([nextState], this.#registry).entities[0];
    if (!curated) return;
    const prev = this.#entities.get(curated.entityId);
    this.#entities.set(curated.entityId, curated);
    this.#lastSyncAt = this.#now();
    if (this.#sentinel) { this.#sentinel.onEntityChanged(prev, curated); return; }
    if (this.#host.onAlertEvent && isCriticalSafetyTransition(prev, curated)) {
      const now = this.#now();
      this.#host.onAlertEvent({
        nativeEventId: `ha:${curated.entityId}:${now}`, eventVersion: "v1", appId: "home-assistant", appLabel: "智能家居",
        threadHint: curated.entityId, sender: curated.area || "Home Assistant",
        title: `${curated.name} 告警`, body: `设备「${curated.name}」状态变为 ${curated.state}（${curated.entityId}）。`,
        occurredAt: now, fidelity: "structured",
      });
    }
  }

  #rejectAllPendingWs(reason: string): void {
    for (const [id, p] of this.#wsPending) { clearTimeout(p.timer); p.reject(new Error(reason)); this.#wsPending.delete(id); }
  }
  #disconnectShadowWs(): void {
    if (this.#reconnectTimer) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = null; }
    this.#rejectAllPendingWs("Home Assistant WebSocket 已关闭");
    const ws = this.#ws;
    this.#ws = null; this.#wsConnected = false;
    if (ws) { try { ws.close(); } catch { /* ignore */ } }
  }
  async close(): Promise<void> { this.#closed = true; this.#disconnectShadowWs(); await this.#sentinel?.close(); }
}
