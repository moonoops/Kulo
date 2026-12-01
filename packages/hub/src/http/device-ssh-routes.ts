import type {
  ConnectionRecordView,
  DeviceSshAddRequest,
  DeviceSshJobCreateRequest,
  DeviceSshOnboardingJob,
  InterconnectedDevice,
} from "@kulo/protocol";
import type { KuloConnections } from "../connections.js";
import { ConnectionVaultError } from "../connection-vault.js";
import { DeviceConnectionError } from "../device-helpers.js";
import { DeviceSshConnector } from "../device-ssh.js";
import { DeviceSshJobError, DeviceSshJobManager } from "../device-ssh-jobs.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import type { HubHttpRouteContext } from "./context.js";

export interface DeviceSshRuntime {
  connector: DeviceSshConnector;
  jobs: DeviceSshJobManager;
  inspectSshCredential: (connectionId: string) => {
    connection?: ConnectionRecordView;
    boundDevice?: { id: string; name: string };
    eligible: boolean;
    reason?: string;
  };
  addSshFromController: (request: DeviceSshAddRequest) => Promise<InterconnectedDevice | undefined>;
}

export function isAsyncSshRequest(ctx: Pick<HubHttpRouteContext, "req" | "parsedUrl">, body?: unknown): boolean {
  if (ctx.parsedUrl.searchParams.get("async") === "1" || ctx.parsedUrl.searchParams.get("async") === "true") {
    return true;
  }
  const prefer = ctx.req.headers.prefer;
  if (typeof prefer === "string" && /\brespond-async\b/i.test(prefer)) return true;
  if (body && typeof body === "object" && !Array.isArray(body) && (body as { async?: unknown }).async === true) {
    return true;
  }
  return false;
}

function sendSshJobError(ctx: Pick<HubHttpRouteContext, "res" | "sendJson">, error: unknown): void {
  if (error instanceof DeviceSshJobError) {
    ctx.sendJson(ctx.res, error.status, {
      error: error.message,
      code: error.code,
      ...(error.jobId ? { jobId: error.jobId } : {}),
      ...(error.job ? { job: error.job } : {}),
    });
    return;
  }
  const mapped = toDeviceSshHttpError(error);
  ctx.sendJson(ctx.res, mapped.status, { error: mapped.message, code: mapped.code });
}

export async function handleDeviceSshJobRoutes(
  ctx: HubHttpRouteContext,
  deps: {
    sshJobs?: DeviceSshJobManager;
    assertDeviceManageControl: (message: string, code?: string) => void;
  },
): Promise<boolean> {
  const { req, res, pathname, readJsonBody, sendJson } = ctx;
  const { sshJobs, assertDeviceManageControl } = deps;
  if (!sshJobs) return false;

  if (pathname === "/api/devices/ssh/jobs") {
    res.setHeader("cache-control", "no-store");
    if (req.method === "GET") {
      assertDeviceManageControl("请通过受信任的 Kulo 客户端查看 SSH 装配任务。");
      sendJson(res, 200, { jobs: sshJobs.list() });
      return true;
    }
    if (req.method === "POST") {
      assertDeviceManageControl("请通过受信任的 Kulo 客户端添加 SSH 设备。");
      try {
        const body = (await readJsonBody(req)) as DeviceSshJobCreateRequest;
        const result = sshJobs.start(body);
        const status = result.job.status === "running" || result.job.status === "cancelling" ? 202 : 200;
        sendJson(res, status, result);
      } catch (error) {
        sendSshJobError(ctx, error);
      }
      return true;
    }
    sendJson(res, 405, { error: "此 SSH 任务接口不支持该操作。", code: "device_ssh_method_not_allowed" });
    return true;
  }

  const jobMatch = /^\/api\/devices\/ssh\/jobs\/([^/]+)(?:\/(cancel))?$/.exec(pathname);
  if (!jobMatch) return false;

  res.setHeader("cache-control", "no-store");
  let jobId: string;
  try {
    jobId = decodeURIComponent(jobMatch[1]!);
  } catch {
    sendJson(res, 404, { error: "找不到对应的 SSH 装配任务。", code: "device_ssh_job_not_found" });
    return true;
  }
  const action = jobMatch[2];
  if (!action && req.method === "GET") {
    assertDeviceManageControl("请通过受信任的 Kulo 客户端查看 SSH 装配任务。");
    const job = sshJobs.get(jobId);
    if (!job) {
      sendJson(res, 404, { error: "找不到对应的 SSH 装配任务。", code: "device_ssh_job_not_found" });
      return true;
    }
    sendJson(res, 200, { job });
    return true;
  }
  if ((action === "cancel" && req.method === "POST") || (!action && req.method === "DELETE")) {
    assertDeviceManageControl("请通过受信任的 Kulo 客户端取消 SSH 装配任务。");
    try {
      const job = sshJobs.cancel(jobId);
      sendJson(res, 200, { job });
    } catch (error) {
      sendSshJobError(ctx, error);
    }
    return true;
  }
  sendJson(res, 405, { error: "此 SSH 任务接口不支持该操作。", code: "device_ssh_method_not_allowed" });
  return true;
}

