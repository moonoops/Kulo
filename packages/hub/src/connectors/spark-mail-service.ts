import { createHash } from "node:crypto";
import {
  DEVICE_CONNECTORS_CAPABILITY, SPARK_VERIFIED_BINDING_CAPABILITY, type DeviceConnection,
  type AssistantPendingActionBinding, type ConnectorCallRequest, type ConnectorCallResult, type EnvNodeDescriptor, type SparkConnectorSnapshot,
} from "@kulo/protocol";
import { asRecord, compact } from "../core/validation.js";

const SPARK_PRE_DISPATCH_CODES = new Set([
  "spark_unavailable", "spark_disabled", "invalid_request", "env_unavailable", "env_offline", "connectors_unsupported",
  "spark_binding_unsupported",
  "send_failed", "spark_cli_not_installed", "invalid_params", "unsupported_driver", "ENOENT", "EACCES",
  "binding_missing", "binding_mismatch", "account_binding_unverified", "spark_multi_account_ambiguous",
  "thread_not_found", "thread_binding_mismatch", "thread_account_unverified",
]);

export type SparkStatusSnapshot = SparkConnectorSnapshot & {
  connectionId?: string; connectionRevision?: number;
  accountId?: string;
  accountIds?: string[];
  accountFingerprint?: string;
};

export function extractSparkAccountIdsFromData(parsed: unknown): string[] {
  const obj = asRecord(parsed);
  if (Array.isArray(obj?.accountIds)) {
    const direct = obj.accountIds
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => v.trim().toLowerCase());
    if (direct.length) return [...new Set(direct)];
  }
  const list = Array.isArray(obj?.accounts) ? obj.accounts : Array.isArray(parsed) ? parsed : [];
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      ids.push(item.trim().toLowerCase());
      continue;
    }
    const rec = asRecord(item);
    if (!rec) continue;
    for (const key of ["email", "address", "accountId", "account_id", "id", "username"] as const) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        ids.push(val.trim().toLowerCase());
        break;
      }
    }
  }
  return [...new Set(ids)];
}

export const computeSparkAccountsFingerprint = (accountIds: readonly string[]): string | undefined =>
  accountIds.length ? createHash("sha256").update(JSON.stringify(accountIds)).digest("hex") : undefined;

export interface SparkMailServiceHost {
  listOnlineEnvs(): EnvNodeDescriptor[];
  connections?(): DeviceConnection[];
  sessionFor?(deviceId: string): string | undefined;
  callConnector(envId: string, request: ConnectorCallRequest, timeoutMs?: number, signal?: AbortSignal): Promise<ConnectorCallResult>;
  isEnabled(): Promise<boolean>;
  redact(text: string): string;
}

export class SparkMailService {
  readonly #host: SparkMailServiceHost;
  readonly #sessions = new WeakMap<SparkStatusSnapshot, string>();
  readonly #cachedByKey = new Map<string, { snap: SparkStatusSnapshot; cachedAt: number }>();

  constructor(host: SparkMailServiceHost) { this.#host = host; }
  invalidateCache(): void {
    this.#cachedByKey.clear();
  }
  #cache(key: string, snap: SparkStatusSnapshot): SparkStatusSnapshot {
    const now = Date.now();
    if (this.#cachedByKey.size > 256) this.#cachedByKey.clear();
    this.#cachedByKey.set(key, { snap, cachedAt: now });
    if (snap.envId && !this.#host.connections) this.#cachedByKey.set(`env:${snap.envId}`, { snap, cachedAt: now });
    return snap;
  }

  #candidateDesktopEnvs(targetEnvId?: string): EnvNodeDescriptor[] {
    const envs = this.#host.listOnlineEnvs().filter(
      (e) => e.online && (e.platform === "darwin" || e.platform === "win32") && e.executionKind !== "native-device",
    );
    const requested = targetEnvId?.trim();
    if (requested) {
      const exact = envs.find((e) => e.id === requested);
      return exact ? [exact] : [];
    }
    return [...envs].sort((a, b) => (a.kind === "local" ? -1 : b.kind === "local" ? 1 : a.name.localeCompare(b.name)));
  }

