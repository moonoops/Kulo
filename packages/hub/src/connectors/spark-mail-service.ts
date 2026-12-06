import type {
  ConnectorCallRequest, ConnectorCallResult, EnvNodeDescriptor, SparkConnectorSnapshot,
} from "@kulo/protocol";
import { asRecord, compact } from "../core/validation.js";

const SPARK_PRE_DISPATCH_CODES = new Set([
  "spark_unavailable", "invalid_request", "env_unavailable", "env_offline", "connectors_unsupported",
  "send_failed", "spark_cli_not_installed", "invalid_params", "unsupported_driver", "ENOENT", "EACCES",
]);

export interface SparkMailServiceHost {
  listOnlineEnvs(): EnvNodeDescriptor[];
  callConnector(envId: string, request: ConnectorCallRequest, timeoutMs?: number): Promise<ConnectorCallResult>;
  isEnabled(): Promise<boolean>;
  redact(text: string): string;
}

export class SparkMailService {
  readonly #host: SparkMailServiceHost;
  #cachedStatus: SparkConnectorSnapshot | null = null;
  #cachedAt = 0;

  constructor(host: SparkMailServiceHost) { this.#host = host; }
  invalidateCache(): void { this.#cachedStatus = null; this.#cachedAt = 0; }
  #cache(snap: SparkConnectorSnapshot): SparkConnectorSnapshot {
    this.#cachedStatus = snap; this.#cachedAt = Date.now(); return snap;
  }

  #candidateDesktopEnvs(preferredEnvId?: string): EnvNodeDescriptor[] {
    const envs = this.#host.listOnlineEnvs().filter(
      (e) => e.online && (e.platform === "darwin" || e.platform === "win32") && e.executionKind !== "native-device",
    );
    const exact = preferredEnvId ? envs.find((e) => e.id === preferredEnvId) : undefined;
    if (exact) return [exact, ...envs.filter((e) => e.id !== preferredEnvId)];
    return [...envs].sort((a, b) => (a.kind === "local" ? -1 : b.kind === "local" ? 1 : a.name.localeCompare(b.name)));
  }

  async status(options: { force?: boolean; envId?: string } = {}): Promise<SparkConnectorSnapshot> {
    const enabled = await this.#host.isEnabled();
    if (!options.force && this.#cachedStatus?.enabled === enabled && Date.now() - this.#cachedAt < 20_000) return this.#cachedStatus;
    const candidates = this.#candidateDesktopEnvs(options.envId);
    if (!candidates.length) return this.#cache({ enabled, available: false, error: "没有在线的桌面设备可供连接 Spark Mail。" });
    let lastError: string | undefined;
    for (const env of candidates) {
      const res = await this.#host.callConnector(env.id, { driverId: "spark-mail", action: "status" }, 8_000);
      const data = res.ok ? asRecord(res.data) : undefined;
      if (data) {
        return this.#cache({
          enabled, available: true, envId: env.id, envName: env.name,
          accessTier: (data.accessTier as SparkConnectorSnapshot["accessTier"] | undefined) ?? "read",
          accountCount: typeof data.accountCount === "number" ? data.accountCount : 0,
        });
      }
      lastError = res.error;
    }
    return this.#cache(compact({
      enabled, available: false, envId: candidates[0]?.id, envName: candidates[0]?.name,
      error: lastError ? this.#host.redact(lastError).slice(0, 300) : undefined,
    }));
  }

  async #invoke(
    action: ConnectorCallRequest["action"], params: Record<string, unknown>,
    opts: { force?: boolean; preferredEnvId?: string; unavailableError: string; trackPreDispatch?: boolean },
  ): Promise<ConnectorCallResult & { envId?: string; envName?: string; preDispatch?: boolean }> {
    const snap = await this.status({ force: opts.force, envId: opts.preferredEnvId });
    if (!snap.available || !snap.envId) {
      return {
        ok: false, code: "spark_unavailable", error: snap.error || opts.unavailableError,
        ...(opts.trackPreDispatch ? { preDispatch: true } : {}),
      };
    }
    const res = await this.#host.callConnector(snap.envId, { driverId: "spark-mail", action, params }, 18_000);
    return {
      ...res, envId: snap.envId, ...(opts.trackPreDispatch ? {} : { envName: snap.envName }),
      ...(opts.trackPreDispatch && !res.ok ? { preDispatch: Boolean(res.code && SPARK_PRE_DISPATCH_CODES.has(res.code)) } : {}),
      ...(res.error ? { error: this.#host.redact(res.error) } : {}),
    };
  }

  invokeRead(
    action: "list_emails" | "search" | "read_thread" | "list_events",
    params: Record<string, unknown> = {}, preferredEnvId?: string,
  ): Promise<ConnectorCallResult & { envId?: string; envName?: string }> {
    return this.#invoke(action, params, {
      preferredEnvId,
      unavailableError: "Spark CLI 未就绪，请打开 Spark Desktop 并在「设置 → AI Agents → Setup CLI」启用。",
    });
  }

  /** Strictly executed ONLY after explicit L2 user confirmation (`confirm_action`). Never auto-sends. */
  executeConfirmedDraft(
    params: { replyToThreadId?: string; to?: string; subject?: string; body: string },
    preferredEnvId?: string,
  ): Promise<ConnectorCallResult & { envId?: string; preDispatch?: boolean }> {
    return this.#invoke("create_draft", params, {
      force: true, preferredEnvId, trackPreDispatch: true,
      unavailableError: "Spark CLI 当前不可用，未能创建草稿。",
    });
  }
}
