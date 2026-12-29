import type * as P from "@kulo/protocol";
import type { KuloConnections } from "../connections.js";
import { ConnectionVaultError } from "../connection-vault.js";
import { KuloHttpError } from "../core/errors.js";
import { compact, isRecord } from "../core/validation.js";
import { DeviceConnectionError } from "../device-helpers.js";
import { DeviceSshConnector } from "../device-ssh.js";
import type { DeviceSshHostDeps } from "../device-ssh-credentials.js";
import { PeerSshOnboarding, sshSourceId } from "../device-ssh-source.js";
import { DeviceSshJobError, DeviceSshJobManager, finishSshPairing } from "../device-ssh-jobs.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import {
  LocalSshHostTrustStore, discoverLocalSshHosts, toPublicLocalSshHost,
  type LocalSshDiscoveryOptions, type LocalSshScanResult,
} from "../ssh-config-discovery.js";
import { createHubRouter, decodeUriParam, errMsg, jsonResponse, noStore, runHubRouter, type HubHttpRouteContext } from "./context.js";

export interface LocalSshHostsController {
  list: (signal?: AbortSignal, sourceId?: string) => Promise<{
    sshSupported: boolean; hosts: P.LocalSshConfigHost[]; sshSourceDeviceId?: string;
    unsupportedReason?: P.DeviceSshConfigHostsResponse["unsupportedReason"];
  }>;
  scan: (alias: string, signal?: AbortSignal, sourceId?: string) => Promise<LocalSshScanResult>;
  trust: (alias: string, fingerprint: string, sourceId?: string, signal?: AbortSignal) => LocalSshScanResult | Promise<LocalSshScanResult>;
}

export interface DeviceSshRuntime {
  connector: DeviceSshConnector; jobs: DeviceSshJobManager; localHosts: LocalSshHostsController;
  inspectSshCredential: (id: string) => { connection?: P.ConnectionRecordView; boundDevice?: { id: string; name: string }; eligible: boolean; reason?: string };
  addSshFromController: (request: P.DeviceSshAddRequest) => Promise<P.InterconnectedDevice | undefined>;
}

export const isAsyncSshRequest = (ctx: Pick<HubHttpRouteContext, "req" | "parsedUrl">, body?: unknown): boolean =>
  ["1", "true"].includes(ctx.parsedUrl.searchParams.get("async") ?? "") ||
  (typeof ctx.req.headers.prefer === "string" && /\brespond-async\b/i.test(ctx.req.headers.prefer)) ||
  (isRecord(body) && body.async === true);

export function toDeviceSshHttpError(error: unknown): DeviceConnectionError {
  if (error instanceof DeviceConnectionError) return error;
  if (error instanceof ConnectionVaultError) return new DeviceConnectionError(error.message, 503, error.code);
  const rec = isRecord(error) ? error : undefined;
  return new DeviceConnectionError(errMsg(error), typeof rec?.status === "number" ? rec.status : 400, typeof rec?.code === "string" ? rec.code : "device_ssh_error");
}

function sshJobErrorEnvelope(error: unknown) {
  if (error instanceof DeviceSshJobError) return jsonResponse(error.status, compact({ error: error.message, code: error.code, jobId: error.jobId, job: error.job }));
  const mapped = toDeviceSshHttpError(error);
  return jsonResponse(mapped.status, { error: mapped.message, code: mapped.code });
}

function startSshJobEnvelope(sshJobs: DeviceSshJobManager, body: P.DeviceSshJobCreateRequest) {
  try {
    const result = sshJobs.start(body);
    return jsonResponse(result.job.status === "running" || result.job.status === "cancelling" ? 202 : 200, result);
  } catch (error) {
    return sshJobErrorEnvelope(error);
  }
}

export function startAsyncSshFromLegacyRoute(ctx: Pick<HubHttpRouteContext, "res" | "sendJson">, sshJobs: DeviceSshJobManager, body: P.DeviceSshJobCreateRequest) {
  noStore(ctx.res);
  const env = startSshJobEnvelope(sshJobs, body);
  ctx.sendJson(ctx.res, env.status, env.body);
}

type SshJobCtx = HubHttpRouteContext & {
  sshJobs?: DeviceSshJobManager; localSshHosts?: LocalSshHostsController;
  assertDeviceManageControl: (msg: string, code?: string) => void;
};
const NOT_FOUND = { error: "找不到对应的 SSH 装配任务。", code: "device_ssh_job_not_found" };