export function startAsyncSshFromLegacyRoute(
  ctx: Pick<HubHttpRouteContext, "res" | "sendJson">,
  sshJobs: DeviceSshJobManager,
  body: DeviceSshJobCreateRequest,
): void {
  ctx.res.setHeader("cache-control", "no-store");
  try {
    const result = sshJobs.start(body);
    const status = result.job.status === "running" || result.job.status === "cancelling" ? 202 : 200;
    ctx.sendJson(ctx.res, status, result);
  } catch (error) {
    sendSshJobError(ctx, error);
  }
}

export function toDeviceSshHttpError(error: unknown): DeviceConnectionError {
  if (error instanceof DeviceConnectionError) return error;
  if (error instanceof ConnectionVaultError) {
    return new DeviceConnectionError(error.message, 503, error.code);
  }
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "device_ssh_error";
  const status = error && typeof error === "object" && "status" in error && typeof error.status === "number"
    ? error.status
    : 400;
  const message = error instanceof Error ? error.message : String(error);
  return new DeviceConnectionError(message, status, code);
}

export function createDeviceSshRuntime(deps: {
  connections: KuloConnections;
  devices: DeviceInterconnectionManager;
  hubPort: () => number;
  ensureEnabled: () => Promise<void>;
  onJobUpdate?: (job: DeviceSshOnboardingJob) => void;
}): DeviceSshRuntime {
  const { connections, devices, hubPort, ensureEnabled, onJobUpdate } = deps;
  const connector = new DeviceSshConnector({
    hubPort,
    credentials: {
      resolveVerified: (connectionId) => connections.resolveSshForDevice(connectionId, { requireVerified: true }),
      resolveForRestore: (connectionId) => connections.resolveSshForDevice(connectionId, { requireVerified: false }),
    },
    findBoundDevice: (connectionId) => devices.findSshDevicesByConnectionId(connectionId)[0],
    createInvitation: async (request) => {
      const result = devices.createInvitation({ ...request, allowLoopback: true });
      return { deviceId: result.invitation.deviceId, inviteToken: result.inviteToken };
    },
    onError: (id, message) => devices.setError(id, message),
    onAddFailed: (id) => devices.remove(id),
    redact: (text) => connections.redact(text),
  });

  connections.setSshInUseGuard((connectionId) => {
    const bound = devices.findSshDevicesByConnectionId(connectionId);
    if (bound.length > 0) {
      const names = bound.map((item) => `「${item.name}」`).join("、");
      throw Object.assign(
        new Error(`此 SSH 凭据正被设备${names}使用，请先在「设备互联」中移除对应设备。`),
        { code: "connection_in_use_by_device", status: 409 },
      );
    }
    if (connector.isAddingConnection(connectionId)) {
      throw Object.assign(
        new Error("此 SSH 凭据正在接入设备，请等待接入完成后再操作。"),
        { code: "connection_in_use_by_device", status: 409 },
      );
    }
  });

  connections.setOnSshChangedHook((event) => connector.handleConnectionChanged(event));

  const inspectSshCredential = (connectionId: string) => {
    const connection = connections.getConnectionRecord(connectionId);
    if (!connection) return { eligible: false, reason: "找不到所选的 SSH 凭据，请先在「授权凭据」中添加并验证。" };
    if (connection.kind !== "ssh") return { connection, eligible: false, reason: "所选凭据不是 SSH 服务器类型。" };
    const boundDevice = devices.findSshDevicesByConnectionId(connectionId)[0];
    if (boundDevice) {
      return { connection, boundDevice, eligible: false, reason: `该 SSH 凭据已关联设备「${boundDevice.name}」，无需重复添加。` };
    }
    if (!connection.hasCredential || !connection.host || !connection.username) {
      return { connection, eligible: false, reason: "该 SSH 凭据信息不完整，请先在「授权凭据」补全并验证。" };
    }
    if (connection.status !== "verified" || !connection.hostFingerprint) {
      return { connection, eligible: false, reason: "该 SSH 凭据尚未验证通过，请先在「授权凭据」完成指纹确认与连接测试。" };
    }
    return { connection, eligible: true };
  };

  const addSshFromController = async (request: DeviceSshAddRequest): Promise<InterconnectedDevice | undefined> => {
    try {
      if (!devices.enabled) await ensureEnabled();
      const record = await connector.add(request);
      devices.recordSsh(record);
      return devices.view(hubPort(), `http://127.0.0.1:${hubPort()}`, devices.localNodeId).devices.find((d) => d.id === record.deviceId);
    } catch (error) {
      throw toDeviceSshHttpError(error);
    }
  };

  const jobs = new DeviceSshJobManager({
    connector,
    inspectSshCredential,
    isEnabled: () => devices.enabled,
    recordSsh: (record) => devices.recordSsh(record),
    removeDevice: (deviceId) => devices.remove(deviceId),
    resolveDevice: (deviceId) =>
      devices.view(hubPort(), `http://127.0.0.1:${hubPort()}`, devices.localNodeId).devices.find((d) => d.id === deviceId),
    toHttpError: toDeviceSshHttpError,
    onJobUpdate,
  });

  const originalCancelPending = connector.cancelPending.bind(connector);
  connector.cancelPending = () => {
    jobs.cancelAll();
    originalCancelPending();
  };

  return { connector, jobs, inspectSshCredential, addSshFromController };
}
