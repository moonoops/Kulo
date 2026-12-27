import { randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantDoc } from "./assistant-state.js";
import { disconnectAssistantDeviceConnection, readAssistantDeviceConnection } from "./assistant-device-connections.js";
import { sha256 } from "./capability-helpers.js";
import { getConnectionApplication } from "./connection-applications.js";
import type { ConnectionHostScan } from "./connection-execution.js";
import { accessFields, textHasSecret, type StoredConnection } from "./connection-fields.js";
import {
  clearDeviceSshTrust, discoverDeviceSshHosts, executeDeviceSshConnection, resolveSshEnvStatus,
  testDeviceSshConnection, trustDeviceSshConnection, type DeviceSshHostDeps,
} from "./device-ssh-credentials.js";
import { KuloHttpError } from "./core/errors.js";
import type { HubRuntime } from "./core/hub-runtime.js";
import { SerialQueue } from "./core/json-store.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import type { DeviceConnectionHost } from "./device-connection-record.js";

type Candidate = P.DeviceConnectorCandidate;
type Pending = { owner: string; deviceId: string; candidate: Candidate; session: string; expiresAt: number };
type Status = P.ConnectionRecordView["deviceStatus"];
const native = (driver: string): driver is "messages" | "mail" => driver === "mail" || driver === "messages";
const dedicated = (d: string): d is "home-assistant" | "apple-health" => d === "home-assistant" || d === "apple-health";
const session = (e: P.EnvNodeDescriptor) => JSON.stringify([e.id, e.connectedAt, e.identityPublicKey, e.clusterEpoch]);
const error = (code: string, message: string, status = 409) => new KuloHttpError(status, "connection_" + code, message);
const stale = () => error("candidate_expired", "设备或账号已变化，请重新添加连接。");
const invalid = () => error("application_action_invalid", "此连接不支持该操作或参数。", 400);
const noAccess = () => error("auth_required", "请在绑定的设备上检查应用登录与授权。");
const identity = (driver: string, label?: string) => sha256(JSON.stringify([driver, label ?? null]));
const asOutput = (data: unknown): P.ConnectionUseResult => {
  const output = JSON.stringify(data);
  if (!output || output.length > 1_000_000) throw error("invalid_response", "连接返回的数据无效或过长。", 502);
  return { kind: "app", output };
};
const actions = { spark_emails: "list_emails", spark_search: "search", spark_thread: "read_thread", spark_events: "list_events" } as const;
const idFields = ["gh", "lark-cli", "spark-mail", "messages", "mail", "macos-notifications"];
const safeCodes = new Set(["timeout", "account_changed", "auth_required", "cli_missing", "env_offline", "env_disconnected", "connectors_unsupported", "invalid_request", "result_unverified", "discovery_failed", "activation_failed", "invalid_response"]);

