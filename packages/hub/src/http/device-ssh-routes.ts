import type * as P from "@kulo/protocol";
import type { KuloConnections } from "../connections.js";
import { ConnectionVaultError } from "../connection-vault.js";
import { KuloHttpError } from "../core/errors.js";
import { compact } from "../core/validation.js";
import { DeviceConnectionError } from "../device-helpers.js";
import { DeviceSshConnector } from "../device-ssh.js";
import { DeviceSshJobError, DeviceSshJobManager } from "../device-ssh-jobs.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import { createHubRouter, decodeUriParam, jsonResponse, runHubRouter, type HubHttpRouteContext } from "./context.js";

export interface DeviceSshRuntime {
  connector: DeviceSshConnector; jobs: DeviceSshJobManager;
  inspectSshCredential: (id: string) => { connection?: P.ConnectionRecordView; boundDevice?: { id: string; name: string }; eligible: boolean; reason?: string };
  addSshFromController: (request: P.DeviceSshAddRequest) => Promise<P.InterconnectedDevice | undefined>;
}

export const isAsyncSshRequest = (ctx: Pick<HubHttpRouteContext, "req" | "parsedUrl">, body?: unknown): boolean =>
  ["1", "true"].includes(ctx.parsedUrl.searchParams.get("async") ?? "") ||
  (typeof ctx.req.headers.prefer === "string" && /\brespond-async\b/i.test(ctx.req.headers.prefer)) ||
  Boolean(body && typeof body === "object" && !Array.isArray(body) && (body as { async?: unknown }).async === true);

export function toDeviceSshHttpError(error: unknown): DeviceConnectionError {
  if (error instanceof DeviceConnectionError) return error;
  if (error instanceof ConnectionVaultError) return new DeviceConnectionError(error.message, 503, error.code);
  const rec = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  return new DeviceConnectionError(
    error instanceof Error ? error.message : String(error),
    typeof rec?.status === "number" ? rec.status : 400,
    typeof rec?.code === "string" ? rec.code : "device_ssh_error",
  );
}

