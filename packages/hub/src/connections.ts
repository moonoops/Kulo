import { createHash, randomUUID } from "node:crypto";
import type { McpTransport } from "@earendil-works/pi-mcp";
import {
  isDeviceConfigSsh, redactDeviceInvitationText, redactSensitiveText,
  type ConnectionAccessUpdate, type ConnectionAccessRequest, type ConnectionDescribeRequest, type ConnectionPrepareRequest,
  type ConnectionRecordView, type ConnectionSaveRequest, type ConnectionSecrets, type ConnectionSetupInput,
  type ConnectionTestResult, type ConnectionUseOperation, type ConnectionUseResult,
  type ConnectionWorkspaceSnapshot, type ExecutionTrustMode,
} from "@kulo/protocol";
import { AbortTracker, cloneDoc, errCode, raiseHttp, sha256, vals } from "./capability-helpers.js";
import { COMPOSIO_PRESET_ID, createComposioSession } from "./composio-bridge.js";
import {
  LocalConnectionApplications, getConnectionApplication, matchesAppIdentity, probeAppForSave, probeApplicationViews,
  type ApplicationProbeCacheEntry, type ConnectionApplicationBackend,
} from "./connection-applications.js";
import {
  LocalConnectionExecutor, applySshOrHttpTestOutcome, resolveSshDeviceCredential, runSshOrHttpTest,
  type ConnectionExecutionBackend, type ConnectionHostScan,
} from "./connection-execution.js";
import {
  ConnectionAccessBook, MAX_CONNECTION_RECORDS, accessFields, binding, buildChatSaveRequests, buildConnectionView,
  buildPreparedInput, buildSavedConnection, checkPreSaveConstraints, credentialKey, formatChatSaveReceipt,
  identifier, isAppInputError, isLocalBoundMcp, isMcpHttpOAuth,
  outwardActionLabel, parseChatIngress, prepareSaveDraft, rememberVaultEntry, resolveSaveSecrets,
  textField, textHasSecret, validateCancelInput, validateDescribeInput, validateSubmitInput,
  validateUsePreflight, vaultSecretValues, normalizeFields, type ConnectionDocument, type StoredConnection,
} from "./connection-fields.js";
import { loadConnectionsDocument, persistConnectionsDocument } from "./connection-storage.js";
import { deviceBinding, deviceRecord, type DeviceConnectionHost, type VerifiedDeviceInput } from "./device-connection-record.js";
import { LocalConnectionVault, hasRequiredStartupSecrets } from "./connection-vault.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { McpConnectionPool, type McpDiscoverySnapshot, type McpTransportFactoryContext } from "./mcp-connections.js";
import { closeMcpHttpAgents } from "./mcp-fetch.js";
import { McpOAuthRefreshLockManager, McpOAuthSessionManager, mcpOAuthVaultRef, parseMcpOAuthVaultEntry } from "./mcp-oauth.js";
import { MCP_PRESET_CATALOG } from "./mcp-presets.js";

export type { ConnectionTestResult };
export interface ResolvedDeviceSshCredential { connection: ConnectionRecordView; secrets: ConnectionSecrets; knownHostsPath: string; revision: number }
export type DeviceSshConnectionEvent = { type: "identity-changed" | "credentials-rotated" | "host-mismatch" | "verified"; connectionId: string };
export interface ConnectionVault extends Pick<LocalConnectionVault, "get" | "set" | "delete" | "entries" | "ready"> {
  refs?(): Promise<string[]>; storedRefs?(): Promise<string[]>;
}
export interface ConnectionTextReceipt { text: string; connectionIds: string[]; saved: boolean }

const MAX_INPUT_AGE = 30 * 60_000, MSG_TEST_CONFLICT = "连接已被修改，请重新测试。";
function fail(msg: string, code = "invalid_connection", status = 400): never {
  return raiseHttp(status, code, msg);
}
function check(cond: unknown, msg: string, code = "invalid_connection", status = 400): asserts cond {
  if (!cond) fail(msg, code, status);
}
const mcpPatch = (d: McpDiscoverySnapshot, verified = false) =>
  compact({ ...(verified ? { status: "verified" as const, error: undefined, updatedAt: Date.now() } : {}), mcpServerName: d.serverName, mcpTools: d.tools, mcpToolsUpdatedAt: d.updatedAt });

/** Public records contain descriptions and opaque references; only the vault contains authentication material. */
export class KuloConnections {
  readonly #stateDir: string;
  readonly #vault: ConnectionVault;
  readonly #executor: ConnectionExecutionBackend;
  readonly #applications: ConnectionApplicationBackend;
  readonly #platform: NodeJS.Platform;
  readonly #onChanged?: () => void | Promise<void>;
  readonly #mcpLocks: McpOAuthRefreshLockManager;
  readonly #mcpBaseFetch?: typeof fetch;
  readonly #mcpPool: McpConnectionPool;
  readonly mcpOAuth: McpOAuthSessionManager;
  readonly #queue = new SerialQueue();
  readonly #access = new ConnectionAccessBook();
  readonly #known = new Set<string>();
  readonly #scans = new Map<string, { revision: number; value: ConnectionHostScan; at: number }>();
  readonly #tracker = new AbortTracker<{ ticketId: string; connectionId: string }>();
  readonly #updating = new Set<string>();
  readonly #mcpOAuthAuthorized = new Set<string>();
  readonly #appProbes = new Map<string, ApplicationProbeCacheEntry>();
  #doc: ConnectionDocument;
  #knownList: readonly string[] = Object.freeze([]);
  #redactionRev = 0;
  #onPersist?: () => void;
  #sshInUseGuard?: (connectionId: string) => void;
  #onSshChanged?: (event: DeviceSshConnectionEvent) => void;
  #clusterHost?: { localNodeId: string; legacyLocalNodeId?: string };
  #getTrustMode: () => ExecutionTrustMode = () => "sandboxed";
  #getBlockedEnv: () => Iterable<string> = () => [];
  #initialized = false;
  #closed = false;
  #deviceHost?: DeviceConnectionHost;