function withJobId(c: SshJobCtx & { match?: RegExpExecArray }, msg: string, fn: (jobId: string) => unknown) {
  let jobId: string;
  try {
    jobId = decodeUriParam(c.match![1]!, () => new Error("bad_id"));
  } catch {
    return jsonResponse(404, NOT_FOUND);
  }
  c.assertDeviceManageControl(msg);
  try {
    return fn(jobId);
  } catch (error) {
    return sshJobErrorEnvelope(error);
  }
}

const cancelJob = (c: SshJobCtx & { match?: RegExpExecArray }) =>
  withJobId(c, "请通过受信任的 Kulo 客户端取消 SSH 装配任务。", (id) => ({ job: c.sshJobs!.cancel(id) }));

const sshJobRouter = createHubRouter<SshJobCtx>([
  ["GET", "/api/devices/ssh/local-hosts", async (c) => {
    c.assertDeviceManageControl("请通过受信任的 Kulo 客户端读取 SSH 主机配置。");
    if (!c.localSshHosts) return { sshSupported: process.platform !== "win32", hosts: [] };
    try {
      const ids = c.parsedUrl.searchParams.getAll("sshSourceDeviceId");
      if (ids.length > 1) throw new KuloHttpError(400, "device_ssh_invalid_source", "请只选择一台 SSH 来源设备。");
      return await c.localSshHosts.list(c.signal, sshSourceId(ids[0]));
    } catch (error) { return sshJobErrorEnvelope(error); }
  }],
  ["POST", "/api/devices/ssh/local-hosts/scan", async (c) => {
    c.assertDeviceManageControl("请通过受信任的 Kulo 客户端核对 SSH 主机指纹。");
    if (!c.localSshHosts) return jsonResponse(503, { error: "本机 SSH 配置扫描暂不可用。", code: "device_ssh_local_unavailable" });
    const body = await c.readJsonBody(c.req);
    const alias = isRecord(body) && typeof body.alias === "string" ? body.alias.trim() : "";
    try { return await c.localSshHosts.scan(alias, c.signal, sshSourceId(isRecord(body) ? body.sshSourceDeviceId : undefined)); }
    catch (error) { return sshJobErrorEnvelope(error); }
  }],
  ["POST", "/api/devices/ssh/local-hosts/trust", async (c) => {
    c.assertDeviceManageControl("请通过受信任的 Kulo 客户端信任 SSH 主机指纹。");
    if (!c.localSshHosts) return jsonResponse(503, { error: "本机 SSH 指纹信任暂不可用。", code: "device_ssh_local_unavailable" });
    const body = await c.readJsonBody(c.req);
    const alias = isRecord(body) && typeof body.alias === "string" ? body.alias.trim() : "";
    const fingerprint = isRecord(body) && typeof body.fingerprint === "string" ? body.fingerprint.trim() : "";
    try { return await c.localSshHosts.trust(alias, fingerprint, sshSourceId(isRecord(body) ? body.sshSourceDeviceId : undefined), c.signal); }
    catch (error) { return sshJobErrorEnvelope(error); }
  }],
  ["GET", "/api/devices/ssh/jobs", (c) => {
    c.assertDeviceManageControl("请通过受信任的 Kulo 客户端查看 SSH 装配任务。");
    return { jobs: c.sshJobs!.list() };
  }],
  ["POST", "/api/devices/ssh/jobs", async (c) => {
    c.assertDeviceManageControl("请通过受信任的 Kulo 客户端添加 SSH 设备。");
    return startSshJobEnvelope(c.sshJobs!, (await c.readJsonBody(c.req)) as P.DeviceSshJobCreateRequest);
  }],
  ["GET", /^\/api\/devices\/ssh\/jobs\/([^/]+)$/, (c) => withJobId(c, "请通过受信任的 Kulo 客户端查看 SSH 装配任务。", (id) => {
    const job = c.sshJobs!.get(id);
    return job ? { job } : jsonResponse(404, NOT_FOUND);
  })],
  ["POST", /^\/api\/devices\/ssh\/jobs\/([^/]+)\/cancel$/, cancelJob],
  ["DELETE", /^\/api\/devices\/ssh\/jobs\/([^/]+)$/, cancelJob],
], { allow405: true, on405: { error: "此 SSH 任务接口不支持该操作。", code: "device_ssh_method_not_allowed" } });