/** Discovery never grants access. Bind and execute both check the authenticated device session. */
export class HubDeviceConnections implements DeviceConnectionHost {
  readonly #pending = new Map<string, Pending>();
  readonly #queue = new SerialQueue();
  readonly #failures = new Map<string, Status>();
  #notifications?: { enabled: boolean; mutedApps: string[] };
  constructor(private readonly hub: HubRuntime) { hub.connectionManager.setDeviceHost(this); }
  get cm() { return this.hub.connectionManager; }
  get em() { return this.hub.envManager; }
  #sshDeps = (): DeviceSshHostDeps => ({
    em: this.em,
    isClusterDeviceOnline: (envId) => {
      const cluster = this.hub._rt.deviceController?.view();
      return !cluster || (cluster.enabled && cluster.devices.some((d) => d.id === envId && d.status === "online"));
    },
    listSshRecords: () => this.cm.listSshConnectionRecords(),
    assertHubOpen: () => {
      if (this.hub._rt.closed || this.hub.isHandoverBarrierActive) throw stale();
    },
  });
  discoverSshHosts(envId?: string, signal?: AbortSignal) {
    return discoverDeviceSshHosts(this.#sshDeps(), envId, signal);
  }
  assertSshDevice(deviceId: string): void {
    const st = resolveSshEnvStatus(this.#sshDeps(), deviceId);
    if (st.status) {
      throw error(st.status === "offline" ? "device_offline" : "device_unsupported",
        st.status === "offline" ? "所在设备当前离线，请联网后重试。" : "所在设备暂不支持读取 ~/.ssh 配置，请更新该设备上的 Kulo。");
    }
  }
  testSsh(record: StoredConnection, options: { rescan?: boolean; signal?: AbortSignal }) {
    return testDeviceSshConnection(this.#sshDeps(), record, options);
  }
  trustSsh(record: StoredConnection, scan: ConnectionHostScan, signal?: AbortSignal) {
    return trustDeviceSshConnection(this.#sshDeps(), record, scan, signal);
  }
  clearSshTrust(record: StoredConnection) {
    return clearDeviceSshTrust(this.#sshDeps(), record);
  }
  executeSsh(record: StoredConnection, operation: Extract<P.ConnectionUseOperation, { kind: "ssh" }>, options: { signal: AbortSignal; assertGrant: () => void }) {
    return executeDeviceSshConnection(this.#sshDeps(), record, operation, options);
  }
  #log(deviceId: string, driver: string, code?: string, stage = "execute") {
    console.warn("[KuloConnector]", new Date().toISOString(), stage, sha256(deviceId).slice(0, 12), driver, code && safeCodes.has(code) ? code : "unavailable");
  }
  #status(env?: P.EnvNodeDescriptor): Status {
    if (!env?.online) return "offline";
    if (env.kind !== "local") {
      const cluster = this.hub._rt.deviceController?.view();
      if (cluster && (!cluster.enabled || !cluster.devices.some(d => d.id === env.id && d.status === "online"))) return "offline";
      if (env.kind !== "reverse-ws" || env.executionKind !== "pi-env") return "unsupported";
    }
    if (!env.capabilities.includes(P.DEVICE_CONNECTORS_CAPABILITY) || !["darwin", "win32", "linux"].includes(env.platform)) return "unsupported";
  }
  sessionFor(deviceId: string): string | undefined {
    const env = this.em.getEnvDescriptor(deviceId);
    if (!env || this.#status(env) || this.hub._rt.closed || this.hub.isHandoverBarrierActive) return;
    return session(env);
  }
  #current(id: string, expected?: string) {
    const env = this.em.getEnvDescriptor(id);
    if (!env || this.#status(env) || (expected && session(env) !== expected) || this.hub._rt.closed || this.hub.isHandoverBarrierActive) throw stale();
    return env;
  }
  #notificationStatus(id: string): Status {
    const sensor = this.em.getConnectorStatuses().find(s => s.envId === id && s.driverId === "macos-notifications");
    if (sensor?.enabled && sensor.permission !== "granted") return "needs_auth";
  }
  decorate(rec: StoredConnection, view: P.ConnectionRecordView, pausedOwner?: string): P.ConnectionRecordView {
    if (P.isDeviceConfigSsh(rec)) {
      const st = resolveSshEnvStatus(this.#sshDeps(), rec.sshDeviceId);
      const deviceName = this.#label(st.deviceName, 256) || st.envId;
      return compact({ ...view, deviceId: st.envId, deviceName, transport: "ssh" as const, deviceStatus: st.status });
    }
    const deviceId = pausedOwner ?? view.deviceId ?? this.em.localEnvId, env = this.em.getEnvDescriptor(deviceId);
    const deviceName = this.#label(env?.name, 256) || view.deviceName || (deviceId === this.em.localEnvId ? "Hub" : deviceId);
    const transport = view.transport ?? (rec.kind === "mcp" ? "mcp" : rec.kind === "ssh" ? "ssh" : native(rec.appId ?? "") ? "native" : "api");
    let deviceStatus = pausedOwner ? "paused" as const : view.deviceStatus;
    if (view.driverId && !dedicated(view.driverId)) {
      const issue = view.driverId === "macos-notifications" ? this.#notificationStatus(deviceId) : this.#failures.get(view.id);
      deviceStatus = this.#status(env) ?? issue ?? (deviceStatus === "offline" || deviceStatus === "unsupported" ? undefined : deviceStatus);
    }
    return compact({ ...view, deviceId, deviceName, transport, deviceStatus, accountLabel: view.accountLabel ?? rec.username });
  }
  #label(v: unknown, limit: number) {
    if (typeof v !== "string" || v.length > limit || !v.trim() || /[\x00-\x1f\x7f]/.test(v) || textHasSecret(v, this.cm.knownSecrets)) return;
    return v.trim();
  }
  #candidate(raw: unknown, env: P.EnvNodeDescriptor): Candidate | undefined {
    const data = asRecord(raw), driver = data?.driverId;
    if (!data || typeof driver !== "string" || !idFields.includes(driver) || typeof data.ready !== "boolean") return;
    if (env.platform !== "darwin" && !["gh", "lark-cli"].includes(driver)) return;
    const driverId = driver as Candidate["driverId"];
    if (native(driverId) || driverId === "macos-notifications") return { driverId, ready: !native(driverId) };
    const profile = driverId === "lark-cli" ? this.#label(data.profile, 64) : undefined;
    if (driverId === "lark-cli" && (!profile || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile))) return;
    const fp = data.accountFingerprint, accountFingerprint = typeof fp === "string" && /^[a-f0-9]{64}$/.test(fp) ? fp : undefined;
    return compact({ driverId, profile, accountFingerprint, accountLabel: this.#label(data.accountLabel, 256), ready: data.ready && !!accountFingerprint });
  }
  async #scan(env: P.EnvNodeDescriptor, only?: Candidate["driverId"], signal?: AbortSignal) {
    const expected = session(env);
    const result = await this.em.callConnector(env.id, compact({ driverId: "device" as const, action: "discover" as const, driverIds: only ? [only] : undefined }), 8_000, signal);
    signal?.throwIfAborted();
    this.#current(env.id, expected);
    if (!result.ok || !Array.isArray(result.data)) {
      this.#log(env.id, "device", result.code, "discover");
      throw noAccess();
    }
    return result.data.slice(0, 32).flatMap(r => {
      const row = this.#candidate(r, env);
      return row && (!only || row.driverId === only) ? [row] : [];
    });
  }
  async discover(owner: string, signal?: AbortSignal): Promise<P.ConnectionCandidate[]> {
    signal?.throwIfAborted();
    const usable = this.em.listEnvs().filter(e => !this.#status(e));
    const results = await Promise.all(usable.map(async env => {
      try { return await this.#scan(env, undefined, signal); }
      catch (cause) {
        signal?.throwIfAborted();
        if (!(cause instanceof KuloHttpError)) this.#log(env.id, "device", "discovery_failed", "discover");
        return [];
      }
    }));
    signal?.throwIfAborted();
    for (const [key, pending] of this.#pending) if (pending.expiresAt < Date.now()) this.#pending.delete(key);
    const bound = this.cm.listDeviceConnections(), records = this.cm.listConnectionRecords(), seen = new Set<string>();
    return results.flatMap((rows, index) => rows.flatMap(candidate => {
      const env = usable[index]!, { driverId, accountLabel, profile, ready } = candidate;
      const key = JSON.stringify([env.id, driverId, profile]);
      if (seen.has(key) || bound.some(r => r.deviceId === env.id && r.driverId === driverId && (r.profile === (profile || "default") || r.accountFingerprint === candidate.accountFingerprint)) ||
        (native(driverId) && records.some(r => r.deviceId === env.id && r.appId === driverId))) return [];
      seen.add(key);
      const id = randomUUID();
      if (this.#pending.size >= 1024) this.#pending.delete(this.#pending.keys().next().value!);
      const expiresAt = Date.now() + 180_000;
      this.#pending.set(id, { owner, deviceId: env.id, candidate, session: session(env), expiresAt });
      return [compact({ id, expiresAt, deviceId: env.id, deviceName: this.#label(env.name, 256) ?? env.id, driverId, profile, accountLabel, ready })];
    }));
  }
  async #nativeAccount(deviceId: string, driverId: "mail" | "messages", requestPermission: boolean, signal?: AbortSignal) {
    const response = await this.em.callConnector(deviceId, { driverId, action: "probe", requestPermission }, requestPermission ? 75_000 : 12_000, signal);
    if (!response.ok || !isRecord(response.data)) {
      this.#log(deviceId, driverId, response.code, "probe");
      if (response.code === "connection_messages_full_disk_access_required" || response.code === "connection_app_automation_required") {
        throw new KuloHttpError(409, response.code, "请在原设备的系统设置中授权 Kulo。");
      }
      throw noAccess();
    }
    const label = this.#label(response.data.username, 256);
    if (response.data.username !== undefined && !label) throw noAccess();
    return label;
  }
  async bind(owner: string, body: P.ConnectionBindRequest, assertOwner?: () => void) {
    const item = this.#pending.get(body.candidateId);
    if (!item || item.expiresAt <= Date.now() || item.owner !== owner) throw stale();
    this.#pending.delete(body.candidateId);
    const { candidate, deviceId } = item, { driverId, profile } = candidate;
    const access = accessFields(body);
    if (access.remark && textHasSecret(access.remark, this.cm.knownSecrets)) throw invalid();
    const env = this.#current(deviceId, item.session);
    const fresh = (await this.#scan(env, driverId)).find(row => row.profile === profile && row.accountFingerprint === candidate.accountFingerprint);
    if (!fresh) throw stale();
    if (!native(driverId) && (!candidate.ready || !fresh.ready)) throw noAccess();
    const check = () => {
      assertOwner?.();
      if (item.expiresAt <= Date.now()) throw stale();
      this.#current(deviceId, item.session);
    };
    check();
    const accountLabel = native(driverId) ? await this.#nativeAccount(deviceId, driverId, true) : fresh.accountLabel;
    return this.#queue.run(async () => {
      check();
      const record = await this.cm.registerDevice({ driverId, deviceId, deviceName: this.#label(env.name, 256), profile: profile ?? "default",
        accountLabel, accountFingerprint: fresh.accountFingerprint ?? identity(driverId, accountLabel), ...access });
      try {
        check();
        await this.#sync(driverId);
        return this.cm.getConnectionRecord(record.id)!;
      } catch (cause) {
        this.#log(deviceId, driverId, "activation_failed", "bind");
        await this.hub._rt.connectionsBridge.removeConnection(record.id, record.revision);
        await this.#sync(driverId);
        throw cause;
      }
    });
  }
  update(id: string, patch: P.ConnectionAccessUpdate) {
    return this.#queue.run(() => this.hub._rt.connectionsBridge.updateAccess(id, patch));
  }
  remove(id: string, expectedRevision: number) {
    return this.#queue.run(async () => {
      const r = this.cm.listDeviceConnections().find(rec => rec.id === id);
      if (!r || r.revision !== expectedRevision) throw error("conflict", "连接已更新，请刷新后重试。");
      if (dedicated(r.driverId)) return disconnectAssistantDeviceConnection(this.hub, r);
      await this.hub._rt.connectionsBridge.removeConnection(id, expectedRevision);
      this.#failures.delete(id);
      await this.#sync(r.driverId);
    });
  }
  async #sync(driver: P.DeviceConnectionDriver) {
    const records = this.cm.listDeviceConnections().filter(r => r.driverId === driver), enabled = records.length > 0;
    if (driver === "lark-cli") await this.hub.configureAssistantLark({ enabled, selectedProfiles: records.map(r => r.id) });
    if (driver === "spark-mail") await this.hub.configureAssistantSpark({ enabled });
    if (driver === "macos-notifications") await this.hub.configureAssistantNotifications({ enabled });
  }
  notificationSources() { return this.cm.listDeviceConnections().filter(c => c.driverId === "macos-notifications"); }
  clusterChanged() {
    this.#pending.clear();
    if (this.#notifications) this.em.setConnectorConfig(this.notificationConfig(this.#notifications.enabled, this.#notifications.mutedApps));
  }
  notificationConfig(enabled: boolean, mutedApps: string[]): P.ConnectorSourceConfig {
    this.#notifications = { enabled, mutedApps: [...mutedApps] };
    const bindings = this.notificationSources();
    return { driverId: "macos-notifications", enabled, mutedApps, deviceIds: bindings.map(r => r.deviceId),
      deviceEpochs: Object.fromEntries(bindings.map(r => [r.deviceId, r.id])) };
  }
  acceptsNotification(envId: string, batch: P.ConnectorEventBatch) {
    const match = this.notificationSources().find(r => r.deviceId === envId);
    return !!match && !this.#status(this.em.getEnvDescriptor(envId)) && batch.streamId === "macos-notifications:" + envId && batch.sourceEpoch.startsWith(match.id + ":");
  }
  async migrateNotifications(enabled: boolean, mutedApps: string[], migrated?: boolean) {
    const env = this.em.getEnvDescriptor(this.em.localEnvId);
    if (enabled && !migrated && env?.platform === "darwin" && !this.hub._isLoopbackPaused() && !this.notificationSources().length) {
      await this.cm.registerDevice({ driverId: "macos-notifications", profile: "default", deviceId: env.id,
        deviceName: this.#label(env.name, 256), accountFingerprint: identity("macos-notifications") });
    }
    if (enabled && !migrated) await this.hub.harness.commit(async tx => {
      (await tx.doc(AssistantDoc)).notificationDevicesBound = true;
    }, BACKGROUND_CONTEXT);
    this.em.setConnectorConfig(this.notificationConfig(enabled, mutedApps));
  }
  async verify(r: P.DeviceConnection, signal: AbortSignal): Promise<Status> {
    const { driverId, deviceId } = r;
    if (dedicated(driverId)) {
      const res = await readAssistantDeviceConnection(this.hub, r, "status");
      const { status } = JSON.parse(res.output);
      return status === "connected" ? undefined : status;
    }
    const env = this.em.getEnvDescriptor(deviceId);
    if (!env || this.#status(env)) return this.#status(env);
    try {
      if (native(driverId)) {
        const account = await this.#nativeAccount(deviceId, driverId, false, signal);
        if (identity(driverId, account) !== r.accountFingerprint) return "needs_auth";
      } else if (driverId === "macos-notifications") return this.#notificationStatus(deviceId);
      else {
        const candidates = await this.#scan(env, driverId, signal);
        if (!candidates.some(c => c.ready && (c.profile ?? "default") === r.profile && c.accountFingerprint === r.accountFingerprint)) return "needs_auth";
      }
      signal.throwIfAborted();
      this.#current(deviceId, session(env));
      this.#failures.delete(r.id);
    } catch {
      signal.throwIfAborted();
      return this.#status(this.em.getEnvDescriptor(deviceId)) ?? "needs_auth";
    }
  }
  #checked(r: P.DeviceConnection, response: P.ConnectorCallResult) {
    if (response.ok && response.data !== undefined) return response.data;
    this.#log(r.deviceId, r.driverId, response.code);
    if (response.code === "result_unverified" || response.code === "connection_app_delivery_unknown") {
      throw error("result_unverified", "执行结果未确认，请先在原设备检查，避免重复操作。");
    }
    if (response.code === "invalid_request" || response.code === "connection_app_invalid_parameters") throw invalid();
    if (["account_changed", "auth_required", "cli_missing", "binding_mismatch"].includes(response.code ?? "")) {
      this.#failures.set(r.id, "needs_auth");
      throw noAccess();
    }
    throw error("execution_failed", "无法完成操作，请检查原设备和账号授权。", 502);
  }
  async #lark(record: P.DeviceConnection, action: string, params: Record<string, unknown>, signal: AbortSignal) {
    const { query, chatId, limit, hours } = params;
    if (Object.keys(params).some(k => !["query", "chatId", "limit", "hours"].includes(k)) ||
        (query !== undefined && (typeof query !== "string" || query.length > 2048)) ||
        (chatId !== undefined && (typeof chatId !== "string" || chatId.length > 256)) ||
        (limit !== undefined && typeof limit !== "number") || (hours !== undefined && typeof hours !== "number")) throw invalid();
    const input = { profile: record.id, chatId, query, limit, hours };
    if (action === "lark_chats") return this.hub.larkConnector.listChats(input, signal);
    if (action === "lark_read" && typeof chatId === "string") return this.hub.larkConnector.readChat({ ...input, chatId }, signal);
    if (action === "lark_search") return this.hub.larkConnector.searchMessages(input, signal);
    throw invalid();
  }
  async execute(r: P.DeviceConnection, op: P.ConnectionUseOperation, opts: Parameters<DeviceConnectionHost["execute"]>[2]): Promise<P.ConnectionUseResult> {
    if (op.kind !== "app" || typeof op.action !== "string" || (op.params !== undefined && !isRecord(op.params))) throw invalid();
    const { deviceId, driverId, accountFingerprint } = r, { action, params = {} } = op;
    if (dedicated(driverId)) return readAssistantDeviceConnection(this.hub, r, action, params);
    if (action === "status" && !Object.keys(params).length) return asOutput({ status: await this.verify(r, opts.signal) ?? "connected" });
    const env = this.#current(deviceId), expected = session(env);
    const assertActive = () => { opts.assertGrant(); this.#current(deviceId, expected); };
    let result: P.ConnectionUseResult;
    if (native(driverId)) {
      const definition = getConnectionApplication(driverId).actions.find(a => a.id === action);
      if (!definition) throw invalid();
      if (!definition.readOnly) {
        if (opts.readOnly) throw error("read_only", "只读任务不能执行写入操作。", 403);
        if (!r.accountLabel) throw noAccess();
        if (await this.verify(r, opts.signal)) throw noAccess();
        assertActive();
        await opts.onOutwardAction?.("app:" + driverId + ":" + action);
      }
      assertActive();
      const data = asRecord(this.#checked(r, await this.em.callConnector(deviceId, compact({ driverId, action: "execute" as const,
        expectedUsername: r.accountLabel, operation: compact({ kind: "app" as const, action, params }) }), 30_000, opts.signal)));
      if (data?.kind !== "app" || typeof data.output !== "string" || data.output.length > 1_000_000) throw invalid();
      result = { kind: "app", output: data.output };
    } else if (driverId === "gh" && (action === "list_issues" || action === "read_issue")) {
      result = asOutput(this.#checked(r, await this.em.callConnector(deviceId, { driverId, action, accountFingerprint, params }, 25_000, opts.signal)));
    } else if (driverId === "lark-cli") {
      const data = await this.#lark(r, action, params, opts.signal);
      if (data.ok !== true) throw noAccess();
      result = asOutput(data);
    } else if (driverId === "spark-mail" && Object.hasOwn(actions, action)) {
      result = asOutput(this.#checked(r, await this.hub.sparkMail.invokeRead(actions[action as keyof typeof actions], params, deviceId, opts.signal)));
    } else throw invalid();
    assertActive();
    this.#failures.delete(r.id);
    return result;
  }
}
