import type { IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { validateNodePublicAccessConfig, type DeviceInterconnectionView, type NodePublicAccessConfig } from "@kulo/protocol";
import { DeviceConnectionError } from "../device-helpers.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import type { MobileConnector } from "../mobile-connector.js";
import type { PublicEndpointsService } from "../public-endpoints.js";
import { createHubRouter, decodeUriParam, runHubRouter, type HubHttpRouteContext } from "./context.js";

export interface PublicAccessRoutesDeps {
  devices: Pick<DeviceInterconnectionManager, "enabled" | "localNodeId" | "requirePublicAccessTarget" | "getNodePublicAccess" | "setLocalPublicAccess" | "setDevicePublicAccess">;
  mobileConnector: Pick<MobileConnector, "localListenPort">;
  publicEndpoints: Pick<PublicEndpointsService, "syncLocalPublicIngress" | "syncRelayNode" | "peekNodeStatus" | "verifyNodePublicAccess" | "withNodeSave" | "watchPortSave">;
  getActualPort: () => number;
  getSandboxPort?: () => number | undefined;
  disconnectRelay: (nodeId: string) => void;
  deviceView: (req: IncomingMessage, url: URL) => DeviceInterconnectionView;
}

function validatePorts(c: NodePublicAccessConfig, deps: PublicAccessRoutesDeps, local: boolean, peerPort?: number): void {
  if (!c.enabled) return;
  if (!local) {
    if (c.port === peerPort) throw new DeviceConnectionError(`公网监听端口 ${c.port} 与目标设备的管理端口冲突。`);
    return;
  }
  const hubPort = deps.getActualPort();
  if (c.port === hubPort || c.externalPort === hubPort) throw new DeviceConnectionError(`公网监听端口和映射端口均不能使用主脑 HTTP 端口 ${hubPort}。`);
  if (c.port === deps.getSandboxPort?.()) throw new DeviceConnectionError(`公网监听端口 ${c.port} 与 MCP 沙箱端口冲突。`);
  if (c.port === deps.mobileConnector.localListenPort) throw new DeviceConnectionError(`公网监听端口 ${c.port} 与本机安全连接器端口冲突。`);
}

async function waitForSave(sync: Promise<void>, local: boolean, pending: () => boolean): Promise<void> {
  const ac = new AbortController();
  const opts = { signal: ac.signal };
  const update = async () => {
    await sync;
    while (!ac.signal.aborted && pending()) await delay(80, undefined, opts);
  };
  try {
    const raced = Promise.race([update(), delay(2_000, undefined, opts)]);
    await (local ? Promise.all([sync, raced]) : raced);
  } finally {
    ac.abort();
  }
}

async function savePublicAccess(deps: PublicAccessRoutesDeps, id: string, config: NodePublicAccessConfig): Promise<void> {
  const { devices, publicEndpoints } = deps;
  const target = devices.requirePublicAccessTarget(id);
  const local = id === devices.localNodeId;
  validatePorts(config, deps, local, target.listenPort);
  const previous = devices.getNodePublicAccess(id);
  const write = (v: NodePublicAccessConfig | undefined, restoreStored = false) => {
    if (local) return devices.setLocalPublicAccess(v, restoreStored);
    devices.setDevicePublicAccess(id, v);
    if (!v?.enabled || v.allowRelay === false) deps.disconnectRelay(id);
  };
  const sync = () => (local ? publicEndpoints.syncLocalPublicIngress() : publicEndpoints.syncRelayNode(id));
  const pending = (v: NodePublicAccessConfig | undefined) => {
    const st = publicEndpoints.peekNodeStatus(id)?.state;
    return devices.enabled && target.online && !!v?.enabled && (local || v.allowRelay !== false || v.allowVoiceEdge === true) && (st === "starting" || st === "verifying");
  };
  write(config);
  const save = publicEndpoints.watchPortSave(id, async (resumePrevious) => {
    write(previous, true);
    resumePrevious();
    await waitForSave(sync(), local, () => pending(previous)).catch(() => {});
  });
  let occupied = false;
  try {
    await waitForSave(sync(), local, () => !save.restoring && pending(config));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const st = publicEndpoints.peekNodeStatus(id);
    occupied = code === "public_port_in_use" || code === "EADDRINUSE" || st?.errorCode === "public_port_in_use";
    if (!occupied && !save.restoring && (st?.state !== "unreachable" || st.error !== (error instanceof Error ? error.message : String(error)))) throw error;
  }
  if (occupied || save.restoring || publicEndpoints.peekNodeStatus(id)?.errorCode === "public_port_in_use") {
    await save.restore();
    throw new DeviceConnectionError(`公网监听端口 ${config.port} 已被占用，请更换端口后重试。`, 409, "public_port_in_use");
  }
}

type PublicAccessCtx = HubHttpRouteContext & { deps: PublicAccessRoutesDeps };
function resolveTarget(c: PublicAccessCtx & { match?: RegExpExecArray }) {
  if (!c.authority.canManagePublicAccess) throw new DeviceConnectionError("请通过受信任的桌面端或主机管理公网入口。", 403, "public_access_control_required");
  return c.deps.devices.requirePublicAccessTarget(decodeUriParam(c.match![1]!, () => new DeviceConnectionError("设备标识无效。")));
}

const router = createHubRouter<PublicAccessCtx>([
  ["POST", /^\/api\/devices\/([^/]+)\/public-access\/verify$/, (c) => c.deps.publicEndpoints.verifyNodePublicAccess(resolveTarget(c).id, { force: true })],
  ["PUT", /^\/api\/devices\/([^/]+)\/public-access$/, async (c) => {
    const target = resolveTarget(c);
    const body = await c.readJsonObject(c.req, 4 * 1024);
    if (typeof body.enabled !== "boolean") throw new DeviceConnectionError("公网入口开关必须为布尔值。");
    const parsed = validateNodePublicAccessConfig({ ...body, customHost: typeof body.customHost === "string" ? body.customHost.trim() || undefined : body.customHost });
    if (!parsed.ok) throw new DeviceConnectionError(parsed.error);
    await c.deps.publicEndpoints.withNodeSave(target.id, () => savePublicAccess(c.deps, target.id, parsed.config));
    return c.deps.deviceView(c.req, c.parsedUrl);
  }],
]);

export const handlePublicAccessRoutes = (ctx: HubHttpRouteContext, deps: PublicAccessRoutesDeps): Promise<boolean> =>
  runHubRouter(router, { ...ctx, deps });