export async function handleDeviceSshJobRoutes(
  ctx: HubHttpRouteContext,
  deps: { sshJobs?: DeviceSshJobManager; localSshHosts?: LocalSshHostsController; assertDeviceManageControl: (msg: string, code?: string) => void },
): Promise<boolean> {
  const isJobPath = /^\/api\/devices\/ssh\/jobs(?:\/[^/]+(?:\/cancel)?)?$/.test(ctx.pathname);
  const isLocalPath = /^\/api\/devices\/ssh\/local-hosts(?:\/(?:scan|trust))?$/.test(ctx.pathname);
  if ((!isJobPath && !isLocalPath) || (isJobPath && !deps.sshJobs)) return false;
  noStore(ctx.res);
  return runHubRouter(sshJobRouter, {
    ...ctx, sshJobs: deps.sshJobs, localSshHosts: deps.localSshHosts, assertDeviceManageControl: deps.assertDeviceManageControl,
  });
}

export function createDeviceSshRuntime(deps: {
  stateDir?: string; discoveryOpts?: LocalSshDiscoveryOptions;
  envManager?: DeviceSshHostDeps["em"]; isServing?: () => boolean;
  connections: KuloConnections; devices: DeviceInterconnectionManager; hubPort: () => number;
  ensureEnabled: () => Promise<void>; onJobUpdate?: (job: P.DeviceSshOnboardingJob) => void;
}): DeviceSshRuntime {
  const { connections, devices, hubPort, ensureEnabled, onJobUpdate, stateDir, discoveryOpts } = deps;
  const localTrust = stateDir ? new LocalSshHostTrustStore(stateDir, discoveryOpts) : undefined;
  const peerSsh = deps.envManager && new PeerSshOnboarding({
    em: deps.envManager,
    isClusterDeviceOnline: (id) => devices.isActivePairedPrincipal(id) && !devices.isMobilePrincipal(id),
    listSshRecords: () => connections.listSshConnectionRecords(),
    assertHubOpen: () => {
      if (deps.isServing?.() === false) throw new KuloHttpError(409, "device_ssh_closed", "主机正在切换或关闭。");
    },
  });
  const requirePeer = () => {
    if (!peerSsh) throw new DeviceConnectionError("当前主机不支持跨设备 SSH 接入。", 409, "connection_device_unsupported");
    return peerSsh;
  };
  const connector = new DeviceSshConnector({
    hubPort, peerSsh,
    credentials: {
      resolveVerified: (id) => connections.resolveSshForDevice(id, { requireVerified: true }),
      resolveForRestore: (id) => connections.resolveSshForDevice(id, { requireVerified: false }),
    },
    findBoundDevice: (id) => devices.findSshDevicesByConnectionId(id)[0],
    findBoundLocalHost: (alias, sourceId) => devices.findSshDevicesByLocalHost?.(alias, sourceId)?.[0],
    getLocalKnownHostsPath: () => localTrust?.knownHostsPathIfPresent(),
    localSshConfigPath: discoveryOpts?.sshConfigPath,
    localHomeDir: discoveryOpts?.homeDir,
    platform: discoveryOpts?.platform,
    createInvitation: async (req) => {
      const r = devices.createInvitation({ ...req, allowLoopback: true });
      return { deviceId: r.invitation.deviceId, inviteToken: r.inviteToken };
    },
    onError: (id, msg) => devices.setError(id, msg), onAddFailed: (id) => devices.remove(id), redact: (text) => connections.redact(text),
  });
  connections.setSshInUseGuard((id) => {
    const bound = devices.findSshDevicesByConnectionId(id);
    if (bound.length) throw new KuloHttpError(409, "connection_in_use_by_device", `此 SSH 凭据正被设备${bound.map((i) => `「${i.name}」`).join("、")}使用，请先在「设备互联」中移除对应设备。`);
    if (connector.isAddingConnection(id)) throw new KuloHttpError(409, "connection_in_use_by_device", "此 SSH 凭据正在接入设备，请等待接入完成后再操作。");
  });
  connections.setOnSshChangedHook((e) => connector.handleConnectionChanged(e));

  const inspectSshCredential = (id: string) => {
    const connection = connections.getConnectionRecord(id);
    if (!connection) return { eligible: false, reason: "找不到所选的 SSH 凭据，请先在「连接与凭据」中添加并验证。" };
    if (connection.kind !== "ssh") return { connection, eligible: false, reason: "所选凭据不是 SSH 服务器类型。" };
    const boundDevice = devices.findSshDevicesByConnectionId(id)[0];
    if (boundDevice) return { connection, boundDevice, eligible: false, reason: `该 SSH 凭据已关联设备「${boundDevice.name}」，无需重复添加。` };
    if (!connection.hasCredential || !connection.host || !connection.username) return { connection, eligible: false, reason: "该 SSH 凭据信息不完整，请先在「连接与凭据」补全并验证。" };
    if (connection.status !== "verified" || !connection.hostFingerprint) return { connection, eligible: false, reason: "该 SSH 凭据尚未验证通过，请先在「连接与凭据」完成指纹确认与连接测试。" };
    return { connection, eligible: true };
  };
  const inspectLocalSshHost = (alias: string, sourceId?: string) => {
    const boundDevice = devices.findSshDevicesByLocalHost?.(alias, sourceId)?.[0];
    if (boundDevice) return { boundDevice, eligible: false, reason: `该 SSH 主机已关联设备「${boundDevice.name}」，无需重复添加。` };
    if (sourceId !== undefined) {
      requirePeer().target(sourceId, alias);
      return { eligible: true };
    }
    if ((discoveryOpts?.platform ?? process.platform) === "win32") return { eligible: false, reason: "当前系统暂不支持通过本机 ~/.ssh/config 接入。" };
    return { eligible: true };
  };
  const localHosts: LocalSshHostsController = {
    list: async (signal, sourceId) => {
      if (sourceId !== undefined) {
        const { sshSupported, unsupportedReason, hosts } = await requirePeer().list(sourceId, signal);
        return compact({ sshSourceDeviceId: sourceId, sshSupported, unsupportedReason, hosts: hosts.map((h) => {
          const bound = devices.findSshDevicesByLocalHost(h.alias, sourceId)[0];
          return compact({ ...h, alreadyDeviceId: bound?.id, alreadyDeviceName: bound?.name });
        }) });
      }
      const sshSupported = (discoveryOpts?.platform ?? process.platform) !== "win32";
      if (!sshSupported) return { sshSupported: false, hosts: [] };
      const discovered = await discoverLocalSshHosts({ ...discoveryOpts, signal });
      const sshConns = connections.listSshConnectionRecords?.() ?? [];
      const hosts = discovered.map((h) => {
        const matchedConn = sshConns.find((c) => !c.sshDeviceId && c.host === h.hostname && (c.port ?? 22) === h.port && (!h.user || c.username === h.user));
        const bound = devices.findSshDevicesByLocalHost?.(h.alias)?.[0]
          ?? (matchedConn ? devices.findSshDevicesByConnectionId(matchedConn.id)[0] : undefined);
        return compact({
          ...toPublicLocalSshHost(h),
          alreadyDeviceId: bound?.id,
          alreadyDeviceName: bound?.name,
          matchedConnectionId: matchedConn?.id,
        });
      });
      return { sshSupported: true, hosts };
    },
    scan: async (alias, signal, sourceId) => {
      if (sourceId !== undefined) return requirePeer().scan(sourceId, alias, signal);
      if (!localTrust) throw new DeviceConnectionError("本机 SSH 配置扫描暂不可用。", 503, "device_ssh_local_unavailable");
      return localTrust.scan(alias, signal);
    },
    trust: (alias, fingerprint, sourceId, signal) => {
      if (sourceId !== undefined) return requirePeer().trust(sourceId, alias, fingerprint, signal);
      if (!localTrust) throw new DeviceConnectionError("本机 SSH 指纹信任暂不可用。", 503, "device_ssh_local_unavailable");
      return localTrust.trust(alias, fingerprint);
    },
  };
  const resolveDevice = (id: string) => devices.view(hubPort(), `http://127.0.0.1:${hubPort()}`, devices.localNodeId).devices.find((d) => d.id === id);
  const addSshFromController = async (request: P.DeviceSshAddRequest): Promise<P.InterconnectedDevice | undefined> => {
    try {
      if (!devices.enabled) await ensureEnabled();
      const record = await connector.add(request);
      finishSshPairing(record, connector, devices);
      return resolveDevice(record.deviceId);
    } catch (error) {
      throw toDeviceSshHttpError(error);
    }
  };
  const jobs = new DeviceSshJobManager({
    connector, inspectSshCredential, inspectLocalSshHost, isEnabled: () => devices.enabled,
    recordSsh: (r) => devices.recordSsh(r), removeDevice: (id) => devices.remove(id),
    resolveDevice, toHttpError: toDeviceSshHttpError, onJobUpdate,
  });
  const origCancel = connector.cancelPending.bind(connector);
  connector.cancelPending = () => {
    jobs.cancelAll();
    origCancel();
  };
  return { connector, jobs, localHosts, inspectSshCredential, addSshFromController };
}
