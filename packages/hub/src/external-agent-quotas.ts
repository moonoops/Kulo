import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { isValidQuotaProbeResult, mergeQuotaProbeResults, sanitizeQuotaError, type EnvManager } from "@kulo/env";
import {
  EXTERNAL_AGENT_QUOTA_CAPABILITY, deriveConnectedExternalClients, directExternalClientRoleId,
  externalClientConnectionId, externalClientDisplayName, isBlockedCustomAcpExecutableName,
  isQuotaSupportedExternalAgentKind, isSupportedExternalAgentKind, isValidCustomAcpAgentRef, validateCustomAcpArgs,
  type AcpRegistryTemplate, type AgentConfigurationDraft, type EnvNodeDescriptor, type ExternalAgentBinding,
  type ExternalAgentDetection, type ExternalAgentQuotaProbeResult, type ExternalAgentResponse,
  type ExternalAgentVerifyClientResult, type ExternalClientConnection, type ExternalClientQuotaItem,
  type ExternalClientQuotasView, type KuloSettingsView, type RolePreset,
} from "@kulo/protocol";
import type { KuloConnections } from "./connections.js";
import { readBoundedResponseText } from "./core/http-client.js";
import { asRecord, compact, readNonEmptyString } from "./core/validation.js";
import {
  applySettingsBlockUpdate, bindingFromExternalClient, KuloSettingsDoc,
  SettingsUpdateError, syncExternalClientsInSettings, type KuloDurableSettings,
} from "./settings.js";
import { isTicketUnfinished, KuloStateDoc } from "./state.js";

const sha = (s: string, len?: number) => {
  const h = createHash("sha256").update(s).digest("hex");
  return len ? h.slice(0, len) : h;
};
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// --- External Agent Quota Tracking ---

export const QUOTA_SOFT_TTL_MS = 120_000, QUOTA_MIN_FORCE_COOLDOWN_MS = 15_000;
export const QUOTA_QUICK_RETRY_COOLDOWN_MS = 3_000, QUOTA_AUTO_FAILURE_BACKOFF_MS = 30_000;
export const QUOTA_MAX_GLOBAL_CONCURRENCY = 3, QUOTA_PROBE_TIMEOUT_MS = 15_000;

interface CachedQuotaEntry {
  bindingFingerprint: string; lastOk?: ExternalAgentQuotaProbeResult;
  lastAttemptAt?: number; lastAttemptWasForce?: boolean; lastError?: { at: number; message: string };
}
export interface ExternalAgentQuotaServiceOptions {
  getClients: () => ExternalClientConnection[];
  getEnvDescriptor: (envId: string) => EnvNodeDescriptor | undefined;
  getEnvConnectionState?: (envId: string) => "online" | "reconnecting" | "offline";
  requestQuota: (envId: string, binding: ExternalAgentBinding, signal: AbortSignal) => Promise<ExternalAgentResponse>;
  redact?: (value: string) => string; now?: () => number;
  softTtlMs?: number; minForceCooldownMs?: number; quickRetryCooldownMs?: number;
  autoFailureBackoffMs?: number; maxConcurrency?: number; probeTimeoutMs?: number;
}

export const bindingFromClientConnection = (c: ExternalClientConnection): ExternalAgentBinding => compact({
  kind: c.kind, envId: c.envId, executable: c.executable,
  acpArgs: c.kind === "acp" && c.acpArgs?.length ? [...c.acpArgs] : undefined,
  agentRef: c.agentRef, cdpUrl: c.cdpUrl, experimental: c.experimental,
  version: c.version, verifiedAt: c.verifiedAt, capabilities: c.capabilities ? { ...c.capabilities } : undefined,
});

export const computeQuotaBindingFingerprint = (
  b: Pick<ExternalAgentBinding, "kind" | "envId" | "executable" | "agentRef" | "acpArgs" | "cdpUrl">,
): string => sha(JSON.stringify({
  kind: b.kind, envId: b.envId, executable: b.executable ?? "",
  agentRef: b.agentRef ?? "", acpArgs: b.acpArgs ?? [], cdpUrl: b.cdpUrl ?? "",
}));

