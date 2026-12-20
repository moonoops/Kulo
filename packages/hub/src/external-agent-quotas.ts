import { randomUUID } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import { isValidQuotaProbeResult, mergeQuotaProbeResults, sanitizeQuotaError, type EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { sha256 } from "./capability-helpers.js";
import type { KuloConnections } from "./connections.js";
import { KuloHttpError } from "./core/errors.js";
import { readBoundedResponseText } from "./core/http-client.js";
import { asRecord, compact, readNonEmptyString } from "./core/validation.js";
import { detectedToolHints, matchesAccountProbe, probeAccount, sameClientBinding, withoutAccountRef } from "./external-client-evidence.js";
import {
  applySettingsBlockUpdate, bindingFromExternalClient, KuloSettingsDoc,
  SettingsUpdateError, syncExternalClientsInSettings, type KuloDurableSettings,
} from "./settings.js";
import { isTicketUnfinished, KuloStateDoc } from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";

const sha = (s: string, len?: number) => sha256(s).slice(0, len);

export const QUOTA_SOFT_TTL_MS = 120_000;
export const QUOTA_MIN_FORCE_COOLDOWN_MS = 15_000;
export const QUOTA_QUICK_RETRY_COOLDOWN_MS = 3_000;
export const QUOTA_AUTO_FAILURE_BACKOFF_MS = 30_000;
export const QUOTA_MAX_GLOBAL_CONCURRENCY = 3;
export const QUOTA_PROBE_TIMEOUT_MS = 15_000;

interface CachedQuotaEntry {
  bindingFingerprint: string; lastOk?: P.ExternalAgentQuotaProbeResult;
  lastAttemptAt?: number; lastAttemptWasForce?: boolean; lastError?: { at: number; message: string };
}
export interface ExternalAgentQuotaServiceOptions {
  getClients: () => P.ExternalClientConnection[];
  getEnvDescriptor: (envId: string) => P.EnvNodeDescriptor | undefined;
  getEnvConnectionState?: (envId: string) => "online" | "reconnecting" | "offline";
  requestQuota: (envId: string, binding: P.ExternalAgentBinding, signal: AbortSignal) => Promise<P.ExternalAgentResponse>;
  redact?: (value: string) => string; now?: () => number;
  softTtlMs?: number; minForceCooldownMs?: number; quickRetryCooldownMs?: number;
  autoFailureBackoffMs?: number; maxConcurrency?: number; probeTimeoutMs?: number;
}

export { bindingFromExternalClient as bindingFromClientConnection } from "./settings.js";
export const computeQuotaBindingFingerprint = (
  b: Pick<P.ExternalClientConnection, "kind" | "envId" | "executable" | "agentRef" | "acpArgs" | "cdpUrl" | "accountRef">,
): string => sha(JSON.stringify({
  kind: b.kind, envId: b.envId, executable: b.executable ?? "", accountRef: b.accountRef,
  agentRef: b.agentRef ?? "", acpArgs: b.acpArgs ?? [], cdpUrl: b.cdpUrl ?? "",
}));

export class ExternalAgentQuotaService {
  readonly #o: ExternalAgentQuotaServiceOptions;
  readonly #cache = new Map<string, CachedQuotaEntry>();
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #envChains = new Map<string, Promise<void>>();
  readonly #abort = new AbortController();
  readonly #waiters: Array<() => void> = [];
  #active = 0;

  constructor(options: ExternalAgentQuotaServiceOptions) { this.#o = options; }
  #now() { return this.#o.now ? this.#o.now() : Date.now(); }
  #ttl() { return this.#o.softTtlMs ?? QUOTA_SOFT_TTL_MS; }
  #backoff() { return this.#o.autoFailureBackoffMs ?? QUOTA_AUTO_FAILURE_BACKOFF_MS; }
  #clients() {
    const clients = this.#o.getClients();
    this.reconcileClients(clients);
    return clients;
  }
  #envStatus(envId: string) {
    const env = this.#o.getEnvDescriptor(envId);
    const online = Boolean(env?.online && this.#o.getEnvConnectionState?.(envId) !== "reconnecting");
    const capable = Boolean(env?.capabilities.includes(P.EXTERNAL_AGENT_QUOTA_CAPABILITY));
    return { env, online, capable, probeable: online && capable };
  }
  #canProbeEnv(envId: string) { return this.#envStatus(envId).probeable; }
  invalidate(clientId: string) { this.#cache.delete(clientId); }
  close() { this.#abort.abort(); }
  reconcileClients(clients: readonly P.ExternalClientConnection[]) {
    const byId = new Map(clients.map((c) => [c.id, computeQuotaBindingFingerprint(c)]));
    for (const [id, cur] of this.#cache) {
      if (byId.get(id) !== cur.bindingFingerprint) this.#cache.delete(id);
    }
  }
  reconcileFromSettings(roles: Readonly<Record<string, P.RolePreset>> | undefined, saved?: Readonly<Record<string, P.ExternalClientConnection>>) {
    this.reconcileClients(P.deriveConnectedExternalClients(roles, saved));
  }
  ingestPassiveQuota(binding: P.ExternalAgentBinding, quota: P.ExternalAgentQuotaProbeResult): boolean {
    if (!P.isQuotaSupportedExternalAgentKind(binding.kind) || !isValidQuotaProbeResult(quota) || quota.kind !== binding.kind) return false;
    const clients = this.#clients();
    const same = clients.filter((c) => c.kind === binding.kind && c.envId === binding.envId);
    const target = clients.find((c) => c.id === P.externalClientConnectionId(binding)) ?? (same.length === 1 ? same[0] : undefined);
    if (!target) return false;
    const targetFp = computeQuotaBindingFingerprint(target);
    // Runtime bindings intentionally omit accountRef. Accept passive updates
    // only from the same verification before attaching the current cache key.
    if (!sameClientBinding(binding, target) || (target.accountRef && (!target.verifiedAt
      || binding.verifiedAt !== target.verifiedAt || binding.version !== target.version))) return false;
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
  getSnapshot(): P.ExternalClientQuotasView {
    const clients = this.#clients();
    const now = this.#now();
    const softTtl = this.#ttl();
    const backoff = this.#backoff();
    const items: P.ExternalClientQuotaItem[] = clients.map((c) => {
      const { env, online, capable } = this.#envStatus(c.envId);
      const base = { clientId: c.id, kind: c.kind, label: P.externalClientDisplayName(c), envId: c.envId, envName: env?.name ?? c.envId, deviceOnline: online };
      const blocked = !P.isQuotaSupportedExternalAgentKind(c.kind) ? "unsupported" as const
        : !online ? "device_offline" as const : !capable ? "env_outdated" as const : undefined;
      if (blocked) return { ...base, canRefresh: false, status: blocked, stale: false, windows: [] };
      const entry = this.#cache.get(c.id);
      const ok = entry?.lastOk;
      const err = entry?.lastError;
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
    return { serverTime: now, softTtlMs: softTtl, minRefreshCooldownMs: this.#o.minForceCooldownMs ?? QUOTA_MIN_FORCE_COOLDOWN_MS, items };
  }
  #shouldProbe(clientId: string, force: boolean, now: number): boolean {
    const e = this.#cache.get(clientId);
    if (!e) return true;
    const { lastOk: ok, lastError: err } = e;
    if (!force) return !(err && now - err.at < this.#backoff()) && (!ok || now - ok.fetchedAt >= this.#ttl());
    if (e.lastAttemptAt === undefined) return true;
    const st = err && (!ok || err.at >= ok.fetchedAt) ? "unavailable" : ok?.status;
    const cd = !e.lastAttemptWasForce || st === "unauthenticated" || st === "unavailable"
      ? (this.#o.quickRetryCooldownMs ?? QUOTA_QUICK_RETRY_COOLDOWN_MS) : (this.#o.minForceCooldownMs ?? QUOTA_MIN_FORCE_COOLDOWN_MS);
    return now - e.lastAttemptAt >= cd;
  }
  #enqueueOnEnv(envId: string, work: () => Promise<void>): Promise<void> {
    const next = (this.#envChains.get(envId) ?? Promise.resolve()).then(work, work).finally(() => {
      if (this.#envChains.get(envId) === next) this.#envChains.delete(envId);
    });
    this.#envChains.set(envId, next);
    return next;
  }
  #triggerProbe(client: P.ExternalClientConnection, force: boolean): Promise<void> {
    const existing = this.#inFlight.get(client.id);
    if (existing) return existing;
    const binding = bindingFromExternalClient(client);
    const fp = computeQuotaBindingFingerprint(client);
    const sameBinding = () => this.#o.getClients().some((c) => c.id === client.id && computeQuotaBindingFingerprint(c) === fp);
    const aborted = () => this.#abort.signal.aborted;
    const maxConc = Math.max(1, this.#o.maxConcurrency ?? QUOTA_MAX_GLOBAL_CONCURRENCY);
    const task = this.#enqueueOnEnv(client.envId, async () => {
      if (aborted()) return;
      if (this.#active >= maxConc) await new Promise<void>((r) => this.#waiters.push(r));
      this.#active++;
      const probeAbort = new AbortController();
      const onAbort = () => probeAbort.abort();
      this.#abort.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(onAbort, this.#o.probeTimeoutMs ?? QUOTA_PROBE_TIMEOUT_MS);
      timer.unref();
      try {
        if (aborted() || !this.#canProbeEnv(client.envId)) return;
        const res = await this.#o.requestQuota(client.envId, binding, probeAbort.signal);
        if (aborted() || !sameBinding()) return;
        const now = this.#now();
        const q = res.type === "quota" ? res.quota : undefined;
        if (!q || q.kind !== client.kind || !isValidQuotaProbeResult(q)) {
          return this.#recordFailure(client.id, fp, now, force, "Invalid quota response from device");
        }
        if (q.status === "unavailable") return this.#recordFailure(client.id, fp, now, force, q.error ?? "Quota is currently unavailable");
        const prev = this.#cache.get(client.id);
        this.#cache.set(client.id, {
          ...(prev?.lastOk && q.fetchedAt < prev.lastOk.fetchedAt ? prev : { lastOk: q }),
          bindingFingerprint: fp, lastAttemptAt: now, lastAttemptWasForce: force,
        });
      } catch (err) {
        if (aborted() || !sameBinding()) return;
        const fbMsg = "Failed to refresh external agent quota";
        this.#recordFailure(client.id, fp, this.#now(), force, sanitizeQuotaError(err instanceof Error ? err.message : fbMsg, this.#o.redact) ?? fbMsg);
      } finally {
        clearTimeout(timer);
        this.#abort.signal.removeEventListener("abort", onAbort);
        this.#active = Math.max(0, this.#active - 1);
        this.#waiters.shift()?.();
      }
    }).finally(() => {
      if (this.#inFlight.get(client.id) === task) this.#inFlight.delete(client.id);
    });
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
  async refresh(options?: { clientId?: string; force?: boolean; signal?: AbortSignal }): Promise<P.ExternalClientQuotasView> {
    const force = Boolean(options?.force);
    const targetId = options?.clientId?.trim();
    const now = this.#now();
    const waitList = this.#clients()
      .filter((c) => (!targetId || c.id === targetId) && P.isQuotaSupportedExternalAgentKind(c.kind) && this.#canProbeEnv(c.envId) && this.#shouldProbe(c.id, force, now))
      .map((c) => this.#triggerProbe(c, force));
    if (waitList.length) {
      const settled = Promise.allSettled(waitList);
      const sig = options?.signal;
      if (!sig) await settled;
      else if (!sig.aborted) {
        await new Promise<void>((r) => {
          const done = () => r();
          sig.addEventListener("abort", done, { once: true });
          void settled.finally(() => {
            sig.removeEventListener("abort", done);
            r();
          });
        });
      }
    }
    return this.getSnapshot();
  }
}

const DETACH_KEYS = ["external", "externalClientId", "dispatchPolicy", "modelId", "provider", "serviceTier"] as const;
function adminErr(status: 400 | 403 | 409, msg: string): never {
  throw new SettingsUpdateError(status, msg);
}
const isRoleBound = (r: P.RolePreset, id: string) => Boolean(r.external && (r.externalClientId?.trim() || P.externalClientConnectionId(r.external)) === id);
function reqClientId(id: string): string {
  const c = typeof id === "string" ? id.trim() : "";
  if (!c || c.length > 200) adminErr(400, "外部客户端标识无效。");
  return c;
}

export interface ExternalClientAdminDeps {
  harness: Harness; envManager: EnvManager; connectionManager: KuloConnections;
  remoteAgents?: { request: (req: P.ExternalAgentRequest) => Promise<P.ExternalAgentResponse> };
  applyLiveSettings: (nextDoc: KuloDurableSettings, ctx: Context) => Promise<void>;
  getSettingsView: () => P.KuloSettingsView; emitSettings: (view: P.KuloSettingsView) => void;
}

export class ExternalClientAdminService {
  readonly #d: ExternalClientAdminDeps;
  readonly #receipts = new Map<string, P.ExternalAgentVerifyClientResult>();

  constructor(deps: ExternalClientAdminDeps) { this.#d = deps; }
  clearReceipts() { this.#receipts.clear(); }
  #reqExt(envId: string, body: Parameters<EnvManager["requestExternalAgent"]>[1]) {
    if (envId === P.HUB_REMOTE_ENV_ID && this.#d.remoteAgents) return this.#d.remoteAgents.request(body);
    return this.#d.envManager.requestExternalAgent(envId, body);
  }
  async #commitSettings<T>(ctx: Context, fn: (tx: Tx, doc: KuloDurableSettings) => Promise<T> | T): Promise<{ view: P.KuloSettingsView; out: T }> {
    const { nextDoc, out } = await this.#d.harness.commit(async (tx) => {
      const doc = await tx.doc(KuloSettingsDoc);
      syncExternalClientsInSettings(doc);
      const result = await fn(tx, doc);
      return { nextDoc: cloneDurable(doc) as KuloDurableSettings, out: result };
    }, ctx);
    await this.#d.applyLiveSettings(nextDoc, ctx);
    const view = this.#d.getSettingsView();
    this.#d.emitSettings(view);
    return { view, out };
  }
  async #probe(cleanId: string, opts: { mode: "refresh" | "verify"; expectedRevision?: number }, ctx: Context) {
    const { harness, envManager, connectionManager } = this.#d;
    const isV = opts.mode === "verify";
    const snap = await harness.snapshot(KuloSettingsDoc, ctx);
    const existing = snap?.externalClients?.[cleanId];
    if (!existing) adminErr(400, "外部客户端尚未连接。");
    if (isV && !P.isStableExternalAgentBinding(existing)) adminErr(409, "不支持通信验证。");
    if (isV && opts.expectedRevision !== undefined && snap && snap.revisions.roles !== opts.expectedRevision) adminErr(409, "智能体配置已变动，请刷新重试。");
    if (!P.isHubRemoteAgentBinding(existing) && !envManager.getEnvDescriptor(existing.envId)?.online) adminErr(409, `设备离线，请连接后${isV ? "验证" : "刷新"}。`);
    const res = await this.#reqExt(existing.envId, { operation: "probe", binding: bindingFromExternalClient(existing) });
    if (res.type !== "detection" || res.detection.kind !== existing.kind) adminErr(409, "协议检测结果无效。");
    const detection = cloneDurable(res.detection);
    if (!probeAccount(detection)) delete detection.accountRef;
    const rolesRevision = snap?.revisions.roles ?? 1;
    if (existing.accountRef && !matchesAccountProbe(existing, detection)
      && (isV || !detection.installed || detection.error || detection.authenticated === false)) {
      await this.#revokeAccount(existing, rolesRevision, ctx);
      adminErr(409, "Codex 账号或版本已变更，原验证已失效，请重新验证。");
    }
    if (!detection.installed || detection.error) adminErr(409, connectionManager.redact(detection.error || (isV ? "检测未通过。" : "未能读取模型列表。")));
    if (detection.authenticated === false) adminErr(409, `本地客户端尚未登录，请先登录后${isV ? "验证" : "刷新"}。`);
    return { existing, detection, rolesRevision };
  }

  async #revokeAccount(existing: P.ExternalClientConnection, expectedRevision: number, ctx: Context) {
    await this.#commitPatch(existing.id, existing, undefined, {
      expectedRevision, conflictMsg: "账号验证期间配置已变动。", summary: () => "撤销原 Codex 账号的连接验证",
    }, ctx);
  }
  async #commitPatch(
    cleanId: string, existing: P.ExternalClientConnection, detection: P.ExternalAgentDetection | undefined,
    opts: { version?: string; verifiedAt?: number; expectedRevision: number; conflictMsg: string; summary: (k: string) => string; enableIfUnverified?: boolean },
    ctx: Context,
  ) {
    const now = opts.verifiedAt ?? Date.now();
    const { view, out } = await this.#commitSettings(ctx, (_tx, doc) => {
      const current = doc.externalClients?.[cleanId];
      if (!current) adminErr(400, "外部客户端已移除。");
      if (!sameClientBinding(current, existing) || current.accountRef !== existing.accountRef || current.verifiedAt !== existing.verifiedAt
        || current.version !== existing.version || doc.revisions.roles !== opts.expectedRevision) adminErr(409, opts.conflictMsg);
      const wasV = Boolean(current.verifiedAt);
      const revoke = Boolean(current.accountRef) && (!detection || !matchesAccountProbe(current, detection));
      // Legacy verification still permits ordinary use. A catalog refresh alone
      // cannot bind that old test to a newly discovered account.
      const legacy = wasV && !current.accountRef && opts.verifiedAt === undefined;
      const merged: P.ExternalClientConnection = compact({
        ...current, version: opts.version ?? current.version,
        verifiedAt: revoke ? undefined : opts.verifiedAt ?? current.verifiedAt,
        accountRef: legacy ? undefined : probeAccount(detection),
        capabilities: detection ? cloneDurable(detection.capabilities) : current.capabilities,
        capabilityHints: detection ? detectedToolHints(detection) : undefined,
        models: detection ? cloneDurable(detection.models) : [], updatedAt: now,
      });
      const nextRoles = cloneDurable(doc.roles);
      const enabledRoleIds: string[] = [];
      for (const role of Object.values(nextRoles)) {
        if (!isRoleBound(role, cleanId)) continue;
        role.externalClientId = cleanId;
        role.external = bindingFromExternalClient(merged);
        if (revoke) role.enabled = false;
        else if (opts.enableIfUnverified && !wasV && role.enabled === false) {
          role.enabled = true;
          enabledRoleIds.push(role.id);
        }
      }
      applySettingsBlockUpdate(doc, "roles", opts.expectedRevision, nextRoles, {
        externalAgents: true, clientModels: { [cleanId]: merged.models },
        upsertClients: { [cleanId]: merged }, summaryOverride: opts.summary(merged.kind),
      });
      return { updated: cloneDurable(doc.externalClients?.[cleanId] ?? merged), enabledRoleIds };
    });
    return { view, ...out };
  }
  async refreshModels(clientId: string, ctx: Context = BG) {
    const id = reqClientId(clientId);
    const { existing, detection, rolesRevision } = await this.#probe(id, { mode: "refresh" }, ctx);
    const { view, updated } = await this.#commitPatch(id, existing, detection, {
      version: detection.version, expectedRevision: rolesRevision, conflictMsg: "刷新期间配置已变动。", summary: (k) => `刷新外部客户端模型列表（${k}）`,
    }, ctx);
    return { settings: view, client: withoutAccountRef(updated) };
  }
  async verifyClient(
    clientId: string, opts: { commandId?: string; expectedRevision?: number } = {}, ctx: Context = BG,
  ): Promise<P.ExternalAgentVerifyClientResult> {
    const id = reqClientId(clientId);
    const cmdId = readNonEmptyString(opts.commandId)?.slice(0, 180) ?? `verify-client-${randomUUID()}`;
    const key = `${id}:${cmdId}`;
    const cached = this.#receipts.get(key);
    if (cached) {
      const snap = await this.#d.harness.snapshot(KuloSettingsDoc, ctx);
      if (snap?.revisions.roles !== cached.settings.blocks.roles.revision || snap?.externalClients?.[id]?.verifiedAt !== cached.verifiedAt) {
        adminErr(409, "原验证记录已失效，请刷新后重新验证。");
      }
      return cloneDurable(cached);
    }
    const { existing, detection, rolesRevision } = await this.#probe(id, { mode: "verify", expectedRevision: opts.expectedRevision }, ctx);
    const nonce = `KULO_AGENT_VERIFY_${sha(`verify-client:${id}:${cmdId}`, 24)}`;
    const ev = await this.verifyRoundtrip({
      id: `agent-client-verify-${sha(id, 16)}`, revision: Math.max(1, rolesRevision),
      clientId: "external-client-verify", settingsRevision: rolesRevision,
      binding: compact({ ...bindingFromExternalClient(existing), version: detection.version, capabilities: detection.capabilities }),
      label: existing.label ?? existing.kind, whenToUse: "Verification roundtrip", prompt: "Verification roundtrip",
      readOnly: false, allowSubagents: false, detection, updatedAt: Date.now(),
    }, nonce);
    const verifiedAt = Date.now();
    const version = ev.version ?? detection.version;
    const { view, enabledRoleIds } = await this.#commitPatch(id, existing, detection, {
      version: version ?? existing.version, verifiedAt, expectedRevision: rolesRevision, enableIfUnverified: true,
      conflictMsg: "验证期间配置已变动。", summary: (k) => `完成外部客户端连接验证（${k}）`,
    }, ctx);
    const result: P.ExternalAgentVerifyClientResult = compact({
      clientId: id, verifiedAt, verificationLevel: "roundtrip" as const, version, modelsCount: detection.models.length, enabledRoleIds, settings: view,
    });
    this.#receipts.set(key, cloneDurable(result));
    if (this.#receipts.size > 128) this.#receipts.delete(this.#receipts.keys().next().value!);
    return result;
  }
  async renameClient(clientId: string, label: string, expectedRevision?: number, ctx: Context = BG) {
    const id = reqClientId(clientId);
    const clean = typeof label === "string" ? label.trim() : "";
    if (!clean || clean.length > 120 || /[\x00-\x1f\x7f]/.test(clean)) adminErr(400, "请输入 1 至 120 字符的有效名称。");
    const { view } = await this.#commitSettings(ctx, async (_tx, doc) => {
      const clients = P.deriveConnectedExternalClients(doc.roles, doc.externalClients);
      const existing = clients.find((c) => c.id === id);
      if (!existing) adminErr(400, "外部客户端尚未连接。");
      const now = Date.now();
      const upsert = doc.externalClients?.[id] ? undefined : { [id]: { ...existing, label: clean, updatedAt: now } };
      applySettingsBlockUpdate(doc, "roles", expectedRevision ?? doc.revisions.roles, doc.roles, {
        externalAgents: true,
        ...(upsert ? { upsertClients: upsert } : { clientPatches: { [id]: { label: clean, updatedAt: now } } }),
        summaryOverride: `重命名外部客户端（${clean}）`,
      });
    });
    const client = view.externalClients?.[id] ?? P.deriveConnectedExternalClients(view.blocks.roles.value, view.externalClients).find((c) => c.id === id);
    if (!client) adminErr(400, "外部客户端尚未连接。");
    return { settings: view, client };
  }
  async removeClient(clientId: string, expectedRevision?: number, ctx: Context = BG) {
    const id = reqClientId(clientId);
    const { view } = await this.#commitSettings(ctx, async (tx, doc) => {
      const boundIds = Object.entries(doc.roles).filter(([, r]) => isRoleBound(r, id)).map(([k]) => k);
      if (!doc.externalClients?.[id] && !boundIds.length) adminErr(400, "外部客户端尚未连接。");
      const directId = P.directExternalClientRoleId(id);
      const tasks = await tx.doc(KuloStateDoc);
      const active = Object.values(tasks.tickets).some((t) =>
        isTicketUnfinished(t) && (boundIds.includes(t.role) || t.role === directId || (t.externalExecution && P.externalClientConnectionId(t.externalExecution.binding) === id)),
      );
      if (active) adminErr(409, "请先停止该客户端下未结束任务。");
      const chat = doc.model.mainBrain;
      const removedKind = doc.externalClients?.[id]?.kind;
      const nextRoles = cloneDurable(doc.roles);
      for (const rid of boundIds) {
        const r = nextRoles[rid];
        if (!r) continue;
        for (const k of DETACH_KEYS) delete r[k];
        r.thinkingLevel = "auto";
      }
      applySettingsBlockUpdate(doc, "roles", expectedRevision ?? doc.revisions.roles, nextRoles, {
        externalAgents: true, removeClientIds: [id], summaryOverride: `移除外部客户端连接（${id}）`,
      });
      // With no substitute configured, reopen the first-chat choice. Never silently switch to an API.
      if (chat && !doc.model.defaultModel.trim() && (chat.clientId === id ||
        (!chat.clientId && removedKind && P.parseMainBrainProviderId(chat.provider) === removedKind
          && !Object.values(doc.externalClients ?? {}).some(c => c.kind === removedKind)))) {
        applySettingsBlockUpdate(doc, "model", doc.revisions.model, { mainBrain: null });
      }
    });
    return { settings: view };
  }
  async verifyRoundtrip(draft: P.AgentConfigurationDraft, nonce: string, guard?: () => Promise<unknown>): Promise<{ sessionId?: string; version?: string }> {
    const { envManager, connectionManager } = this.#d;
    const roundtripErr = (msg: string) =>
      new KuloHttpError(409, "agent_roundtrip_failed", connectionManager.redact(msg) || "连接测试失败。");
    if (P.isHubRemoteAgentBinding(draft.binding)) {
      await guard?.();
      const check = await this.#reqExt(P.HUB_REMOTE_ENV_ID, compact({
        operation: "probe" as const, binding: draft.binding, modelId: readNonEmptyString(draft.modelId),
      }));
      await guard?.();
      if (check.type !== "detection" || !check.detection.installed || check.detection.error) {
        throw roundtripErr(check.type === "detection" ? (check.detection.error || "云端连接探测失败。") : "云端连接探测结果无效。");
      }
      if (check.detection.authenticated === false) {
        throw roundtripErr(check.detection.error || "云端智能体凭据尚未配置或无效。");
      }
      return { version: check.detection.version ?? draft.detection?.version };
    }
    const env = envManager.getEnvDescriptor(draft.binding.envId);
    if (!env?.online || !env.rootDir) throw roundtripErr("连接测试需要在线执行设备。");
    const id = `agent-setup-${sha(`${draft.id}:${draft.revision}:${nonce}`, 24)}`;
    const requestId = `${id}:verify`;
    const verifyModelId = readNonEmptyString(draft.modelId)
      ?? (draft.binding.kind === "codex"
        ? (draft.detection?.models?.find((m) => m.isDefault)?.id ?? draft.detection?.models?.[0]?.id)
        : undefined);
    const reqExt = async (req: Parameters<EnvManager["requestExternalAgent"]>[1]) => {
      try {
        return await this.#reqExt(env.id, req);
      } catch (err) {
        if (err instanceof KuloHttpError) throw err;
        throw roundtripErr(err instanceof Error ? err.message : String(err));
      }
    };
    await guard?.();
    const account = probeAccount(draft.detection);
    const exact = account && draft.detection?.capabilities.mainBrain && env.capabilities?.includes(P.EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY)
      && P.isExactModelId(verifyModelId) ? { accountRef: account, modelId: verifyModelId, version: draft.detection.version! } : undefined;
    let res = await reqExt(compact({
      operation: "run" as const, binding: draft.binding, modelRequirement: exact, taskId: id, runEpoch: draft.revision, requestId,
      prompt: `Authorized external client connectivity check. Reply with the exact verification token below only—do not call tools or read/modify any files:\n${nonce}`,
      cwd: (env.platform === "win32" ? path.win32 : path.posix).join(env.rootDir, "table", id),
      modelId: verifyModelId, thinkingLevel: draft.thinkingLevel, readOnly: !!exact, allowSubagents: false, timeoutMs: 60_000,
    }));
    if (res.type !== "run") throw roundtripErr("未返回测试执行标识。");
    const deadline = Date.now() + 60_000;
    const match = (raw: string) => {
      const c = raw.trim().replace(/^```(?:[a-zA-Z0-9_-]+)?\s*\n?([\s\S]*?)\n?```$/, "$1").trim();
      return c.replace(/^(?:\*\*|__|`|["'「『“‘])+/, "").replace(/(?:\*\*|__|`|["'」』”’.,!。！])+$/, "").trim() === nonce;
    };
    try {
      while (["starting", "running", "waiting"].includes(res.run.state) && Date.now() < deadline) {
        if (res.run.clarifications?.length) throw roundtripErr("通信测试请求了额外输入，未自动回答。");
        if (res.run.permissions.length) throw roundtripErr("通信测试请求了额外工具授权，未自动批准。");
        await new Promise((r) => setTimeout(r, 200));
        await guard?.();
        res = await reqExt({ operation: "inspect", runId: requestId });
        if (res.type !== "run") throw roundtripErr("测试执行状态无效。");
      }
      if (res.run.state !== "completed" || !match(res.run.text)) throw roundtripErr(res.run.error || "客户端未确认正确测试回复。");
      if (exact && res.run.confirmedModelId !== exact.modelId) throw roundtripErr("客户端未确认测试使用的型号，请重新连接。");
      if (account) {
        await guard?.();
        const check = await reqExt(compact({ operation: "probe" as const, binding: draft.binding, modelId: verifyModelId }));
        await guard?.();
        if (check.type !== "detection" || probeAccount(check.detection) !== account
          || check.detection.version !== draft.detection?.version || check.detection.executable !== draft.detection?.executable) {
          const current = (await this.#d.harness.snapshot(KuloSettingsDoc, BG))?.externalClients?.[P.externalClientConnectionId(draft.binding)];
          if (current?.accountRef === account && sameClientBinding(current, draft.binding)) await this.#revokeAccount(current, draft.settingsRevision, BG);
          throw roundtripErr("通信测试期间账号或版本发生变化，请重新验证。");
        }
      }
      return { sessionId: res.run.sessionId, version: draft.detection?.version };
    } finally {
      await this.#reqExt(env.id, { operation: "close", runId: requestId, discardStaged: true }).catch(() => {});
    }
  }
}

const BUILTIN_ACP_IDS = new Set([
  "codex-acp", "claude-acp", "antigravity-acp", "grok-build", "cursor",
  "opencode", "opencode-v2", "gemini", "kiro", "github-copilot-cli",
]);
let cachedReg: { fetchedAt: number; templates: P.AcpRegistryTemplate[] } | undefined;

const cleanRegText = (v: unknown, max: number) => {
  const t = readNonEmptyString(v, max);
  return t && !/[\x00-\x1f\x7f]/.test(t) ? t : undefined;
};
function binaryBasename(cmd: string) {
  const base = cleanRegText(cmd, Number.POSITIVE_INFINITY)?.replace(/\\/g, "/").split("/").filter(Boolean).at(-1);
  return base && base !== "." && base !== ".." && /^[A-Za-z0-9._-]{1,128}$/.test(base) && !P.isBlockedCustomAcpExecutableName(base) ? base : undefined;
}
const cloneTemplates = (list: readonly P.AcpRegistryTemplate[]) => list.map((i) => ({ ...i, suggestedArgs: [...i.suggestedArgs] }));

export function parseAcpRegistryPayload(raw: unknown): P.AcpRegistryTemplate[] {
  const agents = asRecord(raw)?.agents;
  if (!Array.isArray(agents)) return [];
  const osKey = ({ darwin: "darwin", win32: "windows" } as Record<string, string>)[process.platform] ?? "linux";
  const archKey = ({ arm64: "aarch64", x64: "x86_64" } as Record<string, string>)[process.arch] ?? process.arch;
  const platKey = `${osKey}-${archKey}`;
  const seen = new Set<string>();
  const templates: P.AcpRegistryTemplate[] = [];
  for (const item of agents) {
    if (templates.length >= 120) break;
    const e = asRecord(item);
    const dist = asRecord(e?.distribution);
    const id = cleanRegText(e?.id, 64)?.toLowerCase();
    const name = cleanRegText(e?.name, 120);
    const version = cleanRegText(e?.version, 64);
    if (!id || !name || !version || !dist || seen.has(id) || BUILTIN_ACP_IDS.has(id) || !P.isValidCustomAcpAgentRef(id)) continue;
    const binMap = asRecord(dist.binary);
    const bin = asRecord(binMap?.[platKey]) ?? (binMap ? asRecord(Object.values(binMap)[0]) : undefined);
    const pkg = asRecord(dist.npx) ?? asRecord(dist.uvx);
    const suggestedBinary = bin ? (typeof bin.cmd === "string" ? binaryBasename(bin.cmd) : undefined) : pkg ? id : undefined;
    const rawArgs = (bin ?? pkg)?.args;
    const args = suggestedBinary ? P.validateCustomAcpArgs(Array.isArray(rawArgs) ? rawArgs : []) : undefined;
    if (!suggestedBinary || !args?.ok) continue;
    seen.add(id);
    templates.push(compact({
      id, name, version, description: cleanRegText(e?.description, 240),
      suggestedArgs: args.value, suggestedBinary, requiresLocalInstall: !bin,
    }));
  }
  return templates.sort((a, b) => a.name.localeCompare(b.name));
}

export async function fetchAcpRegistryTemplates(
  options?: { forceRefresh?: boolean; fetchImpl?: typeof fetch },
): Promise<{ templates: P.AcpRegistryTemplate[]; fetchedAt: number }> {
  const now = Date.now();
  const fb = () => ({ templates: cloneTemplates(cachedReg?.templates ?? []), fetchedAt: cachedReg?.fetchedAt ?? 0 });
  if (!options?.forceRefresh && cachedReg && now - cachedReg.fetchedAt < 300_000) return fb();
  try {
    const res = await (options?.fetchImpl ?? fetch)("https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json", {
      method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return fb();
    const text = res.body ? await readBoundedResponseText(res, 1 << 20) : await res.text();
    if (Buffer.byteLength(text, "utf8") > 1 << 20) throw new Error("ACP registry payload exceeds size limit");
    const parsed = parseAcpRegistryPayload(JSON.parse(text));
    cachedReg = { fetchedAt: now, templates: parsed };
    return { templates: cloneTemplates(parsed), fetchedAt: now };
  } catch {
    return fb();
  }
}