  #bindings(envId?: string) {
    return this.#host.connections?.().filter((r) => r.driverId === "spark-mail" && (!envId || envId === r.deviceId));
  }

  #current(snap: SparkStatusSnapshot) {
    const bindings = this.#bindings(snap.envId);
    if (!bindings) return true;
    if (this.#host.sessionFor && (!snap.envId || !this.#sessions.has(snap) || this.#sessions.get(snap) !== this.#host.sessionFor(snap.envId))) return false;
    const item = bindings[0];
    return bindings.length === 1 && item && item.id === snap.connectionId && item.revision === snap.connectionRevision &&
      item.accountFingerprint === snap.accountFingerprint;
  }

  async status(options: { force?: boolean; envId?: string; signal?: AbortSignal } = {}): Promise<SparkStatusSnapshot> {
    const enabled = await this.#host.isEnabled();
    const requested = options.envId?.trim() || undefined;
    const bindings = this.#bindings(requested);
    if (bindings && (!enabled || bindings.length !== 1)) return compact({
      enabled, available: false, envId: requested,
      error: bindings.length > 1 ? "请明确选择已连接的 Spark Mail 设备。" : "请先在连接中选择 Spark Mail 设备。",
    });
    const binding = bindings?.[0], targetEnvId = binding?.deviceId ?? requested;
    const session = binding && this.#host.sessionFor?.(binding.deviceId);
    if (binding && this.#host.sessionFor && !session) return { enabled, available: false, envId: targetEnvId, error: "Spark Mail 所在设备不可用。" };
    const cacheKey = binding ? JSON.stringify([binding.id, binding.revision, binding.deviceId, session]) : targetEnvId ? "env:" + targetEnvId : "__auto__";
    const hit = !options.force ? this.#cachedByKey.get(cacheKey) : undefined;
    if (hit && hit.snap.enabled === enabled && Date.now() - hit.cachedAt < 20_000) return hit.snap;
    const candidates = this.#candidateDesktopEnvs(targetEnvId);
    if (!candidates.length) {
      return this.#cache(cacheKey, compact({
        enabled, available: false, envId: targetEnvId,
        error: targetEnvId
          ? `指定的桌面设备（${targetEnvId}）当前离线或不可连接 Spark Mail。`
          : "没有在线的桌面设备可供连接 Spark Mail。",
      }));
    }
    let lastError: string | undefined;
    for (const env of candidates) {
      if (binding && env.kind !== "local" && !env.capabilities.includes(DEVICE_CONNECTORS_CAPABILITY)) {
        return { enabled, available: false, envId: env.id, error: "请更新 Spark Mail 所在设备上的 Kulo。" };
      }
      const res = await this.#host.callConnector(env.id, { driverId: "spark-mail", action: "status" }, 8_000, options.signal);
      const data = res.ok ? asRecord(res.data) : undefined;
      if (data) {
        const accountIds = extractSparkAccountIdsFromData(data);
        const rawCount = Math.max(
          typeof data.accountCount === "number" && Number.isFinite(data.accountCount) ? data.accountCount : 0,
          Array.isArray(data.accounts) ? data.accounts.length : 0,
          accountIds.length,
        );
        const accountId = rawCount === 1 && accountIds.length === 1 ? accountIds[0] : undefined;
        const accountFingerprint = computeSparkAccountsFingerprint(accountIds);
        const snap = compact({
          enabled, available: true, connectionId: binding?.id, connectionRevision: binding?.revision,
          envId: env.id, envName: env.name, accountFingerprint,
          accessTier: (data.accessTier as SparkConnectorSnapshot["accessTier"] | undefined) ?? "read",
          accountCount: rawCount,
          accountId, accountIds: accountIds.length ? accountIds : undefined,
        });
        if (session) this.#sessions.set(snap, session);
        if (binding && (rawCount !== accountIds.length || !this.#current(snap))) {
          return { enabled, available: false, envId: env.id, error: "Spark Mail 账号或连接已变更，请重新连接。" };
        }
        return this.#cache(cacheKey, snap);
      }
      lastError = res.error;
    }
    return this.#cache(cacheKey, compact({
      enabled, available: false, envId: candidates[0]?.id ?? targetEnvId, envName: candidates[0]?.name,
      error: lastError ? this.#host.redact(lastError).slice(0, 300) : undefined,
    }));
  }

  async invokeRead(
    action: "list_emails" | "search" | "read_thread" | "list_events",
    params: Record<string, unknown> = {}, preferredEnvId?: string, signal?: AbortSignal,
  ): Promise<ConnectorCallResult & { envId?: string; envName?: string }> {
    const snap = await this.status({ force: Boolean(this.#host.connections), envId: preferredEnvId, signal });
    if (!snap.available || !snap.envId) {
      const code = preferredEnvId && !this.#candidateDesktopEnvs(preferredEnvId).length ? "env_offline" : "spark_unavailable";
      return { ok: false, code, error: snap.error || "请检查 Spark Mail 的登录状态。" };
    }
    const revoked = () => ({ ok: false, code: "binding_mismatch", error: "Spark Mail 连接已变更，请重新选择。" });
    if (!snap.enabled || !this.#current(snap)) return revoked();
    const verified = snap.connectionId ? { ...params, expectedAccountFingerprint: snap.accountFingerprint } : params;
    const res = await this.#host.callConnector(snap.envId, { driverId: "spark-mail", action, params: verified }, 18_000, signal);
    signal?.throwIfAborted();
    if (!await this.#host.isEnabled() || !this.#current(snap)) return revoked();
    return { ...res, envId: snap.envId, envName: snap.envName, ...(res.error ? { error: this.#host.redact(res.error) } : {}) };
  }

  /** Strictly executed ONLY after explicit L2 user confirmation (`confirm_action`). Never auto-sends or switches devices. */
  async executeConfirmedDraft(
    params: { replyToThreadId?: string; to?: string; subject?: string; body: string },
    boundEnvId?: string,
    binding?: AssistantPendingActionBinding,
  ): Promise<ConnectorCallResult & { envId?: string; preDispatch?: boolean }> {
    if (!(await this.#host.isEnabled())) {
      return { ok: false, code: "spark_disabled", preDispatch: true, error: "Spark Mail 连接器未启用，已拒绝创建草稿。" };
    }
    const targetEnvId = (binding?.envId ?? boundEnvId)?.trim();
    if (!targetEnvId) {
      return { ok: false, code: "binding_missing", preDispatch: true, error: "邮件草稿确认卡未绑定目标桌面设备，已拒绝执行。" };
    }
    if (binding?.envId && boundEnvId && binding.envId.trim() !== boundEnvId.trim()) {
      return { ok: false, code: "binding_mismatch", envId: targetEnvId, preDispatch: true, error: "邮件草稿目标设备绑定不一致，已拒绝执行。" };
    }
    const replyThread = params.replyToThreadId?.trim() || undefined;
    const boundThread = binding?.threadId?.trim() || undefined;
    if (binding && replyThread !== boundThread) {
      return { ok: false, code: "binding_mismatch", envId: targetEnvId, preDispatch: true, error: "邮件草稿回复线索与确认卡绑定不一致，已拒绝执行。" };
    }
    const exactEnv = this.#candidateDesktopEnvs(targetEnvId)[0];
    if (!exactEnv) {
      return {
        ok: false, code: "env_offline", envId: targetEnvId, preDispatch: true,
        error: `确认卡绑定的目标设备（${targetEnvId}）当前离线，拒绝静默切换到其他在线设备。`,
      };
    }
    if (exactEnv.kind !== "local" && !exactEnv.capabilities?.includes(SPARK_VERIFIED_BINDING_CAPABILITY)) {
      return {
        ok: false, code: "spark_binding_unsupported", envId: targetEnvId, preDispatch: true,
        error: `目标设备（${exactEnv.name}）客户端版本过旧，未声明 Spark 账号与线索强校验能力，已拒绝创建草稿。`,
      };
    }
    const expectedAccountId = binding?.accountId?.trim().toLowerCase();
    if (!expectedAccountId) {
      return {
        ok: false, code: "account_binding_unverified", envId: targetEnvId, preDispatch: true,
        error: "确认卡缺少已核验的唯一 Spark 账号绑定信息，已拒绝执行。",
      };
    }
    const snap = await this.status({ force: true, envId: targetEnvId });
    if (!snap.available || snap.envId !== targetEnvId) {
      return {
        ok: false, code: "spark_unavailable", envId: targetEnvId, preDispatch: true,
        error: snap.error || "Spark CLI 当前不可用，未能创建草稿。",
      };
    }
    if ((snap.accountCount ?? 0) > 1 || (snap.accountIds?.length ?? 0) > 1) {
      return {
        ok: false, code: "spark_multi_account_ambiguous", envId: targetEnvId, preDispatch: true,
        error: "目标设备登录了多个 Spark 账号，Spark CLI 无法指定唯一发件人，已拒绝创建草稿。",
      };
    }
    if ((snap.accountCount ?? 0) !== 1 || snap.accountIds?.length !== 1 || !snap.accountId) {
      return {
        ok: false, code: "account_binding_unverified", envId: targetEnvId, preDispatch: true,
        error: "无法核验目标设备当前唯一的 Spark 登录账号身份，已拒绝创建草稿。",
      };
    }
    if (snap.accountId !== expectedAccountId || (binding?.sourceVersion && snap.accountFingerprint && binding.sourceVersion !== snap.accountFingerprint)) {
      return {
        ok: false, code: "binding_mismatch", envId: targetEnvId, preDispatch: true,
        error: `目标设备上的 Spark 账号已变更（当前 ${snap.accountId}，已确认 ${expectedAccountId}），已拒绝创建草稿。`,
      };
    }
    if (this.#host.connections && (!this.#current(snap) || !binding?.sourceVersion || binding.connectionId !== snap.connectionId ||
        binding.connectionRevision !== snap.connectionRevision)) {
      return { ok: false, code: "binding_mismatch", envId: targetEnvId, preDispatch: true, error: "Spark Mail 连接已变更，请重新确认。" };
    }
    const res = await this.#host.callConnector(targetEnvId, {
      driverId: "spark-mail",
      action: "create_draft",
      params: compact({
        ...params,
        expectedAccountId,
        expectedAccountFingerprint: binding?.sourceVersion,
        expectedBody: params.body,
        requireAccountBinding: true,
      }),
    }, 18_000);
    return {
      ...res,
      envId: targetEnvId,
      ...(!res.ok ? { preDispatch: Boolean(res.code && SPARK_PRE_DISPATCH_CODES.has(res.code)) } : {}),
      ...(res.error ? { error: this.#host.redact(res.error) } : {}),
    };
  }
}