export class ExternalAgentQuotaService {
  readonly #opt: ExternalAgentQuotaServiceOptions;
  readonly #cache = new Map<string, CachedQuotaEntry>();
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #envChains = new Map<string, Promise<void>>();
  readonly #abort = new AbortController();
  readonly #waiters: Array<() => void> = [];
  #active = 0;

  constructor(options: ExternalAgentQuotaServiceOptions) { this.#opt = options; }
  #now() { return this.#opt.now ? this.#opt.now() : Date.now(); }
  #envStatus(envId: string) {
    const env = this.#opt.getEnvDescriptor(envId);
    const online = Boolean(env?.online && this.#opt.getEnvConnectionState?.(envId) !== "reconnecting");
    return { env, online, capable: Boolean(env?.capabilities.includes(EXTERNAL_AGENT_QUOTA_CAPABILITY)) };
  }
  invalidate(clientId: string) { this.#cache.delete(clientId); }
  close() { this.#abort.abort(); }

  reconcileClients(clients: readonly ExternalClientConnection[]) {
    const activeIds = new Set<string>();
    for (const c of clients) {
      activeIds.add(c.id);
      const cur = this.#cache.get(c.id);
      if (cur && cur.bindingFingerprint !== computeQuotaBindingFingerprint(c)) this.#cache.delete(c.id);
    }
    for (const id of [...this.#cache.keys()]) if (!activeIds.has(id)) this.#cache.delete(id);
  }
  reconcileFromSettings(roles: Readonly<Record<string, RolePreset>> | undefined, saved?: Readonly<Record<string, ExternalClientConnection>>) {
    this.reconcileClients(deriveConnectedExternalClients(roles, saved));
  }

  ingestPassiveQuota(binding: ExternalAgentBinding, quota: ExternalAgentQuotaProbeResult): boolean {
    if (!isQuotaSupportedExternalAgentKind(binding.kind) || !isValidQuotaProbeResult(quota) || quota.kind !== binding.kind) return false;
    const clients = this.#opt.getClients();
    this.reconcileClients(clients);
    const same = clients.filter((c) => c.kind === binding.kind && c.envId === binding.envId);
    const target = clients.find((c) => c.id === externalClientConnectionId(binding)) ?? (same.length === 1 ? same[0] : undefined);
    if (!target) return false;
    const targetFp = computeQuotaBindingFingerprint(target);
    if (computeQuotaBindingFingerprint(binding) !== targetFp) return false;
    const prev = this.#cache.get(target.id);
    if (prev?.lastOk && quota.fetchedAt < prev.lastOk.fetchedAt) return false;
    const merged = mergeQuotaProbeResults(prev?.lastOk, quota);
    if (!isValidQuotaProbeResult(merged)) return false;
    this.#cache.set(target.id, compact({
      bindingFingerprint: targetFp, lastOk: merged, lastAttemptAt: prev?.lastAttemptAt, lastAttemptWasForce: prev?.lastAttemptWasForce,
      lastError: prev?.lastError && prev.lastError.at > merged.fetchedAt ? prev.lastError : undefined,
    }));
    return true;
  }

  getSnapshot(): ExternalClientQuotasView {
    const clients = this.#opt.getClients();
    this.reconcileClients(clients);
    const now = this.#now(), softTtl = this.#opt.softTtlMs ?? QUOTA_SOFT_TTL_MS;
    const backoff = this.#opt.autoFailureBackoffMs ?? QUOTA_AUTO_FAILURE_BACKOFF_MS;
    const items: ExternalClientQuotaItem[] = clients.map((c) => {
      const { env, online, capable } = this.#envStatus(c.envId);
      const base = { clientId: c.id, kind: c.kind, label: externalClientDisplayName(c), envId: c.envId, envName: env?.name ?? c.envId, deviceOnline: online };
      const blocked = !isQuotaSupportedExternalAgentKind(c.kind) ? "unsupported" as const
        : !online ? "device_offline" as const : !capable ? "env_outdated" as const : undefined;
      if (blocked) return { ...base, canRefresh: false, status: blocked, stale: false, windows: [] };
      const entry = this.#cache.get(c.id), ok = entry?.lastOk, err = entry?.lastError;
      const inBackoff = Boolean(err && now - err.at < backoff);
      return ok
        ? compact({
            ...base, canRefresh: true, status: ok.status, source: ok.source, fetchedAt: ok.fetchedAt,
            stale: Math.max(0, now - ok.fetchedAt) >= softTtl && !inBackoff,
            refreshError: err && err.at > ok.fetchedAt ? err.message : undefined,
            planLabel: ok.planLabel, ordinaryUsageAllowed: ok.ordinaryUsageAllowed,
            windows: ok.windows.map((w) => ({ ...w })), credits: ok.credits ? { ...ok.credits } : undefined, error: ok.error,
          })
        : compact({ ...base, canRefresh: true, status: "unavailable" as const, fetchedAt: err?.at, stale: err ? !inBackoff : true, error: err?.message, windows: [] });
    });
    return { serverTime: now, softTtlMs: softTtl, minRefreshCooldownMs: this.#opt.minForceCooldownMs ?? QUOTA_MIN_FORCE_COOLDOWN_MS, items };
  }

  #shouldProbe(clientId: string, force: boolean, now: number): boolean {
    const o = this.#opt, e = this.#cache.get(clientId);
    if (!e) return true;
    const { lastOk: ok, lastError: err } = e;
    if (!force) {
      if (err && now - err.at < (o.autoFailureBackoffMs ?? QUOTA_AUTO_FAILURE_BACKOFF_MS)) return false;
      return !ok || now - ok.fetchedAt >= (o.softTtlMs ?? QUOTA_SOFT_TTL_MS);
    }
    if (e.lastAttemptAt === undefined) return true;
    const st = err && (!ok || err.at >= ok.fetchedAt) ? "unavailable" : ok?.status;
    const cd = !e.lastAttemptWasForce || st === "unauthenticated" || st === "unavailable"
      ? (o.quickRetryCooldownMs ?? QUOTA_QUICK_RETRY_COOLDOWN_MS) : (o.minForceCooldownMs ?? QUOTA_MIN_FORCE_COOLDOWN_MS);
    return now - e.lastAttemptAt >= cd;
  }

  #enqueueOnEnv(envId: string, work: () => Promise<void>): Promise<void> {
    const next = (this.#envChains.get(envId) ?? Promise.resolve()).then(work, work)
      .finally(() => { if (this.#envChains.get(envId) === next) this.#envChains.delete(envId); });
    this.#envChains.set(envId, next);
    return next;
  }

  #triggerProbe(client: ExternalClientConnection, force: boolean): Promise<void> {
    const existing = this.#inFlight.get(client.id);
    if (existing) return existing;
    const binding = bindingFromClientConnection(client), fp = computeQuotaBindingFingerprint(binding);
    const sameBinding = () => { const cur = this.#opt.getClients().find((c) => c.id === client.id); return Boolean(cur && computeQuotaBindingFingerprint(cur) === fp); };
    const maxConc = Math.max(1, this.#opt.maxConcurrency ?? QUOTA_MAX_GLOBAL_CONCURRENCY);

    const task = this.#enqueueOnEnv(client.envId, async () => {
      if (this.#abort.signal.aborted) return;
      if (this.#active >= maxConc) await new Promise<void>((r) => this.#waiters.push(r));
      this.#active++;
      const probeAbort = new AbortController(), onAbort = () => probeAbort.abort();
      this.#abort.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => probeAbort.abort(), this.#opt.probeTimeoutMs ?? QUOTA_PROBE_TIMEOUT_MS);
      timer.unref();
      try {
        if (this.#abort.signal.aborted) return;
        const { online, capable } = this.#envStatus(client.envId);
        if (!online || !capable) return;
        const res = await this.#opt.requestQuota(client.envId, binding, probeAbort.signal);
        if (this.#abort.signal.aborted || !sameBinding()) return;
        const now = this.#now();
        if (res.type !== "quota" || res.quota.kind !== client.kind || !isValidQuotaProbeResult(res.quota)) {
          return this.#recordFailure(client.id, fp, now, force, "Invalid quota response from device");
        }
        if (res.quota.status === "unavailable") return this.#recordFailure(client.id, fp, now, force, res.quota.error ?? "Quota is currently unavailable");
        const prev = this.#cache.get(client.id);
        this.#cache.set(client.id, prev?.lastOk && res.quota.fetchedAt < prev.lastOk.fetchedAt
          ? { ...prev, bindingFingerprint: fp, lastAttemptAt: now, lastAttemptWasForce: force }
          : { bindingFingerprint: fp, lastOk: res.quota, lastAttemptAt: now, lastAttemptWasForce: force });
      } catch (err) {
        if (this.#abort.signal.aborted || !sameBinding()) return;
        const msg = sanitizeQuotaError(err instanceof Error ? err.message : "Failed to refresh external agent quota", this.#opt.redact) ?? "Failed to refresh external agent quota";
        this.#recordFailure(client.id, fp, this.#now(), force, msg);
      } finally {
        clearTimeout(timer);
        this.#abort.signal.removeEventListener("abort", onAbort);
        this.#active = Math.max(0, this.#active - 1);
        this.#waiters.shift()?.();
      }
    }).finally(() => { if (this.#inFlight.get(client.id) === task) this.#inFlight.delete(client.id); });

    this.#inFlight.set(client.id, task);
    return task;
  }

  #recordFailure(clientId: string, fp: string, at: number, force: boolean, message: string) {
    const prev = this.#cache.get(clientId);
    this.#cache.set(clientId, compact({
      bindingFingerprint: fp, lastOk: prev?.bindingFingerprint === fp ? prev.lastOk : undefined,
      lastAttemptAt: at, lastAttemptWasForce: force, lastError: { at, message },
    }));
  }

  async refresh(options?: { clientId?: string; force?: boolean; signal?: AbortSignal }): Promise<ExternalClientQuotasView> {
    const clients = this.#opt.getClients();
    this.reconcileClients(clients);
    const force = Boolean(options?.force), targetId = options?.clientId?.trim() || undefined, now = this.#now();
    const waitList = clients.filter((c) => {
      if ((targetId && c.id !== targetId) || !isQuotaSupportedExternalAgentKind(c.kind)) return false;
      const { online, capable } = this.#envStatus(c.envId);
      return online && capable && this.#shouldProbe(c.id, force, now);
    }).map((c) => this.#triggerProbe(c, force));

    if (waitList.length) {
      const settled = Promise.allSettled(waitList);
      if (options?.signal && !options.signal.aborted) {
        let onAbort: (() => void) | undefined;
        await Promise.race([settled, new Promise<void>((r) => { onAbort = () => r(); options.signal!.addEventListener("abort", onAbort, { once: true }); })]);
        if (onAbort) options.signal.removeEventListener("abort", onAbort);
      } else if (!options?.signal) await settled;
    }
    return this.getSnapshot();
  }
}

// --- External Client Admin ---

const MAX_RECEIPTS = 128;
function adminErr(status: 400 | 403 | 409, msg: string): never { throw new SettingsUpdateError(status, msg); }
const isRoleBound = (r: RolePreset, id: string) => Boolean(r.external && (r.externalClientId?.trim() || externalClientConnectionId(r.external)) === id);
function reqClientId(id: string): string {
  const c = typeof id === "string" ? id.trim() : "";
  if (!c || c.length > 200) adminErr(400, "外部客户端标识无效。");
  return c;
}
const cfgMatches = (a: ExternalClientConnection, b: ExternalClientConnection) =>
  a.kind === b.kind && a.envId === b.envId && a.executable === b.executable &&
  JSON.stringify(a.acpArgs ?? []) === JSON.stringify(b.acpArgs ?? []) && a.agentRef === b.agentRef && a.cdpUrl === b.cdpUrl;

export interface ExternalClientAdminDeps {
  harness: Harness; envManager: EnvManager; connectionManager: KuloConnections;
  applyLiveSettings: (nextDoc: KuloDurableSettings, ctx: Context) => Promise<void>;
  getSettingsView: () => KuloSettingsView; emitSettings: (view: KuloSettingsView) => void;
}

export class ExternalClientAdminService {
  readonly #deps: ExternalClientAdminDeps;
  readonly #receipts = new Map<string, ExternalAgentVerifyClientResult>();

  constructor(deps: ExternalClientAdminDeps) { this.#deps = deps; }
  clearReceipts() { this.#receipts.clear(); }

  async #applyAndEmit(nextDoc: KuloDurableSettings, ctx: Context): Promise<KuloSettingsView> {
    await this.#deps.applyLiveSettings(nextDoc, ctx);
    const view = this.#deps.getSettingsView();
    this.#deps.emitSettings(view);
    return view;
  }

  #reqExt(envId: string, body: Parameters<EnvManager["requestExternalAgent"]>[1]) {
    return this.#deps.envManager.requestExternalAgent(envId, body);
  }
  async #probe(cleanId: string, opts: { mode: "refresh" | "verify"; expectedRevision?: number }, ctx: Context) {
    const { harness, envManager, connectionManager } = this.#deps, isV = opts.mode === "verify";
    const snap = await harness.snapshot(KuloSettingsDoc, ctx), existing = snap?.externalClients?.[cleanId];
    if (!existing) adminErr(400, "外部客户端尚未连接。");
    if (isV && !isSupportedExternalAgentKind(existing.kind)) adminErr(409, "不支持通信验证。");
    if (isV && opts.expectedRevision !== undefined && snap && snap.revisions.roles !== opts.expectedRevision) adminErr(409, "智能体配置已变动，请刷新重试。");
    if (!envManager.getEnvDescriptor(existing.envId)?.online) adminErr(409, `设备离线，请连接后${isV ? "验证" : "刷新"}。`);
    const res = await this.#reqExt(existing.envId, { operation: "probe", binding: bindingFromExternalClient(existing) });
    if (res.type !== "detection" || res.detection.kind !== existing.kind) adminErr(409, "协议检测结果无效。");
    const detection = plain(res.detection);
    if (!detection.installed || detection.error) adminErr(409, connectionManager.redact(detection.error || (isV ? "检测未通过。" : "未能读取模型列表。")));
    if (detection.authenticated === false) adminErr(409, `本地客户端尚未登录，请先登录后${isV ? "验证" : "刷新"}。`);
    return { existing, detection, rolesRevision: snap?.revisions.roles ?? 1 };
  }

  async #commitPatch(
    cleanId: string, existing: ExternalClientConnection, detection: ExternalAgentDetection,
    opts: { version?: string; verifiedAt?: number; expectedRevision?: number; conflictMsg: string; summary: (k: string) => string; enableIfUnverified?: boolean },
    ctx: Context,
  ) {
    const now = opts.verifiedAt ?? Date.now();
    const { nextDoc, updated, enabledRoleIds } = await this.#deps.harness.commit(async (tx) => {
      const doc = await tx.doc(KuloSettingsDoc);
      syncExternalClientsInSettings(doc);
      const current = doc.externalClients?.[cleanId];
      if (!current) adminErr(400, "外部客户端已移除。");
      if (!cfgMatches(current, existing)) adminErr(409, opts.conflictMsg);
      const wasV = Boolean(current.verifiedAt);
      const patch: Partial<ExternalClientConnection> = compact({
        version: opts.version, verifiedAt: opts.verifiedAt,
        capabilities: plain(detection.capabilities), models: plain(detection.models), updatedAt: now,
      });
      const merged: ExternalClientConnection = { ...current, ...patch }, nextRoles = plain(doc.roles), enabledIds: string[] = [];
      for (const role of Object.values(nextRoles)) {
        if (!isRoleBound(role, cleanId)) continue;
        role.externalClientId = cleanId; role.external = bindingFromExternalClient(merged);
        if (opts.enableIfUnverified && !wasV && role.enabled === false) { role.enabled = true; enabledIds.push(role.id); }
      }
      applySettingsBlockUpdate(doc, "roles", opts.expectedRevision ?? doc.revisions.roles, nextRoles, {
        externalAgents: true, clientModels: { [cleanId]: plain(detection.models) },
        clientPatches: { [cleanId]: patch }, summaryOverride: opts.summary(merged.kind),
      });
      return { nextDoc: plain(doc) as KuloDurableSettings, updated: plain(doc.externalClients?.[cleanId] ?? merged), enabledRoleIds: enabledIds };
    }, ctx);
    return { view: await this.#applyAndEmit(nextDoc, ctx), updated, enabledRoleIds };
  }

  async refreshModels(clientId: string, ctx: Context = BACKGROUND_CONTEXT) {
    const id = reqClientId(clientId), { existing, detection } = await this.#probe(id, { mode: "refresh" }, ctx);
    const { view, updated } = await this.#commitPatch(id, existing, detection, {
      version: detection.version, conflictMsg: "刷新期间配置已变动。", summary: (k) => `刷新外部客户端模型列表（${k}）`,
    }, ctx);
    return { settings: view, client: updated };
  }

  async verifyClient(
    clientId: string, opts: { commandId?: string; expectedRevision?: number } = {}, ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<ExternalAgentVerifyClientResult> {
    const id = reqClientId(clientId);
    const cmdId = typeof opts.commandId === "string" && opts.commandId.trim() ? opts.commandId.trim().slice(0, 180) : `verify-client-${randomUUID()}`;
    const key = `${id}:${cmdId}`, cached = this.#receipts.get(key);
    if (cached) return plain(cached);

    const { existing, detection, rolesRevision } = await this.#probe(id, { mode: "verify", expectedRevision: opts.expectedRevision }, ctx);
    const nonce = `KULO_AGENT_VERIFY_${sha(`verify-client:${id}:${cmdId}`, 24)}`;
    const ev = await this.verifyRoundtrip({
      id: `agent-client-verify-${sha(id, 16)}`, revision: Math.max(1, rolesRevision),
      clientId: "external-client-verify", settingsRevision: rolesRevision,
      binding: compact({ ...bindingFromExternalClient(existing), version: detection.version, capabilities: detection.capabilities }),
      label: existing.label ?? existing.kind, whenToUse: "Verification roundtrip", prompt: "Verification roundtrip",
      readOnly: false, allowSubagents: false, detection, updatedAt: Date.now(),
    }, nonce);
    const verifiedAt = Date.now(), version = ev.version ?? detection.version;
    const { view, enabledRoleIds } = await this.#commitPatch(id, existing, detection, {
      version: version ?? existing.version, verifiedAt, expectedRevision: opts.expectedRevision, enableIfUnverified: true,
      conflictMsg: "验证期间配置已变动。", summary: (k) => `完成外部客户端连接验证（${k}）`,
    }, ctx);

    const result: ExternalAgentVerifyClientResult = compact({
      clientId: id, verifiedAt, verificationLevel: "roundtrip" as const, version, modelsCount: detection.models.length, enabledRoleIds, settings: view,
    });
    this.#receipts.set(key, plain(result));
    if (this.#receipts.size > MAX_RECEIPTS) { const k = this.#receipts.keys().next().value; if (k !== undefined) this.#receipts.delete(k); }
    return result;
  }

  async removeClient(clientId: string, expectedRevision?: number, ctx: Context = BACKGROUND_CONTEXT) {
    const id = reqClientId(clientId);
    const nextDoc = await this.#deps.harness.commit(async (tx) => {
      const doc = await tx.doc(KuloSettingsDoc);
      syncExternalClientsInSettings(doc);
      const boundIds = Object.entries(doc.roles).filter(([, r]) => isRoleBound(r, id)).map(([k]) => k);
      if (!doc.externalClients?.[id] && !boundIds.length) adminErr(400, "外部客户端尚未连接。");
      const directId = directExternalClientRoleId(id), tasks = await tx.doc(KuloStateDoc);
      const hasActive = Object.values(tasks.tickets).some((t) =>
        isTicketUnfinished(t) && (boundIds.includes(t.role) || t.role === directId || (t.externalExecution && externalClientConnectionId(t.externalExecution.binding) === id)));
      if (hasActive) adminErr(409, "请先停止该客户端下未结束任务。");
      const nextRoles = plain(doc.roles);
      for (const rid of boundIds) {
        const r = nextRoles[rid];
        if (!r) continue;
        delete r.external; delete r.externalClientId; delete r.dispatchPolicy; delete r.modelId; delete r.provider; delete r.serviceTier;
        r.thinkingLevel = "auto";
      }
      applySettingsBlockUpdate(doc, "roles", expectedRevision ?? doc.revisions.roles, nextRoles, {
        externalAgents: true, removeClientIds: [id], summaryOverride: `移除外部客户端连接（${id}）`,
      });
      return plain(doc) as KuloDurableSettings;
    }, ctx);
    return { settings: await this.#applyAndEmit(nextDoc, ctx) };
  }

  async verifyRoundtrip(draft: AgentConfigurationDraft, nonce: string): Promise<{ sessionId?: string; version?: string }> {
    const { envManager, connectionManager } = this.#deps, env = envManager.getEnvDescriptor(draft.binding.envId);
    if (!env?.online || !env.rootDir) throw new Error("连接测试需要在线执行设备。");
    const id = `agent-setup-${sha(`${draft.id}:${draft.revision}:${nonce}`, 24)}`, requestId = `${id}:verify`;
    let res = await this.#reqExt(env.id, compact({
      operation: "run" as const, binding: draft.binding, taskId: id, runEpoch: draft.revision, requestId,
      prompt: `Authorized external client connectivity check. Reply with the exact verification token below only—do not call tools or read/modify any files:\n${nonce}`,
      cwd: (env.platform === "win32" ? path.win32 : path.posix).join(env.rootDir, "table", id),
      modelId: draft.modelId, thinkingLevel: draft.thinkingLevel, readOnly: false, allowSubagents: false, timeoutMs: 60_000,
    }));
    if (res.type !== "run") throw new Error("未返回测试执行标识。");
    const deadline = Date.now() + 60_000;
    const match = (raw: string) => {
      const c = raw.trim().replace(/^```(?:[a-zA-Z0-9_-]+)?\s*\n?([\s\S]*?)\n?```$/, "$1").trim();
      return c.replace(/^(?:\*\*|__|`|["'「『“‘])+/, "").replace(/(?:\*\*|__|`|["'」』”’.,!。！])+$/, "").trim() === nonce;
    };
    try {
      while (["starting", "running", "waiting"].includes(res.run.state) && Date.now() < deadline) {
        if (res.run.permissions.length) throw new Error("通信测试请求了额外工具授权，未自动批准。");
        await new Promise((r) => setTimeout(r, 200));
        res = await this.#reqExt(env.id, { operation: "inspect", runId: requestId });
        if (res.type !== "run") throw new Error("测试执行状态无效。");
      }
      if (res.run.state !== "completed" || !match(res.run.text)) throw new Error(connectionManager.redact(res.run.error || "客户端未确认正确测试回复。"));
      return { sessionId: res.run.sessionId, version: draft.detection?.version };
    } finally {
      await this.#reqExt(env.id, { operation: "close", runId: requestId, discardStaged: true }).catch(() => {});
    }
  }
}

// --- ACP Registry ---

const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const MAX_REG_BYTES = 1024 * 1024, REG_CACHE_TTL = 5 * 60_000, REG_TIMEOUT_MS = 10_000, MAX_REG_ITEMS = 120;
const BUILTIN_ACP_IDS = new Set([
  "codex-acp", "claude-acp", "antigravity-acp", "grok-build", "cursor",
  "opencode", "opencode-v2", "gemini", "kiro", "github-copilot-cli",
]);
let cachedReg: { fetchedAt: number; templates: AcpRegistryTemplate[] } | undefined;

const cleanRegText = (v: unknown, max: number) => {
  const t = readNonEmptyString(v, max);
  return t && !/[\x00-\x1f\x7f]/.test(t) ? t : undefined;
};
function binaryBasename(cmd: string) {
  const norm = cmd.trim().replace(/\\/g, "/");
  if (!norm || /[\x00-\x1f\x7f]/.test(norm)) return undefined;
  const base = norm.split("/").filter(Boolean).at(-1);
  return base && base !== "." && base !== ".." && /^[A-Za-z0-9._-]{1,128}$/.test(base) && !isBlockedCustomAcpExecutableName(base) ? base : undefined;
}
const cloneTemplates = (list: readonly AcpRegistryTemplate[]) => list.map((i) => ({ ...i, suggestedArgs: [...i.suggestedArgs] }));

export function parseAcpRegistryPayload(raw: unknown): AcpRegistryTemplate[] {
  const agents = Array.isArray(asRecord(raw)?.agents) ? (asRecord(raw)!.agents as unknown[]) : [];
  const platKey = `${process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux"}-${process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch}`;
  const seen = new Set<string>(), templates: AcpRegistryTemplate[] = [];
  for (const item of agents) {
    if (templates.length >= MAX_REG_ITEMS) break;
    const e = asRecord(item), dist = asRecord(e?.distribution);
    const id = cleanRegText(e?.id, 64)?.toLowerCase(), name = cleanRegText(e?.name, 120), version = cleanRegText(e?.version, 64);
    if (!id || !name || !version || !dist || seen.has(id) || BUILTIN_ACP_IDS.has(id) || !isValidCustomAcpAgentRef(id)) continue;
    const binMap = asRecord(dist.binary), bin = asRecord(binMap?.[platKey]) ?? (binMap ? asRecord(Object.values(binMap)[0]) : undefined);
    const pkg = asRecord(dist.npx) ?? asRecord(dist.uvx);
    const suggestedBinary = bin ? (typeof bin.cmd === "string" ? binaryBasename(bin.cmd) : undefined) : pkg ? id : undefined;
    const args = suggestedBinary ? validateCustomAcpArgs(Array.isArray((bin ?? pkg)?.args) ? (bin ?? pkg)!.args : []) : undefined;
    if (!suggestedBinary || !args?.ok) continue;
    seen.add(id);
    templates.push(compact({ id, name, version, description: cleanRegText(e?.description, 240), suggestedArgs: args.value, suggestedBinary, requiresLocalInstall: !bin }));
  }
  return templates.sort((a, b) => a.name.localeCompare(b.name));
}

export async function fetchAcpRegistryTemplates(
  options?: { forceRefresh?: boolean; fetchImpl?: typeof fetch },
): Promise<{ templates: AcpRegistryTemplate[]; fetchedAt: number }> {
  const now = Date.now(), fb = () => ({ templates: cachedReg?.templates ?? [], fetchedAt: cachedReg?.fetchedAt ?? 0 });
  if (!options?.forceRefresh && cachedReg && now - cachedReg.fetchedAt < REG_CACHE_TTL) {
    return { templates: cloneTemplates(cachedReg.templates), fetchedAt: cachedReg.fetchedAt };
  }
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), REG_TIMEOUT_MS);
  timer.unref();
  try {
    const res = await (options?.fetchImpl ?? fetch)(ACP_REGISTRY_URL, { method: "GET", headers: { accept: "application/json" }, signal: ctrl.signal });
    if (!res.ok) return fb();
    const text = res.body ? await readBoundedResponseText(res, MAX_REG_BYTES) : await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_REG_BYTES) throw new Error("ACP registry payload exceeds size limit");
    const parsed = parseAcpRegistryPayload(JSON.parse(text));
    cachedReg = { fetchedAt: now, templates: parsed };
    return { templates: cloneTemplates(parsed), fetchedAt: now };
  } catch { return fb(); }
  finally { clearTimeout(timer); }
}
