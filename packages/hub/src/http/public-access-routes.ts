import type { IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  validateNodePublicAccessConfig,
  type DeviceInterconnectionView,
  type NodePublicAccessConfig,
} from "@kulo/protocol";
import { DeviceConnectionError } from "../device-helpers.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import type { MobileConnector } from "../mobile-connector.js";
import type { PublicEndpointsService } from "../public-endpoints.js";
import type { HubHttpRouteContext } from "./context.js";

export interface PublicAccessRoutesDeps {
  devices: Pick<DeviceInterconnectionManager, "enabled" | "localNodeId" | "requirePublicAccessTarget" | "getNodePublicAccess" |
    "setLocalPublicAccess" | "setDevicePublicAccess">;
  mobileConnector: Pick<MobileConnector, "localListenPort">;
  publicEndpoints: Pick<PublicEndpointsService, "syncLocalPublicIngress" | "syncRelayNode" |
    "peekNodeStatus" | "verifyNodePublicAccess" | "withNodeSave" | "watchPortSave">;
  getActualPort: () => number;
  getSandboxPort?: () => number | undefined;
  disconnectRelay: (nodeId: string) => void;
  deviceView: (req: IncomingMessage, url: URL) => DeviceInterconnectionView;
}

function parseConfig(body: Record<string, unknown>): NodePublicAccessConfig {
  if (typeof body.enabled !== "boolean") throw new DeviceConnectionError("公网入口开关必须为布尔值。");
  const customHost = typeof body.customHost === "string" ? body.customHost.trim() || undefined : body.customHost;
  const result = validateNodePublicAccessConfig({ ...body, customHost });
  if (!result.ok) throw new DeviceConnectionError(result.error);
  return result.config;
}

function validateListenerPorts(
  config: NodePublicAccessConfig, deps: PublicAccessRoutesDeps, local: boolean, peerPort?: number,
): void {
  if (!config.enabled) return;
  if (!local) {
    if (config.port === peerPort) {
      throw new DeviceConnectionError(`公网监听端口 ${config.port} 与目标设备的管理端口冲突。`);
    }
    return;
  }
  const hubPort = deps.getActualPort();
  if (config.port === hubPort || config.externalPort === hubPort) {
    throw new DeviceConnectionError(`公网监听端口和映射端口均不能使用主脑 HTTP 端口 ${hubPort}。`);
  }
  if (config.port === deps.getSandboxPort?.()) {
    throw new DeviceConnectionError(`公网监听端口 ${config.port} 与 MCP 沙箱端口冲突。`);
  }
  if (config.port === deps.mobileConnector.localListenPort) {
    throw new DeviceConnectionError(`公网监听端口 ${config.port} 与本机安全连接器端口冲突。`);
  }
}

// A local bind has a definite result. Remote reports and external probes can arrive after the response.
async function waitForSave(sync: Promise<void>, local: boolean, pending: () => boolean): Promise<void> {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const update = async () => {
    await sync;
    while (!controller.signal.aborted && pending()) await delay(80, undefined, options);
  };
  try {
    const statusOrDeadline = Promise.race([update(), delay(2_000, undefined, options)]);
    if (local) await Promise.all([sync, statusOrDeadline]);
    else await statusOrDeadline;
  } finally {
    controller.abort();
  }
}

export async function handlePublicAccessRoutes(ctx: HubHttpRouteContext, deps: PublicAccessRoutesDeps): Promise<boolean> {
  const { req, res, pathname, parsedUrl, authority, readJsonObject, sendJson } = ctx;
  const route = /^\/api\/devices\/([^/]+)\/public-access(\/verify)?$/.exec(pathname);
  if (!route || req.method !== (route[2] ? "POST" : "PUT")) return false;
  if (!authority.canManagePublicAccess) {
    throw new DeviceConnectionError("请通过受信任的桌面端或主机管理公网入口。", 403, "public_access_control_required");
  }
  let id: string;
  try { id = decodeURIComponent(route[1]!); }
  catch (error) {
    if (!(error instanceof URIError)) throw error;
    throw new DeviceConnectionError("设备标识无效。");
  }
  const { devices, publicEndpoints } = deps;
  const target = devices.requirePublicAccessTarget(id);
  if (route[2]) {
    sendJson(res, 200, await publicEndpoints.verifyNodePublicAccess(target.id, { force: true }));
    return true;
  }
  const config = parseConfig(await readJsonObject(req, 4 * 1024));
  await publicEndpoints.withNodeSave(target.id, () => savePublicAccess(deps, target.id, config));
  sendJson(res, 200, deps.deviceView(req, parsedUrl));
  return true;
}

async function savePublicAccess(deps: PublicAccessRoutesDeps, id: string, config: NodePublicAccessConfig): Promise<void> {
  const { devices, publicEndpoints } = deps;
  const target = devices.requirePublicAccessTarget(id);
  const local = id === devices.localNodeId;
  validateListenerPorts(config, deps, local, target.listenPort);
  const previous = devices.getNodePublicAccess(id);
  const write = (value: NodePublicAccessConfig | undefined, restoreStored = false) => {
    if (local) devices.setLocalPublicAccess(value, restoreStored);
    else {
      devices.setDevicePublicAccess(id, value);
      if (!value?.enabled || value.allowRelay === false) deps.disconnectRelay(id);
    }
  };
  const sync = () => local ? publicEndpoints.syncLocalPublicIngress() : publicEndpoints.syncRelayNode(id);
  const pending = (value: NodePublicAccessConfig | undefined) => {
    const state = publicEndpoints.peekNodeStatus(id)?.state;
    return devices.enabled && target.online && !!value?.enabled && (local || value.allowRelay !== false) &&
      (state === "starting" || state === "verifying");
  };
  write(config);
  const save = publicEndpoints.watchPortSave(id, async resumePrevious => {
    write(previous, true);
    resumePrevious();
    try { await waitForSave(sync(), local, () => pending(previous)); }
    catch { /* A retry failure must not replace the original bind conflict. */ }
  });
  let occupied = false;
  try {
    await waitForSave(sync(), local, () => !save.restoring && pending(config));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const status = publicEndpoints.peekNodeStatus(id);
    occupied = code === "public_port_in_use" || code === "EADDRINUSE" || status?.errorCode === "public_port_in_use";
    if (!occupied && !save.restoring &&
        (status?.state !== "unreachable" || status.error !== (error instanceof Error ? error.message : String(error)))) throw error;
  }
  if (occupied || save.restoring || publicEndpoints.peekNodeStatus(id)?.errorCode === "public_port_in_use") {
    await save.restore();
    throw new DeviceConnectionError(`公网监听端口 ${config.port} 已被占用，请更换端口后重试。`, 409, "public_port_in_use");
  }
}