function sshJobErrorEnvelope(error: unknown) {
  if (error instanceof DeviceSshJobError) {
    return jsonResponse(error.status, compact({ error: error.message, code: error.code, jobId: error.jobId, job: error.job }));
  }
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

export function startAsyncSshFromLegacyRoute(
  ctx: Pick<HubHttpRouteContext, "res" | "sendJson">,
  sshJobs: DeviceSshJobManager,
  body: P.DeviceSshJobCreateRequest,
) {
  if (typeof ctx.res.setHeader === "function") ctx.res.setHeader("cache-control", "no-store");
  const env = startSshJobEnvelope(sshJobs, body);
  ctx.sendJson(ctx.res, env.status, env.body);
}

type SshJobCtx = HubHttpRouteContext & { sshJobs: DeviceSshJobManager; assertDeviceManageControl: (msg: string, code?: string) => void };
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
  withJobId(c, "请通过受信任的 Kulo 客户端取消 SSH 装配任务。", (id) => ({ job: c.sshJobs.cancel(id) }));

const sshJobRouter = createHubRouter<SshJobCtx>([
  ["GET", "/api/devices/ssh/jobs", (c) => {
    c.assertDeviceManageControl("请通过受信任的 Kulo 客户端查看 SSH 装配任务。");
    return { jobs: c.sshJobs.list() };
  }],
  ["POST", "/api/devices/ssh/jobs", async (c) => {
    c.assertDeviceManageControl("请通过受信任的 Kulo 客户端添加 SSH 设备。");
    return startSshJobEnvelope(c.sshJobs, (await c.readJsonBody(c.req)) as P.DeviceSshJobCreateRequest);
  }],
  ["GET", /^\/api\/devices\/ssh\/jobs\/([^/]+)$/, (c) =>
    withJobId(c, "请通过受信任的 Kulo 客户端查看 SSH 装配任务。", (id) => {
      const job = c.sshJobs.get(id);
      return job ? { job } : jsonResponse(404, NOT_FOUND);
    })],
  ["POST", /^\/api\/devices\/ssh\/jobs\/([^/]+)\/cancel$/, cancelJob],
  ["DELETE", /^\/api\/devices\/ssh\/jobs\/([^/]+)$/, cancelJob],
], { allow405: true });

export async function handleDeviceSshJobRoutes(
  ctx: HubHttpRouteContext,
  deps: { sshJobs?: DeviceSshJobManager; assertDeviceManageControl: (msg: string, code?: string) => void },
): Promise<boolean> {
  if (!deps.sshJobs || !/^\/api\/devices\/ssh\/jobs(?:\/[^/]+(?:\/cancel)?)?$/.test(ctx.pathname)) return false;
  if (typeof ctx.res.setHeader === "function") ctx.res.setHeader("cache-control", "no-store");
  return runHubRouter(sshJobRouter, {
    ...ctx, sshJobs: deps.sshJobs, assertDeviceManageControl: deps.assertDeviceManageControl,
    sendJson: (res, status, payload) => ctx.sendJson(res, status, status === 405 ? { error: "此 SSH 任务接口不支持该操作。", code: "device_ssh_method_not_allowed" } : payload),
  });
}

export function createDeviceSshRuntime(deps: {
  connections: KuloConnections; devices: DeviceInterconnectionManager; hubPort: () => number;
  ensureEnabled: () => Promise<void>; onJobUpdate?: (job: P.DeviceSshOnboardingJob) => void;
}): DeviceSshRuntime {
  const { connections, devices, hubPort, ensureEnabled, onJobUpdate } = deps;
  const connector = new DeviceSshConnector({
    hubPort,
    credentials: {
      resolveVerified: (id) => connections.resolveSshForDevice(id, { requireVerified: true }),
      resolveForRestore: (id) => connections.resolveSshForDevice(id, { requireVerified: false }),
    },
    findBoundDevice: (id) => devices.findSshDevicesByConnectionId(id)[0],
    createInvitation: async (req) => {
      const r = devices.createInvitation({ ...req, allowLoopback: true });
      return { deviceId: r.invitation.deviceId, inviteToken: r.inviteToken };
    },
    onError: (id, msg) => devices.setError(id, msg),
    onAddFailed: (id) => devices.remove(id),
    redact: (text) => connections.redact(text),
  });
  connections.setSshInUseGuard((id) => {
    const bound = devices.findSshDevicesByConnectionId(id);
    if (bound.length) throw new KuloHttpError(409, "connection_in_use_by_device", `此 SSH 凭据正被设备${bound.map((i) => `「${i.name}」`).join("、")}使用，请先在「设备互联」中移除对应设备。`);
    if (connector.isAddingConnection(id)) throw new KuloHttpError(409, "connection_in_use_by_device", "此 SSH 凭据正在接入设备，请等待接入完成后再操作。");
  });
  connections.setOnSshChangedHook((e) => connector.handleConnectionChanged(e));

  const inspectSshCredential = (id: string) => {
    const connection = connections.getConnectionRecord(id);
    if (!connection) return { eligible: false, reason: "找不到所选的 SSH 凭据，请先在「授权凭据」中添加并验证。" };
    if (connection.kind !== "ssh") return { connection, eligible: false, reason: "所选凭据不是 SSH 服务器类型。" };
    const boundDevice = devices.findSshDevicesByConnectionId(id)[0];
    if (boundDevice) return { connection, boundDevice, eligible: false, reason: `该 SSH 凭据已关联设备「${boundDevice.name}」，无需重复添加。` };
    if (!connection.hasCredential || !connection.host || !connection.username) return { connection, eligible: false, reason: "该 SSH 凭据信息不完整，请先在「授权凭据」补全并验证。" };
    if (connection.status !== "verified" || !connection.hostFingerprint) return { connection, eligible: false, reason: "该 SSH 凭据尚未验证通过，请先在「授权凭据」完成指纹确认与连接测试。" };
    return { connection, eligible: true };
  };
  const resolveDevice = (id: string) =>
    devices.view(hubPort(), `http://127.0.0.1:${hubPort()}`, devices.localNodeId).devices.find((d) => d.id === id);
  const addSshFromController = async (request: P.DeviceSshAddRequest): Promise<P.InterconnectedDevice | undefined> => {
    try {
      if (!devices.enabled) await ensureEnabled();
      const record = await connector.add(request);
      devices.recordSsh(record);
      return resolveDevice(record.deviceId);
    } catch (error) {
      throw toDeviceSshHttpError(error);
    }
  };
  const jobs = new DeviceSshJobManager({
    connector, inspectSshCredential, isEnabled: () => devices.enabled,
    recordSsh: (r) => devices.recordSsh(r), removeDevice: (id) => devices.remove(id),
    resolveDevice, toHttpError: toDeviceSshHttpError, onJobUpdate,
  });
  const origCancel = connector.cancelPending.bind(connector);
  connector.cancelPending = () => {
    jobs.cancelAll();
    origCancel();
  };
  return { connector, jobs, inspectSshCredential, addSshFromController };
}