  constructor(options: {
    stateDir: string; vault?: ConnectionVault; executor?: ConnectionExecutionBackend; applications?: ConnectionApplicationBackend;
    platform?: NodeJS.Platform; onChanged?: () => void | Promise<void>; mcpBaseFetch?: typeof fetch;
    mcpTransportFactory?: (ctx: McpTransportFactoryContext) => McpTransport | Promise<McpTransport>;
    mcpIdleMs?: number; getExecutionTrustMode?: () => ExecutionTrustMode; getBlockedEnvNames?: () => Iterable<string>;
  }) {
    this.#stateDir = options.stateDir;
    if (options.getExecutionTrustMode) this.#getTrustMode = options.getExecutionTrustMode;
    if (options.getBlockedEnvNames) this.#getBlockedEnv = options.getBlockedEnvNames;
    this.#vault = options.vault ?? new LocalConnectionVault({ stateDir: options.stateDir });
    this.#platform = options.platform ?? process.platform;
    this.#applications = options.applications ?? new LocalConnectionApplications({ stateDir: options.stateDir, platform: this.#platform });
    this.#executor = options.executor ?? new LocalConnectionExecutor({
      stateDir: options.stateDir, applications: this.#applications, platform: this.#platform,
      getExecutionTrustMode: () => this.#getTrustMode(),
    });
    this.#onChanged = options.onChanged;
    this.#mcpLocks = new McpOAuthRefreshLockManager(options.stateDir);
    this.#mcpBaseFetch = options.mcpBaseFetch;
    this.#doc = loadConnectionsDocument(this.#stateDir);
    this.#access.load(this.#doc.requests);
    const sharedMcp = {
      vault: this.#vault, locks: this.#mcpLocks, redact: (t: string) => this.redact(t),
      getBinding: (id: string) => (this.#doc.connections[id] ? binding(this.#doc.connections[id]!) : undefined),
      onSecrets: (v: readonly string[]) => this.rememberSecrets(v),
      onAuthorizedChange: (id: string, ok: boolean) => void (ok ? this.#mcpOAuthAuthorized.add(id) : this.#mcpOAuthAuthorized.delete(id)),
      getExecutionTrustMode: () => this.#getTrustMode(), baseFetch: options.mcpBaseFetch,
    };
    this.#mcpPool = new McpConnectionPool(compact({
      ...sharedMcp, getBlockedEnvNames: () => this.#getBlockedEnv(), idleMs: options.mcpIdleMs,
      transportFactory: options.mcpTransportFactory,
      onDiscoveryUpdated: (id: string, rev: number, d: McpDiscoverySnapshot) => this.#patchRec(id, "mcp", rev, mcpPatch(d), false).then(() => undefined),
      onComposioSessionExpired: (id: string, b: string, sig?: AbortSignal, failed?: string) => this.refreshComposioSession(id, b, sig, failed),
    }));
    this.mcpOAuth = new McpOAuthSessionManager(compact({
      ...sharedMcp, getRecord: (id: string) => this.getConnectionRecord(id),
      getChallenge: (id: string) => this.#mcpPool.getChallenge(id), clearChallenge: (id: string) => this.#mcpPool.clearChallenge(id),
      getClientSecret: async (id: string) => {
        const rec = this.#doc.connections[id], f = rec?.credentialRef ? await this.#vault.get(rec.credentialRef) : undefined;
        return f && f.__binding === binding(rec!) ? f.clientSecret || undefined : undefined;
      },
      onCompletedProbe: async (id: string, rev: number, sig?: AbortSignal) => {
        await this.#mcpPool.invalidate(id);
        const cur = this.#doc.connections[id];
        if (!cur || cur.revision !== rev) return undefined;
        const d = await this.#mcpPool.test(this.#view(cur), cur.credentialRef ? await this.#secrets(cur) : {}, binding(cur), sig);
        return this.#patchRec(id, "mcp", rev, mcpPatch(d, true), true);
      },
    }));
  }

  getConnectionRecord = (id: string): ConnectionRecordView | undefined => (this.#doc.connections[id] ? this.#view(this.#doc.connections[id]!) : undefined);
  listConnectionRecords = () => vals(this.#doc.connections).map((r) => this.#view(r));
  listConnectionRequests = () => this.#access.snapshotRequests();
  #deviceRecord = (r: StoredConnection) => {
    const leg = this.#clusterHost?.legacyLocalNodeId;
    if (!leg) return r;
    const p = { ...(r.deviceId === "local" ? { deviceId: leg } : {}), ...(r.sshDeviceId === "local" ? { sshDeviceId: leg } : {}) };
    return Object.keys(p).length ? { ...r, ...p } : r;
  };
  listDeviceConnections = () => vals(this.#doc.connections).filter((r) => r.kind === "connector").map(r => deviceBinding(this.#deviceRecord(r)));
  setDeviceHost = (host: DeviceConnectionHost): void => void (this.#deviceHost = host);
  registerDevice = (input: VerifiedDeviceInput): Promise<ConnectionRecordView> => this.#runAndNotify(async () => {
    this.#assertOpen();
    const record = deviceRecord({ ...input, ...accessFields(input) });
    check(!["messages", "mail"].includes(input.driverId) || !this.listConnectionRecords().some(r => r.deviceId === input.deviceId && r.appId === input.driverId),
      "此设备的应用已连接。", "connection_application_exists", 409);
    check(![record.deviceName, record.profile, record.accountLabel, record.remark].some(v => v && textHasSecret(v, this.#knownList)), "连接信息不能包含凭据。");
    check(Object.keys(this.#doc.connections).length < MAX_CONNECTION_RECORDS, "连接数量已达上限。");
    check(!this.listDeviceConnections().some(other => other.driverId === input.driverId && other.deviceId === input.deviceId &&
      (other.profile === input.profile || other.accountFingerprint === input.accountFingerprint)), "此设备的账号已连接。", "connection_application_exists", 409);
    this.#persistRecord(record.id, record);
    return this.#view(record);
  });
  setDeviceStatus = (id: string, expectedRevision: number, deviceStatus?: ConnectionRecordView["deviceStatus"]) =>
    this.#runAndNotify(async () => {
      const rec = this.#record(id);
      check(rec.kind === "connector" && rec.revision === expectedRevision, MSG_TEST_CONFLICT, "connection_conflict", 409);
      if (rec.deviceStatus === deviceStatus) return;
      if (deviceStatus) this.#revokeConnection(id);
      this.#persistRecord(id, { ...rec, deviceStatus, updatedAt: Date.now() });
    });
  updateAccess = (id: string, patch: ConnectionAccessUpdate): Promise<ConnectionRecordView> => this.#runAndNotify(async () => {
    this.#assertOpen();
    const rec = this.#record(id);
    check(patch?.expectedRevision === rec.revision, MSG_TEST_CONFLICT, "connection_conflict", 409);
    check(patch.remark !== undefined || patch.allAgentsAvailable !== undefined, "请检查共享设置或备注。");
    const { remark, allAgentsAvailable } = accessFields(patch, rec);
    check(!remark || !textHasSecret(remark, this.#knownList), "备注不能包含凭据。");
    if ((rec.allAgentsAvailable ?? false) === allAgentsAvailable && rec.remark === remark) return this.#view(rec);
    const updated = { ...rec, remark, allAgentsAvailable, revision: rec.revision + 1, updatedAt: Date.now() };
    this.#updating.add(id);
    try {
      this.#revokeConnection(id);
      if (rec.kind === "mcp") await this.#teardownMcp(id);
      this.#persistRecord(id, updated);
      return this.#view(updated);
    } finally { this.#updating.delete(id); }
  });
  listSshConnectionRecords = (): ConnectionRecordView[] => vals(this.#doc.connections).filter((r) => r.kind === "ssh").map((r) => this.#view(r));
  getPendingInput = (id: string): ConnectionSetupInput | undefined => (this.#doc.inputs[id] ? cloneDoc(this.#doc.inputs[id]!) : undefined);
  setOnPersist = (hook: (() => void) | undefined): void => void (this.#onPersist = hook);
  setSshInUseGuard = (guard: ((id: string) => void) | undefined): void => void (this.#sshInUseGuard = guard);
  setOnSshChangedHook = (hook: ((e: DeviceSshConnectionEvent) => void) | undefined): void => void (this.#onSshChanged = hook);
  setClusterHostContext(ctx: { localNodeId: string; legacyLocalNodeId?: string } | undefined): void {
    const old = this.#clusterHost;
    this.#clusterHost = ctx;
    if (old?.localNodeId === ctx?.localNodeId && old?.legacyLocalNodeId === ctx?.legacyLocalNodeId) return;
    this.#tracker.abortAll();
    this.#deviceHost?.clusterChanged();
  }
  setExecutionTrustModeProvider(getMode: () => ExecutionTrustMode, getBlocked?: () => Iterable<string>): void {
    this.#getTrustMode = getMode;
    if (getBlocked) this.#getBlockedEnv = getBlocked;
  }
  invalidateStdioMcpConnections = (): Promise<void> => this.#mcpPool.invalidateStdioConnections();
  get localVault(): LocalConnectionVault | undefined {
    return this.#vault instanceof LocalConnectionVault ? this.#vault : undefined;
  }
  get mcpBaseFetch(): typeof fetch | undefined {
    return this.#mcpBaseFetch;
  }
  // Connectivity is transient. A saved binding or credential change retires cached MCP metadata.
  mcpAuthority() {
    const grants = vals(this.#doc.connections).filter(r => r.kind === "mcp")
      .map(r => [r.id, r.revision, binding(r), !isMcpHttpOAuth(r) || this.#mcpOAuthAuthorized.has(r.id)] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    return createHash("sha256").update(JSON.stringify(grants)).digest("hex");
  }
  get redactionRevision(): number {
    return this.#redactionRev;
  }
  get knownSecrets(): readonly string[] {
    return this.#knownList;
  }
  containsKnownSecret = (text: string): boolean => this.#knownList.some((v) => (v.length >= 4 ? text.includes(v) : text === v));
  redact = (text: string): string => redactSensitiveText(redactDeviceInvitationText(text, (v) => this.rememberSecrets(v)), this.#knownList, { definiteOnly: true });

  #runAndNotify = <T>(fn: () => Promise<T>): Promise<T> => this.#queue.run(async () => {
    const r = await fn();
    await this.#onChanged?.();
    return r;
  });
  #trackAbort = <T>(tid: string, cid: string, fn: (sig: AbortSignal) => Promise<T>, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> =>
    this.#tracker.run({ ticketId: tid, connectionId: cid }, fn, opts);
  #persist(next: ConnectionDocument, changed?: StoredConnection): void {
    persistConnectionsDocument(this.#stateDir, next, changed?.kind === "connector");
    this.#doc = next;
    this.#onPersist?.();
  }
  #persistRecord = (id: string, record: StoredConnection): void => this.#persist({ ...this.#doc, connections: { ...this.#doc.connections, [id]: record } }, record);
  #persistRequests = (): void => this.#persist({ ...this.#doc, requests: this.#access.toRecord() });
  #assertOpen(): void {
    check(!this.#closed, "连接服务已关闭。", "connection_manager_closed", 503);
  }
  #record(id: string): StoredConnection {
    const cleanId = identifier(id), rec = this.#doc.connections[cleanId];
    if (!rec) throw Object.assign(new KuloHttpError(404, "connection_not_found", "此连接已取消或不存在。"), { connectionId: cleanId });
    return rec;
  }
  #assertNotPausedLocalMcp(record: StoredConnection): void {
    if (record.kind === "app" && (record.appId === "mail" || record.appId === "messages")) {
      check(!this.#pausedOwner(record), "本机应用已绑定原设备。", "connection_host_changed_paused", 409);
    }
    if (!isLocalBoundMcp(record)) return;
    const ctx = this.#clusterHost, owner = record.boundNodeId ?? ctx?.legacyLocalNodeId;
    check(!(ctx && ctx.localNodeId !== "local" && owner && owner !== ctx.localNodeId), "该本地 MCP 服务绑定在原主机，当前运行于备用主机故已自动暂停。", "connection_host_changed_paused", 409);
  }
  #pausedOwner(record: StoredConnection) {
    const ctx = this.#clusterHost, owner = record.boundNodeId ?? ctx?.legacyLocalNodeId;
    const local = isLocalBoundMcp(record) || (record.kind === "app" && (record.appId === "mail" || record.appId === "messages"));
    return local && ctx && ctx.localNodeId !== "local" && owner && owner !== ctx.localNodeId ? owner : undefined;
  }
  #view = (record: StoredConnection): ConnectionRecordView => {
    record = this.#deviceRecord(record);
    const view = buildConnectionView(record, this.#stateDir, { redact: (t) => this.redact(t), mcpOAuthAuthorized: this.#mcpOAuthAuthorized });
    return this.#deviceHost?.decorate(record, view, this.#pausedOwner(record)) ?? view;
  };
  #remember = (fields: Record<string, string>, actualOnly = false): void => this.rememberSecrets(vaultSecretValues(fields, actualOnly));
  rememberSecrets(values: readonly string[]): void {
    const before = this.#known.size;
    for (const v of values) {
      if (typeof v !== "string" || !v) continue;
      this.#known.add(v);
      if (v.length >= 4) {
        const b = Buffer.from(v, "utf8");
        this.#known.add(b.toString("base64"));
        this.#known.add(b.toString("base64url"));
      }
    }
    if (this.#known.size !== before) {
      this.#redactionRev++;
      this.#knownList = Object.freeze([...this.#known]);
    }
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return;
    const state = await this.#vault.ready(), needsVault = vals(this.#doc.connections).some((r) => r.hasCredential || r.kind === "mcp");
    if (!state.available) {
      check(!needsVault && !(await hasRequiredStartupSecrets(this.#vault).catch(() => true)), state.error ?? "本地凭据库无法解锁。", "connection_vault_unavailable", 503);
    } else if (needsVault || (this.#vault.refs && (await this.#vault.refs()).length > 0)) {
      try {
        for (const { ref, fields } of await this.#vault.entries()) {
          rememberVaultEntry(ref, fields, this.#doc.connections, {
            remember: (v) => this.rememberSecrets(v),
            markOAuth: (id) => this.#mcpOAuthAuthorized.add(id),
          });
        }
      } catch {
        fail("本地凭据库无法解锁，请检查系统密钥库。", "connection_vault_unavailable", 503);
      }
    }
    this.#initialized = true;
  }

  async snapshot(clientId?: string): Promise<ConnectionWorkspaceSnapshot> {
    const vault = await this.#vault.ready();
    const applications = await probeApplicationViews({
      getRecord: (id) => this.#doc.connections[id], allRecords: () => vals(this.#doc.connections),
      platform: this.#platform, probes: this.#appProbes, applications: this.#applications,
      getSecrets: (rec) => this.#secrets(rec), trackAbort: (tid, cid, fn, opts) => this.#trackAbort(tid, cid, fn, opts),
    });
    const connections = vals(this.#doc.connections).map((rec) => {
      const view = this.#view(rec), app = rec.kind === "app" ? applications.find((a) => a.connectionId === rec.id) : undefined;
      return app?.status === "needs_attention" || app?.status === "unavailable" ? { ...view, status: "error" as const, error: app.error } : view;
    }).sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      connections, vault, applications, mcpPresets: cloneDoc([...MCP_PRESET_CATALOG]), sshSupported: this.#platform !== "win32",
      inputs: clientId ? vals(this.#doc.inputs).filter((i) => i.clientId === clientId && Date.now() - i.createdAt < MAX_INPUT_AGE).map(cloneDoc) : [],
      requests: this.#access.snapshotRequests(),
    };
  }

  #assertRevOk = (id: string, rev: number, kind?: StoredConnection["kind"]) => {
    const cur = this.#closed ? undefined : this.#doc.connections[id];
    return cur && (!kind || cur.kind === kind) && cur.revision === rev ? cur : undefined;
  };
  #patchRec = (id: string, kind: StoredConnection["kind"], rev: number, patch: Partial<StoredConnection>, notify: boolean): Promise<ConnectionRecordView | undefined> =>
    this.#queue.run(async () => {
      const cur = this.#assertRevOk(id, rev, kind);
      if (!cur) return undefined;
      const updated: StoredConnection = { ...cur, ...patch };
      this.#persistRecord(id, updated);
      if (notify) await this.#onChanged?.();
      return this.#view(updated);
    });

  async #teardownMcp(id: string): Promise<void> {
    await this.mcpOAuth.cancelForConnection(id);
    await this.#mcpPool.invalidate(id);
  }

  async #dropOAuthVault(id: string, capturePrev = false): Promise<Record<string, string> | undefined> {
    let prevOAuth: Record<string, string> | undefined;
    await this.#mcpLocks.withLock(id, async () => {
      const oauthRef = mcpOAuthVaultRef(id);
      if (capturePrev) {
        prevOAuth = await this.#vault.get(oauthRef);
        if (prevOAuth) await this.#vault.delete(oauthRef);
      } else {
        await this.#vault.delete(oauthRef);
      }
      this.#mcpOAuthAuthorized.delete(id);
    });
    return prevOAuth;
  }

  save = (request: ConnectionSaveRequest, source: "form" | "chat" = "form"): Promise<ConnectionRecordView> =>
    this.#runAndNotify(() => this.#save(request, source));
  saveComposioSession = (request: ConnectionSaveRequest): Promise<ConnectionRecordView> =>
    this.#runAndNotify(() => this.#save(request, "form", { allowComposioDirect: true }));
  async getComposioContext(id: string): Promise<{ record: ConnectionRecordView; apiKey: string; binding: string }> {
    this.#assertOpen();
    const rec = this.#record(id);
    check(rec.kind === "mcp" && rec.mcpPresetId === COMPOSIO_PRESET_ID, "此连接不是 Composio 应用连接。", "connection_composio_not_composio");
    const secrets = await this.#secrets(rec);
    check(secrets.apiKey, "Composio API Key 尚未保存。", "connection_credential_missing", 409);
    return { record: this.#view(rec), apiKey: secrets.apiKey, binding: binding(rec) };
  }
  refreshComposioSession(id: string, expectedBinding: string, signal?: AbortSignal, failedSessionId?: string): Promise<ConnectionRecordView | undefined> {
    const match = () => {
      const r = this.#closed ? undefined : this.#doc.connections[id];
      return r?.kind === "mcp" && r.mcpPresetId === COMPOSIO_PRESET_ID && binding(r) === expectedBinding ? r : undefined;
    };
    return this.#mcpLocks.withLock(id, async () => {
      const cur = match();
      if (!cur?.mcpComposioUserId) return undefined;
      if (failedSessionId && cur.mcpComposioSessionId && cur.mcpComposioSessionId !== failedSessionId) return this.#view(cur);
      const secrets = await this.#secrets(cur);
      if (!secrets.apiKey) return undefined;
      const created = await createComposioSession(secrets.apiKey, {
        userId: cur.mcpComposioUserId, allowedToolkits: cur.mcpAllowedToolkits, baseFetch: this.#mcpBaseFetch,
        redact: (t) => this.redact(t), signal,
      });
      return this.#queue.run(async () => {
        const latest = match();
        if (!latest) return undefined;
        const updated: StoredConnection = { ...latest, url: created.mcpUrl, mcpComposioSessionId: created.sessionId, updatedAt: Date.now() };
        this.#persistRecord(id, updated);
        return this.#view(updated);
      });
    });
  }

  async #rollbackVault(
    id: string, ref: string, prev: StoredConnection | undefined, stored: Record<string, string> | undefined,
    prevOAuth: Record<string, string> | undefined, vaultChanged: boolean,
  ): Promise<void> {
    try {
      if (vaultChanged) {
        if (prev?.credentialRef && stored) await this.#vault.set(prev.credentialRef, stored);
        else await this.#vault.delete(ref);
      }
      if (prevOAuth) {
        await this.#vault.set(mcpOAuthVaultRef(id), prevOAuth);
        if (parseMcpOAuthVaultEntry(prevOAuth)?.tokens?.access_token) this.#mcpOAuthAuthorized.add(id);
      }
    } catch {
      this.close();
      fail("未能安全更新凭据，连接服务已停止，请检查本地存储。", "connection_storage_failed", 503);
    }
  }

  async #save(
    request: ConnectionSaveRequest, source: "form" | "chat",
    options: { requestPermission?: boolean; signal?: AbortSignal; inputId?: string; allowComposioDirect?: boolean } = {},
  ): Promise<ConnectionRecordView> {
    this.#assertOpen();
    options.signal?.throwIfAborted();
    const prev = request.id ? this.#record(request.id) : undefined, { draft, supplied } = prepareSaveDraft(request, prev, Boolean(options.allowComposioDirect));
    const oldBinding = prev ? binding(prev) : undefined, stored = prev?.credentialRef ? await this.#vault.get(prev.credentialRef) : undefined;
    check(!stored || (stored.__binding === oldBinding && (!stored.__appInstance || stored.__appInstance === prev?.id)), "凭据与连接地址不匹配，请重新填写。", "connection_credential_mismatch", 409);
    const valueChanged = Object.entries(supplied).some(([k, v]) => (v || undefined) !== (stored?.[k] || undefined));
    if (stored) this.#remember(stored, stored.__informationReadable === "1");
    const fields = normalizeFields(draft, this.#stateDir, { allowPrivateHttp: this.#getTrustMode() === "trusted" });
    if (prev?.kind === "ssh" && fields.kind !== "ssh") this.#sshInUseGuard?.(prev.id);
    if (isDeviceConfigSsh(fields)) {
      if (fields.sshDeviceId === "local" && this.#clusterHost?.localNodeId) fields.sshDeviceId = this.#clusterHost.localNodeId;
      this.#deviceHost?.assertSshDevice?.(fields.sshDeviceId!);
      const norm = (d?: string) => (d === "local" ? (this.#clusterHost?.localNodeId ?? "local") : d);
      check(!vals(this.#doc.connections).some((o) => o.id !== prev?.id && isDeviceConfigSsh(o) && norm(o.sshDeviceId) === norm(fields.sshDeviceId) && o.sshConfigHost === fields.sshConfigHost), "该设备上的此 SSH 主机已添加。", "connection_ssh_host_exists", 409);
    }
    checkPreSaveConstraints(fields, supplied, this.#doc.connections, prev, this.#platform);
    const id = prev?.id ?? `connection-${randomUUID()}`, newBinding = binding(fields), sameId = oldBinding === newBinding;
    const { secrets, secretFields } = resolveSaveSecrets(fields, supplied, prev, stored, sameId, {
      getKnownList: () => this.#knownList, remember: (f) => this.#remember(f),
    });
    let accountFingerprint: string | undefined;
    if (fields.kind === "app") {
      if (prev) this.#assertNotPausedLocalMcp(prev);
      const observed = await probeAppForSave(fields.appId, secrets, this.#applications, options.signal ?? AbortSignal.timeout(30_000), options.requestPermission === true, () => {
        this.#assertOpen();
        options.signal?.throwIfAborted();
      }, (raw) => {
        const clean = textField(raw, "应用账号", 256);
        check(!clean || !textHasSecret(clean, this.#knownList), "应用账号信息无效。", "connection_application_identity_invalid", 409);
        return clean;
      });
      const u = observed.username;
      accountFingerprint = observed.accountFingerprint;
      if (prev) check(matchesAppIdentity(prev, observed), "应用账号已变化，请单独添加新账号。", "connection_application_identity_changed", 409);
      fields.username = u;
      check(!vals(this.#doc.connections).some(other => other.kind === "app" && other.appId === fields.appId && other.id !== id &&
        (getConnectionApplication(fields.appId).authentication === "macos" || (accountFingerprint && other.accountFingerprint
          ? accountFingerprint === other.accountFingerprint : !u || !other.username || other.username.toLowerCase() === u.toLowerCase()))),
        "此应用账号已连接。", "connection_application_exists", 409);
      if (getConnectionApplication(fields.appId).authentication === "macos") {
        const host = this.#clusterHost?.localNodeId ?? "local";
        check(!this.listDeviceConnections().some(r => r.deviceId === host && r.driverId === fields.appId), "此设备的应用已连接。", "connection_application_exists", 409);
      }
    }
    if (prev && (!sameId || valueChanged || prev.username !== fields.username)) fields.allAgentsAvailable = request.allAgentsAvailable === true;
    const ref = `connection:${id}`, dropOAuth = Boolean(prev?.kind === "mcp" && (!sameId || !isMcpHttpOAuth(fields)));
    let prevOAuth: Record<string, string> | undefined, vaultChanged = false, committed = false;
    options.signal?.throwIfAborted();
    this.#updating.add(id);
    try {
      if (prev) this.#revokeConnection(id, options.inputId ? `connection-input:${options.inputId}` : undefined);
      if (prev?.kind === "mcp") await this.#teardownMcp(id);
      if (dropOAuth) prevOAuth = await this.#dropOAuthVault(id, true);
      if (secretFields.length) {
        vaultChanged = true;
        await this.#vault.set(ref, { ...secrets, __binding: newBinding, ...(fields.kind === "app" ? { __appInstance: id } : {}) });
      } else if (prev?.credentialRef) {
        vaultChanged = true;
        await this.#vault.delete(prev.credentialRef);
      }
      this.#assertOpen();
      options.signal?.throwIfAborted();
      const record = buildSavedConnection({
        id, fields, secrets, secretFields, ref, prev, sameId, valueChanged, source,
        mcpOAuthAuthorized: this.#mcpOAuthAuthorized.has(id), localNodeId: this.#clusterHost?.localNodeId,
      });
      if (accountFingerprint) record.accountFingerprint = accountFingerprint;
      this.#persistRecord(id, record);
      committed = true;
      if (prev?.kind === "ssh" && !sameId) {
        if (isDeviceConfigSsh(prev)) void this.#deviceHost?.clearSshTrust?.(this.#deviceRecord(prev));
        else this.#executor.clearTrustedHost?.(this.#view(prev));
      }
      if (prev?.kind === "ssh" && (fields.kind !== "ssh" || !sameId || !record.hasCredential)) this.#onSshChanged?.({ type: "identity-changed", connectionId: id });
      else if (fields.kind === "ssh" && prev?.kind === "ssh" && sameId && valueChanged) this.#onSshChanged?.({ type: "credentials-rotated", connectionId: id });
      if (fields.kind === "app") this.#appProbes.set(id, { revision: record.revision, at: Date.now(), connected: true });
      this.#scans.delete(id);
      return this.#view(record);
    } catch (error) {
      if ((vaultChanged || prevOAuth) && !committed) await this.#rollbackVault(id, ref, prev, stored, prevOAuth, vaultChanged);
      throw error;
    } finally {
      this.#updating.delete(id);
    }
  }

  describe = (request: ConnectionDescribeRequest): Promise<ConnectionRecordView> =>
    this.#runAndNotify(async () => {
      const prev = this.#record(request?.id), schema = validateDescribeInput(request as unknown as Record<string, unknown>, prev);
      return this.#save(compact({
        ...this.#view(prev), id: prev.id, expectedRevision: prev.revision, category: request.category ?? prev.category,
        name: request.name ?? prev.name, typeLabel: request.typeLabel ?? prev.typeLabel,
        instructions: request.instructions ?? prev.instructions, credentialFields: schema ?? prev.credentialFields,
      }), prev.source ?? "form");
    });

  async remove(id: string, expectedRevision?: number): Promise<void> {
    if (expectedRevision !== undefined) check(this.#record(id).revision === expectedRevision, MSG_TEST_CONFLICT, "connection_conflict", 409);
    if (this.#doc.connections[id]?.kind === "ssh") this.#sshInUseGuard?.(id);
    await this.#teardownMcp(id);
    await this.#runAndNotify(async () => {
      const rec = this.#record(id);
      if (expectedRevision !== undefined) check(rec.revision === expectedRevision, MSG_TEST_CONFLICT, "connection_conflict", 409);
      if (rec.kind === "ssh") this.#sshInUseGuard?.(id);
      this.#revokeConnection(id);
      if (rec.kind === "mcp") await this.#dropOAuthVault(id);
      if (rec.credentialRef) await this.#vault.delete(rec.credentialRef);
      const next = cloneDoc(this.#doc);
      delete next.connections[id];
      for (const [k, inp] of Object.entries(next.inputs)) if (inp.connectionId === id) delete next.inputs[k];
      for (const k of Object.keys(next.imports)) next.imports[k] = next.imports[k]!.filter((v) => v !== id);
      this.#persist(next, rec);
      if (rec.kind === "ssh") {
        if (isDeviceConfigSsh(rec)) void this.#deviceHost?.clearSshTrust?.(this.#deviceRecord(rec));
        else this.#executor.clearTrustedHost?.(this.#view(rec));
      }
      this.#scans.delete(id);
    });
  }

  prepare = (request: ConnectionPrepareRequest): Promise<ConnectionSetupInput> =>
    this.#runAndNotify(async () => {
      const input = buildPreparedInput(
        request, request?.connectionId ? this.#record(request.connectionId) : undefined,
        this.#stateDir, this.#getTrustMode() === "trusted", this.#knownList,
      );
      const inputs = Object.fromEntries(Object.entries(this.#doc.inputs).filter(([, v]) => Date.now() - v.createdAt < MAX_INPUT_AGE && v.clientId !== input.clientId));
      check(Object.keys(inputs).length < MAX_CONNECTION_RECORDS, "待填写的连接数量已达到上限。");
      inputs[input.id] = input;
      this.#persist({ ...this.#doc, inputs });
      return cloneDoc(input);
    });

  submitInput = (id: string, clientId: string, request: ConnectionSaveRequest): Promise<ConnectionRecordView> =>
    this.#queue.run(async () => {
      const input = validateSubmitInput(this.#doc.inputs[id], clientId, request, MAX_INPUT_AGE);
      if (input.status === "completed" && input.connectionId) return this.#view(this.#record(input.connectionId));
      const category = request.category ?? input.category;
      const saved = await this.#trackAbort(`connection-input:${id}`, input.connectionId ?? `pending:${id}`, (signal) =>
        this.#save({ ...request, ...(category ? { category } : {}), id: input.connectionId, expectedRevision: input.expectedRevision }, "form", {
          requestPermission: input.kind === "app", signal, inputId: id,
        }), { timeoutMs: 90_000 });
      const next = cloneDoc(this.#doc);
      next.inputs[id] = { ...input, connectionId: saved.id, status: "completed" };
      this.#persist(next);
      await this.#onChanged?.();
      return saved;
    });

  cancelInput(id: string, clientId: string): Promise<void> {
    const pending = this.#doc.inputs[id];
    if (pending?.clientId === clientId && pending.status === "pending") this.#tracker.abortWhere((a) => a.ticketId === `connection-input:${id}`);
    return this.#runAndNotify(async () => {
      const input = validateCancelInput(this.#doc.inputs[id], clientId);
      this.#persist({ ...this.#doc, inputs: { ...this.#doc.inputs, [id]: { ...input, status: "cancelled" } } });
    });
  }

  async processText(text: string, options: { requestId?: string; replyText?: string } = {}): Promise<ConnectionTextReceipt> {
    const parsed = parseChatIngress(text, options, (v) => this.rememberSecrets(v), (t) => this.redact(t));
    if (!parsed.save) return { text: parsed.safeText, connectionIds: [], saved: false };
    return this.#queue.run(async () => {
      const importKey = options.requestId ? sha256(options.requestId) : undefined;
      const previous = importKey ? this.#doc.imports[importKey]?.filter((id) => Boolean(this.#doc.connections[id])) : undefined;
      const ids = previous ?? [];
      if (!previous) {
        for (const req of buildChatSaveRequests(parsed, vals(this.#doc.connections), this.#stateDir, (t) => this.redact(t))) {
          ids.push((await this.#save(req, "chat")).id);
        }
        if (importKey) {
          const imports = { ...this.#doc.imports, [importKey]: ids };
          while (Object.keys(imports).length > 2_048) delete imports[Object.keys(imports)[0]!];
          this.#persist({ ...this.#doc, imports });
        }
        await this.#onChanged?.();
      }
      return formatChatSaveReceipt(ids, this.#doc.connections, parsed.safeText);
    });
  }

  grant(ticketId: string, runEpoch: number, ids: string[], expectedRevisions?: Record<string, number>): void {
    this.#assertOpen();
    this.#access.grant(ticketId, runEpoch, ids, expectedRevisions, this.#updating, (id) => this.#record(id).revision, (tid) => this.revoke(tid));
  }
  hasGrant = (ticketId: string, runEpoch: number, connectionId: string): boolean =>
    this.#access.hasGrant(ticketId, runEpoch, connectionId, this.#doc.connections[connectionId]?.revision, this.#updating);
  revoke(ticketId: string): void {
    this.#access.revokeTicket(ticketId);
    this.#tracker.abortWhere((a) => a.ticketId === ticketId);
  }
  cancelRequests(ticketId: string): void {
    this.revoke(ticketId);
    this.#access.cancelTicketRequests(ticketId);
    this.#persistRequests();
  }
  #revokeConnection(id: string, exceptTicketId?: string): void {
    this.#appProbes.delete(id);
    this.#access.revokeConnection(id);
    this.#tracker.abortWhere((a) => a.connectionId === id && a.ticketId !== exceptTicketId);
    this.#persistRequests();
  }
  requestAccess(input: { ticketId: string; conversationId: number; runEpoch: number; connectionId: string; reason: string; requestId: string }): ConnectionAccessRequest {
    this.#record(input.connectionId);
    const { request, created } = this.#access.requestAccess(input, this.hasGrant(input.ticketId, input.runEpoch, input.connectionId), (t) => this.redact(t));
    if (created) this.#persistRequests();
    return request;
  }
  getRequest = (id: string): ConnectionAccessRequest | undefined => this.#access.getRequest(id);
  hasPendingAccessRequest = (conversationId: number, ticketIds?: ReadonlySet<string>): boolean => this.#access.hasPending(conversationId, ticketIds);
  decide(id: string, approve: boolean): ConnectionAccessRequest {
    const { request, changed } = this.#access.decide(id, approve, (r) => this.grant(r.ticketId, r.runEpoch, [r.connectionId]));
    if (changed) this.#persistRequests();
    return request;
  }

  async #secrets(record: StoredConnection): Promise<ConnectionSecrets> {
    if (record.kind === "app") this.#assertNotPausedLocalMcp(record);
    if (record.kind === "app" && getConnectionApplication(record.appId).authentication === "macos" && !record.credentialRef) return {};
    if (record.kind === "mcp" && !record.credentialRef && (record.mcpTransport === "stdio" || (record.mcpAuthMode ?? "oauth") === "none" || isMcpHttpOAuth(record))) return {};
    check(record.credentialRef, "连接凭据尚未填写。", "connection_credential_missing", 409);
    const fields = await this.#vault.get(record.credentialRef);
    check(fields && fields.__binding === binding(record) && (!fields.__appInstance || fields.__appInstance === record.id), "凭据与当前连接不匹配，请重新填写。", "connection_credential_mismatch", 409);
    this.#remember(fields, fields.__informationReadable === "1");
    if (record.username && fields.password) this.#known.add(Buffer.from(`${record.username}:${fields.password}`).toString("base64"));
    return Object.fromEntries(record.secretFields.flatMap((k) => (credentialKey(k) && fields[k] ? [[k, fields[k]!]] : [])));
  }

  async #probeBoundApp(record: StoredConnection, secrets: ConnectionSecrets, signal: AbortSignal) {
    const current = await this.#applications.probe(record.appId!, secrets, signal, { requestPermission: false });
    check(matchesAppIdentity(record, current), "应用账号已变化，请重新连接。", "connection_application_identity_changed", 409);
  }
  #applicationFailed(record: StoredConnection, error?: unknown): Promise<void> {
    const detail = errCode(error)?.startsWith("connection_") && error instanceof Error ? error.message : undefined;
    return this.#runAndNotify(async () => {
      const cur = this.#assertRevOk(record.id, record.revision);
      if (!cur) return;
      const updated = { ...cur, status: "error" as const, error: detail ? this.redact(detail).slice(0, 500) : "应用暂不可用，请检查连接或授权。", updatedAt: Date.now() };
      this.#persistRecord(record.id, updated);
      this.#revokeConnection(record.id);
      this.#appProbes.set(record.id, { revision: record.revision, at: Date.now(), connected: false, error: updated.error });
    });
  }

  async use(
    ticketId: string, runEpoch: number, connectionId: string, operation: ConnectionUseOperation,
    options: { readOnly?: boolean; signal?: AbortSignal; assertActive?: () => Promise<void>; onOutwardAction?: (label: string) => void | Promise<void> } = {},
  ): Promise<ConnectionUseResult> {
    this.#assertOpen();
    check(this.hasGrant(ticketId, runEpoch, connectionId), "本任务尚未获得此连接的使用权限，请向主模型申请。", "connection_access_denied", 403);
    const record = this.#record(connectionId);
    if (record.kind !== "connector") {
      validateUsePreflight(record, operation, {
        readOnly: options.readOnly, platform: this.#platform,
        appConnected: this.#appProbes.get(record.id)?.connected !== false, mcpOAuthAuthorized: this.#mcpOAuthAuthorized.has(record.id),
      });
    }
    return this.#trackAbort(ticketId, connectionId, async (signal) => {
      const assertGrant = () => {
        this.#assertOpen();
        check(!signal.aborted && this.hasGrant(ticketId, runEpoch, connectionId) && this.#record(connectionId).revision === record.revision, "任务连接权限已撤销。", "connection_access_revoked", 403);
      };
      try {
        assertGrant();
        if (record.kind === "connector") {
          check(this.#deviceHost, "连接设备暂不可用。", "connection_device_unavailable", 409);
          await options.assertActive?.();
          assertGrant();
          const result = await this.#deviceHost.execute(deviceBinding(this.#deviceRecord(record)), operation, { ...options, signal, assertGrant });
          assertGrant();
          return { kind: "app", output: this.redact(result.output) };
        }
        if (isDeviceConfigSsh(record) && operation.kind === "ssh") {
          check(this.#deviceHost?.executeSsh, "连接设备暂不可用。", "connection_device_unavailable", 409);
          await options.assertActive?.();
          assertGrant();
          const outward = options.onOutwardAction ? outwardActionLabel(record, operation) : undefined;
          if (outward) await options.onOutwardAction!(outward);
          assertGrant();
          const res = await this.#deviceHost!.executeSsh(this.#deviceRecord(record), operation, { signal, assertGrant });
          assertGrant();
          return { ...res, output: this.redact(res.output) };
        }
        const secrets = await this.#secrets(record);
        assertGrant();
        if (options.assertActive) {
          await options.assertActive();
          assertGrant();
        }
        if (record.kind === "app") {
          await this.#probeBoundApp(record, secrets, signal);
          assertGrant();
        }
        let res: ConnectionUseResult;
        if (record.kind === "mcp" && operation.kind === "mcp") {
          this.#assertNotPausedLocalMcp(record);
          res = await this.#mcpPool.execute(this.#view(record), secrets, binding(record), operation, { readOnly: options.readOnly, signal, onOutwardAction: options.onOutwardAction });
        } else {
          const outward = options.onOutwardAction ? outwardActionLabel(record, operation) : undefined;
          if (outward) await options.onOutwardAction!(outward);
          assertGrant();
          res = await this.#executor.execute(this.#view(record), secrets, operation, signal);
        }
        assertGrant();
        return { ...res, output: this.redact(res.output) };
      } catch (error) {
        const code = errCode(error);
        if (record.kind === "app" && !isAppInputError(code) && !signal.aborted && !this.#closed && this.hasGrant(ticketId, runEpoch, connectionId)) await this.#applicationFailed(record, error);
        if (record.kind === "mcp" && code === "connection_mcp_auth_required" && !signal.aborted && !this.#closed) {
          this.#mcpOAuthAuthorized.delete(record.id);
          await this.#patchRec(record.id, "mcp", record.revision, { status: "error", error: "授权已过期或权限不足，请重新登录授权。", updatedAt: Date.now() }, true);
        }
        if (code?.startsWith("connection_")) throw new KuloHttpError(isRecord(error) && typeof error.status === "number" ? error.status : 400, code, this.redact(error instanceof Error ? error.message : "连接操作失败。"));
        fail("连接操作未完成，请检查连接与授权状态。", "connection_execution_failed", 502);
      }
    }, { signal: options.signal });
  }

  async test(id: string, options: { rescan?: boolean } = {}): Promise<ConnectionTestResult> {
    this.#assertOpen();
    check(this.#record(id).kind !== "custom", "此凭据已安全保存，尚未配置对应的连接测试。", "connection_adapter_unavailable", 409);
    return this.#trackAbort(`connection-test:${id}`, id, (sig) => this.#test(id, sig, options), { timeoutMs: 20_000 });
  }

  #commitTestPatch = (
    id: string, rev: number, signal: AbortSignal,
    mutate: (cur: StoredConnection) => { updated: StoredConnection; result: Omit<ConnectionTestResult, "connection"> },
  ): Promise<ConnectionTestResult> => this.#runAndNotify(async () => {
    signal.throwIfAborted();
    const cur = this.#record(id);
    check(cur.revision === rev, MSG_TEST_CONFLICT, "connection_conflict", 409);
    const { updated, result } = mutate(cur);
    this.#persistRecord(id, updated);
    return { connection: this.#view(updated), ...result };
  });

  async #test(id: string, signal: AbortSignal, options: { rescan?: boolean } = {}): Promise<ConnectionTestResult> {
    const record = this.#record(id), rev = record.revision;
    if (record.kind === "connector") {
      check(this.#deviceHost, "连接设备暂不可用。", "connection_device_unavailable", 409);
      const deviceStatus = await this.#deviceHost.verify(deviceBinding(this.#deviceRecord(record)), signal);
      signal.throwIfAborted();
      await this.setDeviceStatus(id, rev, deviceStatus);
      return { connection: this.#view(this.#record(id)) };
    }
    if (record.kind === "app") {
      try {
        const secrets = await this.#secrets(record);
        signal.throwIfAborted();
        await this.#probeBoundApp(record, secrets, signal);
        signal.throwIfAborted();
      } catch (error) {
        if (signal.aborted) throw error;
        await this.#applicationFailed(record, error);
        return { connection: this.#view(this.#record(id)) };
      }
      return this.#commitTestPatch(id, rev, signal, (cur) => {
        this.#appProbes.set(id, { revision: cur.revision, at: Date.now(), connected: true });
        return { updated: { ...cur, status: "verified", error: undefined, updatedAt: Date.now() }, result: {} };
      });
    }
    if (record.kind === "mcp") {
      try {
        this.#assertNotPausedLocalMcp(record);
        const secrets = await this.#secrets(record);
        signal.throwIfAborted();
        const d = await this.#mcpPool.test(this.#view(record), secrets, binding(record), signal);
        signal.throwIfAborted();
        const updated = await this.#patchRec(id, "mcp", rev, mcpPatch(d, true), true);
        check(updated, MSG_TEST_CONFLICT, "connection_conflict", 409);
        return { connection: updated };
      } catch (error) {
        if (signal.aborted) throw error;
        if (errCode(error) === "connection_mcp_auth_required") this.#mcpOAuthAuthorized.delete(record.id);
        const msg = error instanceof Error ? error.message : "MCP 连接测试未通过，请检查地址、网络和授权状态。";
        return { connection: (await this.#patchRec(id, "mcp", rev, { status: "error", error: this.redact(msg).slice(0, 500), updatedAt: Date.now() }, true)) ?? this.#view(this.#record(id)) };
      }
    }
    const outcome = isDeviceConfigSsh(record)
      ? (this.#deviceHost?.testSsh ? await this.#deviceHost.testSsh(this.#deviceRecord(record), { rescan: options.rescan === true, signal }) : fail("连接设备暂不可用。", "connection_device_unavailable", 409))
      : await runSshOrHttpTest({
        record, view: this.#view(record), executor: this.#executor, platform: this.#platform, signal, rescan: options.rescan === true,
        getSecrets: () => this.#secrets(record), assertSameRevision: () => void check(this.#record(id).revision === rev, MSG_TEST_CONFLICT, "connection_conflict", 409),
      });
    if (outcome.kind === "passthrough") return { connection: this.#view(record) };
    return this.#commitTestPatch(id, rev, signal, (cur) => applySshOrHttpTestOutcome(cur, outcome, {
      onMismatch: () => {
        this.#revokeConnection(id);
        this.#onSshChanged?.({ type: "host-mismatch", connectionId: id });
      },
      onScan: (scan) => void this.#scans.set(id, { revision: rev, value: scan, at: Date.now() }),
      onVerified: () => void this.#onSshChanged?.({ type: "verified", connectionId: id }),
    }));
  }

  trust = (id: string, fingerprint: string): Promise<ConnectionRecordView> =>
    this.#runAndNotify(async () => {
      const rec = this.#record(id), scan = this.#scans.get(id);
      check(rec.kind === "ssh" && scan && Date.now() - scan.at <= 5 * 60_000 && scan.revision === rec.revision && fingerprint === scan.value.fingerprint, "指纹确认已过期或不匹配，请重新测试连接。", "connection_host_scan_expired", 409);
      const changed = Boolean(rec.trustedHostFingerprint && rec.trustedHostFingerprint !== fingerprint);
      if (isDeviceConfigSsh(rec)) {
        check(this.#deviceHost?.trustSsh, "连接设备暂不可用。", "connection_device_unavailable", 409);
        await this.#deviceHost!.trustSsh(this.#deviceRecord(rec), scan.value);
      } else {
        await this.#executor.trust(this.#view(rec), scan.value);
      }
      if (changed) this.#revokeConnection(id);
      const updated: StoredConnection = { ...rec, revision: changed ? rec.revision + 1 : rec.revision, trustedHostFingerprint: fingerprint, hostFingerprint: fingerprint, status: "saved", error: undefined, updatedAt: Date.now() };
      this.#persistRecord(id, updated);
      this.#scans.delete(id);
      return this.#view(updated);
    });

  resolveSshForDevice(connectionId: string, options: { requireVerified?: boolean } = {}): Promise<ResolvedDeviceSshCredential> {
    this.#assertOpen();
    const rec = this.#record(connectionId);
    return resolveSshDeviceCredential(rec, this.#view(rec), this.#executor, () => this.#secrets(rec), options.requireVerified !== false);
  }

  async withMcpAppPool<T>(
    id: string, expectedRev: number,
    work: (pool: McpConnectionPool, record: ConnectionRecordView, secrets: ConnectionSecrets, bind: string, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    this.#assertOpen();
    const rec = this.#record(id);
    check(rec.kind === "mcp" && !rec.mcpDisabled && rec.mcpAppsEnabled === true, "该连接未启用只读内联 MCP App。", "connection_mcp_apps_disabled", 403);
    check(rec.revision === expectedRev, "连接配置已变更，旧视图已失效。", "connection_conflict", 410);
    check(!isMcpHttpOAuth(rec) || this.#mcpOAuthAuthorized.has(rec.id), "请先完成此 MCP 连接的 OAuth 授权。", "connection_mcp_auth_required", 401);
    this.#assertNotPausedLocalMcp(rec);
    return this.#trackAbort(`mcp-app:${id}`, id, async (combined) => {
      const secrets = await this.#secrets(rec);
      this.#assertOpen();
      check(!combined.aborted && this.#record(id).revision === expectedRev, "连接权限已撤销。", "connection_access_revoked", 410);
      return work(this.#mcpPool, this.#view(rec), secrets, binding(rec), combined);
    }, { signal });
  }

  async closeAsync(): Promise<void> {
    await this.mcpOAuth.close().catch(() => undefined);
    await this.#mcpPool.close().catch(() => undefined);
    await closeMcpHttpAgents().catch(() => undefined);
    this.close();
  }
  close(): void {
    this.#closed = true;
    this.#tracker.abortAll();
    void this.mcpOAuth.close().catch(() => undefined);
    void this.#mcpPool.close().catch(() => undefined);
    this.#access.clear();
    this.#scans.clear();
  }
}
