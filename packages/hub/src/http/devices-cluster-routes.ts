import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import {
  clearConflictBackupNotice, probeRemoteClusterNode, readConflictBackupNotice,
  type ClusterFenceMonitor, type ClusterPaths,
} from "../cluster-lifecycle.js";
import { ClusterSyncHttpError, type ClusterSyncService } from "../cluster-sync.js";
import { CLUSTER_PUSH_V2_CAPABILITY, CLUSTER_PUSH_V2_FILES, readApnsDevicesVersion } from "../cluster-sync-extras.js";
import { clusterNodeUrls, fetchClusterNode } from "../cluster-sync-extras.js";
import { buildDemotedPeerConfig, syncTlsIdentityToVault } from "../cluster-tls-identity.js";
import type { CloudP2pCoordinator } from "../cloud-p2p-coordinator.js";
import { KuloHttpError } from "../core/errors.js";
import { readRawBody, type HttpMethod, type RoutePathPattern } from "../core/http-router.js";
import { compact, isRecord } from "../core/validation.js";
import type { DeviceSshConnector } from "../device-ssh.js";
import type { DeviceSshJobManager } from "../device-ssh-jobs.js";
import { DeviceConnectionError, normalizedHubUrl, type DeviceInterconnectionManager } from "../devices.js";
import type { DeviceUpdateCoordinator } from "../device-updates.js";
import type { KuloHub } from "../hub.js";
import type { MobileConnector } from "../mobile-connector.js";
import { clusterEndpointCandidates } from "../public-endpoint-candidates.js";
import type { PublicEndpointsService } from "../public-endpoints.js";
import {
  createHubRouter, decodeUriParam, errMsg, isJsonSyntaxError, jsonResponse, onResponseClosed,
  qNum, qStr, runHubRouter, writeResponse,
  type HubHttpRouteContext, type HubRouteCtx, type HubRouteOpts, type RouteRow,
} from "./context.js";
import {
  handleDeviceSshJobRoutes, isAsyncSshRequest, startAsyncSshFromLegacyRoute, toDeviceSshHttpError,
  type LocalSshHostsController,
} from "./device-ssh-routes.js";

export const mobileFeatures = { supportsPresence: true, capabilities: [...P.MOBILE_HUB_CAPABILITIES] };

function devErr(msg: string, status = 400, code?: string): never {
  throw new DeviceConnectionError(msg, status, code);
}
const plain404 = (res: http.ServerResponse): true =>
  writeResponse(res, 404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }, "Not Found");

export function handleConnectionEntryRoutes(
  req: http.IncomingMessage, res: http.ServerResponse, pathname: string,
  opts: {
    viaMobileConnector: boolean;
    devices: Pick<DeviceInterconnectionManager, "hubId" | "enabled" | "hasPendingComputerInvitations">;
    streamStaticFile: (file: string, res: http.ServerResponse, headers: http.OutgoingHttpHeaders) => void;
  },
): boolean {
  const { devices, viaMobileConnector: via } = opts;
  const reqHub = req.headers["x-kulo-hub-id"];
  if (req.method === "GET" && pathname === "/api/mobile/info" && reqHub !== undefined && reqHub !== devices.hubId) return plain404(res);
  if (via && ((req.method === "GET" && pathname === "/api/health") || pathname === "/api/internal/memory-llm" || pathname.startsWith("/api/internal/memory-llm/"))) {
    return plain404(res);
  }
  const asset = req.method === "GET" ? /^\/(?:api\/)?connect\/(install\.sh|install\.ps1|peer\.mjs)$/.exec(pathname)?.[1] : undefined;
  if (!asset) return false;
  if (via && !devices.hasPendingComputerInvitations()) return plain404(res);
  if (!devices.enabled) devErr("设备互联已关闭。", 403);
  const hdrs = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  if (asset === "peer.mjs") {
    const bundle = fileURLToPath(new URL("../../../env/dist/peer.mjs", import.meta.url));
    if (!fs.existsSync(bundle)) devErr("设备接入程序尚未构建，请先运行 pnpm build。", 503);
    opts.streamStaticFile(bundle, res, { ...hdrs, "content-type": "application/javascript; charset=utf-8", "referrer-policy": "no-referrer" });
    return true;
  }
  const raw = E.renderPeerInstaller(asset === "install.sh" ? "posix" : "powershell");
  return writeResponse(res, 200, { ...hdrs, "content-type": "text/plain; charset=utf-8" }, pathname.startsWith("/api/") ? raw.replaceAll("/connect/peer.mjs", "/api/connect/peer.mjs") : raw);
}

export function createPeerRouteUpdates() {
  const waiting = new Map<string, () => void>();
  let closed = false;
  const notify = (id?: string) => {
    if (id !== undefined) waiting.get(id)?.();
    else for (const fn of waiting.values()) fn();
  };
  return {
    notify,
    close: () => {
      closed = true;
      notify();
    },
    async wait(id: string, res: http.ServerResponse) {
      if (closed || res.destroyed) return;
      waiting.get(id)?.();
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          res.off("close", done);
          waiting.delete(id);
          resolve();
        };
        const timer = setTimeout(done, 45_000).unref();
        waiting.set(id, done);
        res.once("close", done);
      });
    },
  };
}

export function preparePrimaryDemotion(input: {
  devices: DeviceInterconnectionManager; hub: KuloHub; roleTransitions: E.DeviceRoleTransitions;
  clusterPaths: ClusterPaths; topology: P.ClusterTopology; epoch: number;
  primaryNodeId: string; preferredPrimaryNodeId: string; primaryUrl: string; peerRootDir?: string;
}) {
  const { devices, hub, roleTransitions, clusterPaths, topology, epoch, primaryNodeId, preferredPrimaryNodeId, primaryUrl } = input;
  const selfRec = devices.getSelfDeviceRecord();
  if (!selfRec?.syncToken) return undefined;
  const hubs = topology.hubs.map((h) => ({
    ...h, role: (h.nodeId === primaryNodeId ? "primary" : "standby") as "primary" | "standby",
    priority: h.nodeId === primaryNodeId ? 0 : Math.max(1, h.priority),
  }));
  const selfTokens = { envToken: selfRec.envToken, clientToken: selfRec.clientToken, syncToken: selfRec.syncToken };
  const change = roleTransitions.demoteToPeer(buildDemotedPeerConfig({
    deviceId: devices.localNodeId, name: selfRec.name, hubUrl: primaryUrl, selfTokens,
    rootDir: selfRec.rootDir || input.peerRootDir || hub.config.localEnvRoot || hub.config.stateDir,
    cluster: { ...topology, epoch, primaryNodeId, preferredPrimaryNodeId, updatedAt: Date.now(), hubs },
    publicAccess: devices.getNodePublicAccess(devices.localNodeId),
    standbyPublicKey: selfRec.standbyPublicKey, identityPublicKey: selfRec.identityPublicKey,
  }));
  const saveMembership = () => E.saveClusterMembership(clusterPaths.clusterMembershipPath, {
    version: 1, hubId: devices.hubId, nodeId: devices.localNodeId, myRole: "standby",
    epoch, primaryNodeId, preferredPrimaryNodeId, selfTokens, hubs, updatedAt: Date.now(),
  });
  return { change, saveMembership };
}

export interface DevicesClusterRoutesDeps {
  devices: DeviceInterconnectionManager; deviceUpdates: DeviceUpdateCoordinator; sshDevices: DeviceSshConnector; sshJobs?: DeviceSshJobManager;
  localSshHosts?: LocalSshHostsController;
  mobileConnector: MobileConnector;
  cloudP2p?: Pick<CloudP2pCoordinator, "enabled" | "getPolicy" | "createPairingSession" | "cancelPairingSession">;
  roleTransitions: E.DeviceRoleTransitions; clusterSync: ClusterSyncService; fenceMonitor: ClusterFenceMonitor;
  clusterPaths: ClusterPaths; clusterNonceGuard: E.ClusterNonceGuard;
  peerRouteUpdates: ReturnType<typeof createPeerRouteUpdates>; peerRootDir?: string;
  getActualPort: () => number; isClusterActive: () => boolean;
  ensurePrimaryClusterKeys: () => Promise<{ x25519PublicKey: string; ed25519PublicKey: string }>;
  persistPrimaryClusterMembership: (origin?: string) => void;
  requireMobileConnector: (req: http.IncomingMessage) => void;
  publicEndpoints: Pick<PublicEndpointsService, "buildMobileMetadata" | "computeProbeProof" | "discoverableRelays" | "getNodeStatus" | "routeForOrigin">;
  deviceView: (req: http.IncomingMessage, url: URL) => P.DeviceInterconnectionView;
  setInterconnectionFromHttp: (res: http.ServerResponse, enabled: boolean, force?: boolean) => Promise<void>;
  prepareJoinPeer: (input: P.DeviceChatInvitation, force: boolean, id?: string, rootDir?: string) => Promise<E.PreparedDeviceRoleChange>;
  performRemoveDevice: (id: string, force: boolean) => Promise<void>;
}

type PreAuthDeps = Pick<
  DevicesClusterRoutesDeps,
  "devices" | "clusterSync" | "clusterNonceGuard" | "getActualPort" | "isClusterActive" | "ensurePrimaryClusterKeys"
> & {
  hub: KuloHub; isClosing: () => boolean;
  restoreMobileConnector: () => Promise<void> | undefined;
  peerHubRoutes: () => Pick<P.DevicePeerConfig, "hubSpkiSHA256" | "hubEndpoints">;
};
type PreAuthCtx = Pick<HubHttpRouteContext, "req" | "res" | "parsedUrl" | "pathname" | "readJsonBody" | "sendJson" | "requestOrigin"> & { deps: PreAuthDeps };

const verifyClusterAuth = (
  req: http.IncomingMessage, pathname: string, guard: E.ClusterNonceGuard,
  resolveSecret: (nodeId: string) => string | undefined, body?: Buffer,
) => guard.verifyAndConsume({
  headerValue: typeof req.headers[E.CLUSTER_AUTH_HEADER] === "string" ? req.headers[E.CLUSTER_AUTH_HEADER] : undefined,
  method: req.method ?? "GET", pathWithQuery: req.url ?? pathname, body, resolveSecret,
});

async function runSyncEndpoint(c: PreAuthCtx, run: (nodeId: string, nonce: string, rawBody?: Buffer) => Promise<unknown>) {
  const { devices, clusterNonceGuard } = c.deps;
  const header = c.req.headers[E.CLUSTER_AUTH_HEADER];
  const parsed = E.parseClusterAuthHeader(typeof header === "string" ? header : undefined);
  if (!parsed) return jsonResponse(401, { error: "Unauthorized", code: "invalid_auth_header" });
  const rawBody = c.req.method === "POST" ? await readRawBody(c.req, 512 * 1024) : undefined;
  if (!devices.getStandbyRecord(parsed.nodeId)) return jsonResponse(403, { error: "该设备未获授权或已取消备用主机资格。", code: "standby_revoked" });
  const auth = verifyClusterAuth(c.req, c.pathname, clusterNonceGuard, (id) => devices.resolveSyncSecret(id), rawBody);
  if (!auth.ok) return jsonResponse(401, { error: "Unauthorized", code: auth.reason });
  await c.deps.ensurePrimaryClusterKeys();
  return run(auth.nodeId, auth.nonce, rawBody);
}

const syncRoute = (
  method: "GET" | "POST", p: string,
  fn: (c: HubRouteCtx<PreAuthCtx>, n: string, nonce: string, raw?: Buffer) => Promise<unknown>,
): RouteRow<PreAuthCtx> => [method, p, (c) => runSyncEndpoint(c, (n, nonce, raw) => fn(c, n, nonce, raw))];

const preAuthRouter = createHubRouter<PreAuthCtx>([
  ["POST", "/api/devices/pair", async (c) => {
    const { devices } = c.deps;
    if (!isRecord(c.body)) devErr("配对请求无效。");
    const paired = devices.pair(c.body);
    await c.deps.restoreMobileConnector();
    if (!devices.isActivePairedPrincipal(paired.deviceId)) devErr("设备配对已撤销。", 403, "device_revoked");
    const cluster = c.deps.isClusterActive() ? devices.buildClusterTopology(c.deps.getActualPort(), c.requestOrigin(c.req)) : undefined;
    return { ...paired, ...c.deps.peerHubRoutes(), cluster };
  }, { json: "any", maxBytes: 32 * 1024 }],
  ["GET", /^\/(?:api\/cluster\/node|_kulo\/cluster)\/status$/, (c) => {
    const { devices, clusterSync, clusterNonceGuard } = c.deps;
    const auth = verifyClusterAuth(c.req, c.pathname, clusterNonceGuard, (id) => devices.resolveClientSecret(id) ?? devices.resolveSyncSecret(id));
    if (!auth.ok) return jsonResponse(401, { error: "Unauthorized", code: auth.reason });
    return compact({
      version: 1 as const, hubId: devices.hubId, nodeId: devices.localNodeId,
      name: devices.view(c.deps.getActualPort(), c.requestOrigin(c.req)).hubName, role: "primary" as const,
      active: !c.deps.isClosing(), epoch: devices.clusterEpoch, primaryNodeId: devices.primaryNodeId,
      preferredPrimaryNodeId: devices.preferredPrimaryNodeId, isPreferredPrimary: devices.primaryNodeId === devices.preferredPrimaryNodeId,
      syncedGeneration: clusterSync.currentGeneration, canPromote: false,
      handoverInProgress: c.deps.hub.isHandoverBarrierActive, identityPublicKey: devices.identityPublicKey,
    }) satisfies P.ClusterNodeStatus;
  }],
  syncRoute("GET", "/api/cluster/sync/manifest", (c, n, nonce) => c.deps.clusterSync.serveManifest(n, nonce)),
  syncRoute("POST", "/api/cluster/sync/sqlite-pages", (c, n, nonce, raw) => {
    let body: { generation?: unknown; db?: unknown; pages?: unknown };
    try {
      body = raw && raw.byteLength > 0 ? JSON.parse(raw.toString("utf8")) : {};
    } catch {
      throw new ClusterSyncHttpError(400, "invalid_json", "同步页请求 JSON 无效。");
    }
    return c.deps.clusterSync.serveSqlitePages(n, nonce, body);
  }),
  syncRoute("GET", "/api/cluster/sync/file", (c, n, nonce) => c.deps.clusterSync.serveFile(n, nonce, compact({
    generation: Number(qStr(c, "generation")), relPath: qStr(c, "path") ?? "", offset: qNum(c, "offset"), length: qNum(c, "length"),
  }))),
  syncRoute("GET", "/api/cluster/sync/vault", (c, n, nonce) => c.deps.clusterSync.serveVault(n, nonce, Number(qStr(c, "generation")))),
  [["GET", "POST", "PUT", "PATCH", "DELETE"], /^\/api\/cluster\/sync\//, (c) => runSyncEndpoint(c, async () => jsonResponse(404, { error: "同步接口不存在。" }))],
]);

export const handlePreAuthClusterAndPairRoutes = (
  ctx: Pick<HubHttpRouteContext, "req" | "res" | "parsedUrl" | "pathname" | "readJsonBody" | "sendJson" | "requestOrigin">,
  deps: PreAuthDeps,
): Promise<boolean> => runHubRouter(preAuthRouter, { ...ctx, deps });

type MobileEntryCtx = Pick<HubHttpRouteContext, "req" | "res" | "pathname" | "readJsonBody" | "sendJson" | "requestOrigin"> & {
  parsedUrl: URL;
  deps: Pick<DevicesClusterRoutesDeps, "devices" | "mobileConnector" | "cloudP2p" | "requireMobileConnector" | "publicEndpoints" | "clusterNonceGuard" | "peerRouteUpdates">;
};

async function mobileMeta(deps: Pick<DevicesClusterRoutesDeps, "mobileConnector" | "publicEndpoints">) {
  const status = await deps.mobileConnector.status();
  return { status, meta: deps.publicEndpoints.buildMobileMetadata(status) };
}

const mobileEntryRouter = createHubRouter<MobileEntryCtx>([
  ["GET", "/api/devices/peer-routes", async (c) => {
    const { req, res, pathname, deps } = c;
    const pathWithQuery = req.url ?? pathname;
    const isPairedPc = (id: string) => !deps.devices.isSshPrincipal(id) && !deps.devices.isMobilePrincipal(id);
    let secret: string | undefined;
    const auth = verifyClusterAuth(req, pathname, deps.clusterNonceGuard, (id) => isPairedPc(id) ? (secret = deps.devices.resolveClientSecret(id)) : undefined);
    if (!auth.ok || !secret) devErr("请使用已配对电脑的凭据。", 401, "unauthorized");
    const readSnapshot = () => {
      const transport = deps.mobileConnector.activeStatus;
      if (!transport) devErr("主机安全连接尚未就绪。", 503, "connector_unavailable");
      const { hubId, spkiSHA256, candidates } = deps.publicEndpoints.buildMobileMetadata(transport);
      return { hubId, hubSpkiSHA256: spkiSHA256, hubEndpoints: clusterEndpointCandidates(candidates) };
    };
    let snapshot = readSnapshot();
    const after = new URL(pathWithQuery, "http://localhost").searchParams.get("after");
    if (after && after === createHash("sha256").update(JSON.stringify(snapshot)).digest("hex")) {
      await deps.peerRouteUpdates.wait(auth.nodeId, res);
      if (res.destroyed) return;
      if (deps.devices.resolveClientSecret(auth.nodeId) !== secret || !isPairedPc(auth.nodeId)) devErr("请使用已配对电脑的凭据。", 401, "unauthorized");
      snapshot = readSnapshot();
    }
    res.setHeader(E.CLUSTER_AUTH_HEADER, E.createClusterAuthHeader({ secret, nodeId: auth.nodeId, method: "RESPONSE", pathWithQuery, nonce: auth.nonce, body: JSON.stringify(snapshot) }).header);
    return snapshot;
  }],
  ["GET", "/api/mobile/info", async (c) => {
    c.deps.requireMobileConnector(c.req);
    const nonce = c.req.headers["x-kulo-probe-nonce"];
    const proof = typeof nonce === "string" && c.deps.publicEndpoints.computeProbeProof(nonce, c.requestOrigin(c.req));
    if (proof) c.res.setHeader("X-Kulo-Probe-Proof", proof);
    const { status, meta: { version, hubId, hubName, spkiSHA256 } } = await mobileMeta(c.deps);
    return compact({ version, hubId, hubName, spkiSHA256, candidates: status.candidates, ...mobileFeatures, cloudP2PPolicy: c.deps.cloudP2p?.getPolicy() });
  }],
  ["POST", "/api/mobile/pair", async (c) => {
    c.deps.requireMobileConnector(c.req);
    const body = await c.readJsonBody(c.req, 32 * 1024).catch((error) => {
      if (isJsonSyntaxError(error)) devErr("手机配对请求 JSON 无效。", 400, "mobile_invalid_request");
      throw error;
    });
    const { meta } = await mobileMeta(c.deps);
    const profile = c.deps.devices.pairMobile(body, meta.spkiSHA256, c.deps.cloudP2p ? { ...meta, cloudP2PPolicy: c.deps.cloudP2p.getPolicy() } : meta);
    if (isRecord(body) && typeof body.invitationId === "string") void c.deps.cloudP2p?.cancelPairingSession(body.invitationId);
    return profile;
  }],
]);

export const handleMobileEntryRoutes = (
  ctx: Pick<HubHttpRouteContext, "req" | "res" | "pathname" | "readJsonBody" | "sendJson" | "requestOrigin">,
  deps: MobileEntryCtx["deps"],
): Promise<boolean> => runHubRouter(mobileEntryRouter, { ...ctx, parsedUrl: new URL(ctx.pathname, "http://localhost"), deps });

type DeviceCtx = HubHttpRouteContext & { deps: DevicesClusterRoutesDeps };
type DevGuard = "manage" | "desktop" | "local" | "owner" | "standby";
const canManage = (c: DeviceCtx) => Boolean(c.authority.canManageDevices ?? (c.authority.hasOwnerHubControl || c.authority.isTrustedMobilePeer));
const isDesktop = (c: DeviceCtx) => c.authority.hasOwnerHubControl && !c.authority.isMobilePrincipal && !c.authority.isSshPrincipal;
const assertPerm = (ok: boolean | undefined, msg: string, code = "device_owner_control_required") => {
  if (!ok) devErr(msg, 403, code);
};
const localView = (d: DevicesClusterRoutesDeps) => d.devices.view(d.getActualPort(), `http://127.0.0.1:${d.getActualPort()}`);
const sshView = (c: DeviceCtx): P.DeviceInterconnectionView => {
  const view = c.deps.deviceView(c.req, c.parsedUrl);
  if (!canManage(c)) return view;
  const sshOnboarding = c.deps.sshDevices.listOnboardingProgress();
  return sshOnboarding.length ? { ...view, sshOnboarding } : view;
};

function devRow(
  method: HttpMethod, p: RoutePathPattern,
  run: (c: HubRouteCtx<DeviceCtx>) => unknown | Promise<unknown>,
  opts: HubRouteOpts & { guard?: DevGuard; enabled?: boolean; mobile?: boolean } = {},
): RouteRow<DeviceCtx> {
  const { guard, enabled, mobile, ...routeOpts } = opts;
  return [method, p, (c) => {
    if (guard === "manage") assertPerm(canManage(c), "请通过受信任的 Kulo 客户端执行此操作。");
    else if (guard === "desktop") assertPerm(isDesktop(c), "请通过受信任的桌面端或主机执行此操作。");
    else if (guard === "owner") assertPerm(c.authority.hasOwnerHubControl, "请通过受信任的 Kulo 客户端执行此操作。");
    else if (guard === "local" && !c.authority.isHubLocalDisplay) devErr("请在主脑设备上执行此操作。", 403);
    else if (guard === "standby") assertPerm(c.authority.canManageStandby, "请通过受信任的 Kulo 交互客户端管理备用主机。", "standby_local_control_required");
    if (enabled && !c.deps.devices.enabled) devErr("请先开启设备互联。", 409);
    if (mobile) c.deps.requireMobileConnector(c.req);
    return run(c);
  }, Object.keys(routeOpts).length ? routeOpts : undefined];
}

async function computerInvitationTarget(c: DeviceCtx, rawUrl: unknown, requirePinned = false) {
  const { devices, publicEndpoints } = c.deps;
  const hubUrl = normalizedHubUrl(rawUrl);
  let origin: string | undefined;
  if (hubUrl.startsWith("https://") && devices.hasPublicOrRelayAccessConfigured()) {
    const target = new URL(hubUrl);
    target.hostname = target.hostname.replace(/\.+$/u, "");
    const view = localView(c.deps);
    for (const d of view.devices) publicEndpoints.getNodeStatus(d.id, view);
    if (publicEndpoints.routeForOrigin(target.origin)) origin = target.origin;
  }
  if (origin) {
    const status = await c.deps.mobileConnector.status();
    if (!P.isValidSpkiSha256(status.spkiSHA256)) devErr("未能获取主脑的 TLS 身份指纹。", 503, "connector_invalid_status");
    const { candidates, hubName } = publicEndpoints.buildMobileMetadata(status);
    if (candidates.some((x) => x.origin === origin && (x.route === "public" || x.route === "relay") && x.tlsPinned !== false)) {
      return { hubUrl: origin, spkiSHA256: status.spkiSHA256, hubName: c.hub.connectionManager.redact(hubName) };
    }
  } else if (!requirePinned) return { hubUrl };
  devErr("所选公网入口已不可用，请刷新地址后重试。", 409, "device_address_unavailable");
}

async function runClusterHandover(c: HubRouteCtx<DeviceCtx>) {
  const d = c.deps;
  const { devices, roleTransitions, clusterSync, fenceMonitor, clusterPaths } = d;
  assertPerm(c.authority.canManageStandby, "请通过受信任的 Kulo 交互客户端执行主机切换。", "handover_control_required");
  if (!roleTransitions.canJoin) devErr("当前运行模式不支持切换主机。", 409, "handover_unsupported");
  const raw = typeof c.body.targetNodeId === "string" ? c.body.targetNodeId.trim() : "";
  const targetNodeId = raw || (devices.preferredPrimaryNodeId !== devices.primaryNodeId ? devices.preferredPrimaryNodeId : "");
  if (!targetNodeId || devices.isLocalPrincipal(targetNodeId)) devErr("请选择要切换的目标备用主机。", 400, "invalid_handover_target");
  const targetRec = devices.getStandbyRecord(targetNodeId);
  if (!targetRec?.syncToken) devErr("目标设备不是已启用的备用主机。", 404, "standby_not_found");
  const targetEnv = c.hub.envManager.getEnvDescriptor(targetNodeId);
  if (!targetEnv?.online) devErr("目标备用主机当前离线，无法无损切换。", 409, "standby_offline");
  const supportsPushV2 = targetEnv.capabilities?.includes(CLUSTER_PUSH_V2_CAPABILITY);
  const pushUpgrade = () => new DeviceConnectionError("目标备用主机版本过旧，不支持新版推送与外部通知同步，请升级后重试。", 409, "standby_capability_required");
  if (!supportsPushV2 && [...new Set([clusterPaths.hubStateDir, c.hub.config.stateDir])].some(
    (dir) => CLUSTER_PUSH_V2_FILES.some((n) => fs.lstatSync(path.join(dir, n), { throwIfNoEntry: false })) || readApnsDevicesVersion(path.join(dir, "apns-devices.json")) === 2,
  )) throw pushUpgrade();
  if (!targetEnv.capabilities?.includes(P.BUILTIN_MEMORY_SYNC_CAPABILITY)) devErr("目标备用主机版本过旧，不支持内置记忆同步，请升级后重试。", 409, "standby_capability_required");
  const port = d.getActualPort();
  const topology = devices.buildClusterTopology(port, c.requestOrigin(c.req));
  const targetHub = topology.hubs.find((h) => h.nodeId === targetNodeId);
  const targetUrls = targetHub ? clusterNodeUrls(targetHub) : [];
  if (!targetHub || !targetUrls.length) devErr("未找到目标备用主机的可访问地址。", 409, "standby_address_unavailable");
  const activeWork = await c.hub.inspectActiveWorkForHandover();
  if (activeWork.busy && c.body.force !== true) return jsonResponse(409, { error: "当前有正在进行的对话或任务，是否停止并切换主机？", code: "handover_busy", ...activeWork });
  if (activeWork.busy) await c.hub.abortActiveWorkForHandover(10_000);
  await d.ensurePrimaryClusterKeys();
  if (c.hub.isHandoverBarrierActive) devErr("主机正在切换，请稍候。", 409, "cluster_handover_in_progress");
  const selfRec = devices.getSelfDeviceRecord();
  if (!selfRec?.syncToken) devErr("本机缺少集群同步凭证，无法切回。", 500, "handover_self_credentials_missing");
  syncTlsIdentityToVault(clusterPaths.hubStateDir, clusterPaths.dataDir, devices.hubId);
  const targetEpoch = devices.clusterEpoch + 1;
  const primaryUrl = devices.localHubUrls(port, c.requestOrigin(c.req))[0] ?? `http://127.0.0.1:${port}`;
  fenceMonitor.pause();
  c.hub.beginHandoverBarrier(null);
  let confirmed = false;
  try {
    const finalManifest = await clusterSync.flushNow();
    if (!supportsPushV2 && finalManifest.requiredCapabilities?.includes(CLUSTER_PUSH_V2_CAPABILITY)) throw pushUpgrade();
    const acceptPath = "/_kulo/cluster/handover-accept";
    const acceptBody = JSON.stringify({ hubId: devices.hubId, targetEpoch, finalGeneration: finalManifest.generation, primaryUrl });
    const accepted = await E.probeUrlsHappyEyeballs(targetUrls, async (origin, signal) => {
      const { header } = E.createClusterAuthHeader({ secret: targetRec.syncToken!, nodeId: devices.localNodeId, method: "POST", pathWithQuery: acceptPath, body: acceptBody });
      const r = await fetchClusterNode(`${origin}${acceptPath}`, {
        method: "POST", headers: { "content-type": "application/json", [E.CLUSTER_AUTH_HEADER]: header }, body: acceptBody, signal,
      }, targetHub.spkiSHA256, targetHub.nodeId);
      if (!r.ok) throw new Error((await r.text().catch(() => "")) || `HTTP ${r.status}`);
      return origin;
    }, { timeoutMs: 25_000, staggerMs: 150 }).catch(() => devErr("目标备用主机未能完成切回前同步，原主机已恢复服务。", 502, "handover_accept_failed"));
    let newPrimaryUrl = accepted.url;
    let activeEpoch = targetEpoch;
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
      try {
        const active = await E.probeUrlsHappyEyeballs([accepted.url, ...targetUrls], async (origin, signal) => {
          const st = await probeRemoteClusterNode(origin, devices.localNodeId, selfRec.clientToken, signal, targetHub);
          if (st?.hubId !== devices.hubId || st.role !== "primary" || !st.active || st.epoch < targetEpoch) throw new Error("目标主机尚未激活。");
          return st.epoch;
        }, { timeoutMs: 2_500 });
        newPrimaryUrl = active.url;
        activeEpoch = active.value;
        confirmed = true;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!confirmed) devErr("目标主机启动确认超时，原主机已恢复服务。", 504, "handover_activation_timeout");
    const demotion = preparePrimaryDemotion({
      devices, hub: c.hub, roleTransitions, clusterPaths, topology, epoch: activeEpoch,
      primaryNodeId: targetNodeId, preferredPrimaryNodeId: devices.preferredPrimaryNodeId, primaryUrl: newPrimaryUrl, peerRootDir: d.peerRootDir,
    })!;
    fenceMonitor.stop();
    const startDemote = onResponseClosed(c.res, () => setTimeout(() => void demotion.change.start(), 25));
    try {
      demotion.saveMembership();
      c.hub.envManager.broadcastClusterHandover({
        hubId: devices.hubId, epoch: activeEpoch, newPrimaryNodeId: targetNodeId,
        newPrimaryUrls: [newPrimaryUrl, ...targetUrls.filter((u) => u !== newPrimaryUrl)],
      });
      await clusterSync.close();
      c.sendJson(202, { ok: true, targetNodeId, newPrimaryUrl, epoch: activeEpoch, receipt: demotion.change.receipt });
    } finally {
      if (c.res.destroyed) startDemote();
    }
  } catch (error) {
    if (!confirmed) c.hub.releaseHandoverBarrier();
    if (d.isClusterActive()) fenceMonitor.start();
    throw error;
  }
}

const DEVICE_ID_RE = /^\/api\/devices\/(?!chat-invitations$|role-transition$|join$|invitations$|ssh$|cluster-status$|cluster-conflict-notice$|peer-routes$|pair$|check-updates$|peer-bundle$|peer-deps\.cjs$)([^/]+)$/;

const deviceRouter = createHubRouter<DeviceCtx>([
  devRow("GET", "/api/mobile/connection", async (c) => {
    const d = c.deps;
    const cloudP2PPolicy = d.cloudP2p?.getPolicy();
    if (c.authority.isMobilePrincipal) d.requireMobileConnector(c.req);
    else assertPerm(c.authority.hasOwnerHubControl, "请通过受信任的 Kulo 客户端查看手机连接配置。");
    const { status, meta } = await mobileMeta(d);
    if (c.authority.isMobilePrincipal) {
      return { ...d.devices.mobileProfile(c.currentDevice(c.req, c.parsedUrl), cloudP2PPolicy ? { ...meta, cloudP2PPolicy } : meta, "hub-snapshot"), tailscale: status.tailscale };
    }
    return compact({ ...meta, tailscale: status.tailscale, cloudP2PPolicy, discoverableRelays: c.authority.canManagePublicAccess ? d.publicEndpoints.discoverableRelays() : undefined });
  }, { enabled: true }),
  devRow("POST", "/api/mobile/connection/login", async (c) => ({ authURL: await c.deps.mobileConnector.login() }), { guard: "desktop", enabled: true }),
  devRow("POST", "/api/mobile/invitations", async (c) => {
    const d = c.deps;
    const b = c.body;
    let companionDeviceId = b.companionDeviceId;
    if (b.targetPlatform === "watchos" && c.authority.isMobilePrincipal) {
      const id = c.authority.principalId;
      assertPerm(c.authority.isTrustedMobilePeer && Boolean(id) && d.devices.mobileIdentity(id!)?.platform === "ios", "请通过已配对的 iPhone 添加 Apple Watch。", "mobile_companion_required");
      companionDeviceId = id;
    } else assertPerm(isDesktop(c), "请通过受信任的桌面端或主机添加手机。");
    if (!d.devices.enabled) devErr("请先开启设备互联。", 409);
    const { meta } = await mobileMeta(d);
    let pairing: Awaited<ReturnType<NonNullable<typeof d.cloudP2p>["createPairingSession"]>> | undefined;
    if (d.cloudP2p?.enabled && b.targetPlatform !== "watchos") {
      try {
        pairing = await d.cloudP2p.createPairingSession({ hubId: d.devices.hubId, spkiSHA256: meta.spkiSHA256 });
      } catch (error) {
        if (!meta.candidates.length) throw error;
      }
    }
    try {
      const created = d.devices.createMobileInvitation(compact({
        name: b.name, targetPlatform: b.targetPlatform, deviceNameHint: b.deviceNameHint,
        companionDeviceId, ...meta, p2pPairing: pairing?.pairing,
      }), "hub-snapshot");
      pairing?.bindInvitation(created.id);
      return jsonResponse(201, created);
    } catch (error) {
      await pairing?.cancel();
      throw error;
    }
  }, { guard: "manage", json: "obj", maxBytes: 4 * 1024 }),
  devRow("DELETE", "/api/mobile/invitations/:id", (c) => {
    c.deps.devices.cancelMobileInvitation(c.params.id!);
    void c.deps.cloudP2p?.cancelPairingSession(c.params.id!);
    return { ok: true };
  }, { guard: "desktop" }),
  devRow("POST", "/api/mobile/connection/lease", async (c) => {
    const id = c.currentDevice(c.req, c.parsedUrl);
    if (c.deps.devices.mobileIdentity(id)?.platform === "watchos") devErr("Apple Watch 不支持执行设备连接。", 403, "mobile_env_unsupported");
    const { mode = "replace" } = c.body;
    if (mode !== "staged" && mode !== "replace") devErr("手机连接租约模式无效。", 400, "invalid_request");
    c.deps.devices.mobileProfile(id, (await mobileMeta(c.deps)).meta, "hub-snapshot");
    if (c.res.destroyed || c.req.aborted) return;
    const lease = randomBytes(32).toString("base64url");
    c.hub.envManager.setDeviceConnectionLease(id, lease, { mode });
    return { lease };
  }, { mobile: true, json: "obj", maxBytes: 4 * 1024 }),
  devRow("GET", "/api/mobile/probe/media", (c) => {
    writeResponse(c.res, 200, { "content-type": "application/octet-stream", "cache-control": "no-store" }, "Kulo mobile transport media probe.\n".repeat(2048));
  }, { mobile: true }),
  ["GET", "/api/devices", (c) => sshView(c)],
  devRow("PATCH", "/api/devices", async (c) => {
    if (typeof c.body?.enabled !== "boolean") devErr("互联开关状态无效。");
    await c.deps.setInterconnectionFromHttp(c.res, c.body.enabled, c.body.force === true);
    return sshView(c);
  }, { guard: "local", json: "any" }),
  devRow("POST", "/api/devices/chat-invitations", async (c) => {
    const { devices, setInterconnectionFromHttp } = c.deps;
    if (typeof c.body.enable !== "boolean" || typeof c.body.hubId !== "string") devErr("接入邀请请求无效。");
    if (c.body.hubId !== devices.hubId) devErr("这条邀请卡属于其他主机。", 409, "device_host_changed");
    if (!devices.enabled && !c.body.enable) devErr("请开启设备互联后复制。", 409, "device_interconnection_disabled");
    const lv = localView(c.deps);
    if (!lv.hubUrls[0]) devErr("未找到其他设备可访问的本机网络地址。", 409, "device_address_unavailable");
    if (!devices.enabled) await setInterconnectionFromHttp(c.res, true);
    const target = await computerInvitationTarget(c, lv.hubUrls[0]);
    const { invitation, inviteToken } = devices.createInvitation({ hubUrl: target.hubUrl });
    return jsonResponse(201, {
      instruction: P.formatDeviceChatInvitation({ ...target, inviteToken, hubId: devices.hubId, hubName: c.hub.connectionManager.redact(lv.hubName) }),
      expiresAt: invitation.expiresAt,
    });
  }, { guard: "manage", json: "obj", maxBytes: 4 * 1024 }),
  devRow("GET", "/api/devices/role-transition", (c) => {
    const transition = c.deps.roleTransitions.lookup(qStr(c, "id") ?? "");
    if (!transition) devErr("未找到这次运行模式切换。", 404);
    return transition;
  }, { guard: "local" }),
  devRow("POST", "/api/devices/join", async (c) => {
    const b = c.body;
    if (typeof b?.input !== "string" || !b.input.trim()) devErr("请粘贴设备接入命令或输入主机地址。");
    let parsed: P.DeviceChatInvitation;
    try {
      parsed = P.parseDeviceJoinInput(b.input, typeof b.token === "string" ? b.token : undefined);
    } catch (error) {
      devErr(error instanceof Error ? error.message : "无效的设备接入命令。", 400);
    }
    if (b.rootDir !== undefined && (typeof b.rootDir !== "string" || !b.rootDir.trim() || b.rootDir.length > 4096 || b.rootDir.includes("\0"))) devErr("设备工作目录无效。", 400);
    const rawId = c.req.headers["x-kulo-transition-id"];
    const tid = typeof rawId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(rawId) ? rawId : undefined;
    const change = await c.deps.prepareJoinPeer(parsed, b.force === true, tid, b.rootDir as string | undefined);
    const run = onResponseClosed(c.res, change.start);
    if (c.res.destroyed) run();
    else return jsonResponse(202, change.receipt);
  }, { guard: "local", json: "any" }),
  devRow("POST", "/api/devices/invitations", async (c) => {
    const b = c.body;
    if (!b || typeof b !== "object" || (b.requirePinned !== undefined && typeof b.requirePinned !== "boolean")) devErr("添加设备请求无效。");
    if (!c.deps.devices.enabled) devErr("请先开启设备互联。", 409);
    const target = await computerInvitationTarget(c, b.hubUrl, b.requirePinned === true);
    const { invitation, inviteToken } = c.deps.devices.createInvitation({ name: b.name, hubUrl: target.hubUrl });
    if (target.spkiSHA256) {
      const input = { ...target, inviteToken, hubId: c.deps.devices.hubId };
      Object.assign(invitation, P.formatDeviceInstallerInstructions(input), { joinInstruction: P.formatDeviceChatInvitation(input) });
    }
    return jsonResponse(201, invitation);
  }, { guard: "manage", json: "any" }),
  devRow("DELETE", "/api/devices/invitations/:id", (c) => {
    c.deps.devices.cancelInvitation(c.params.id!);
    return { ok: true };
  }, { guard: "manage" }),
  devRow("POST", "/api/devices/ssh", async (c) => {
    const { devices, sshDevices, sshJobs, deviceView } = c.deps;
    const body = c.body as unknown as P.DeviceSshJobCreateRequest;
    if (sshJobs && isAsyncSshRequest(c, body)) {
      startAsyncSshFromLegacyRoute({ res: c.res, sendJson: (_r, s, p) => c.sendJson(s, p) }, sshJobs, body);
      return;
    }
    c.res.setTimeout?.(600_000);
    const closed = () => c.res.destroyed || c.res.writableEnded;
    const signal = c.req.aborted || closed() ? AbortSignal.abort() : c.signal;
    try {
      const record = await sshDevices.add(body as P.DeviceSshAddRequest, { signal });
      if (signal.aborted || closed()) {
        sshDevices.remove(record.deviceId);
        devices.remove(record.deviceId);
        return;
      }
      devices.recordSsh(record);
      return jsonResponse(201, deviceView(c.req, c.parsedUrl).devices.find((x) => x.id === record.deviceId));
    } catch (error) {
      if (signal.aborted && closed()) return;
      throw toDeviceSshHttpError(error);
    }
  }, { guard: "manage", enabled: true, json: "obj" }),
  ["GET", "/api/devices/cluster-status", (c): P.ClusterLocalStatusView => {
    const { devices, clusterPaths, getActualPort, isClusterActive } = c.deps;
    const active = isClusterActive();
    return compact({
      enabled: active, hubId: devices.hubId, nodeId: devices.localNodeId,
      role: active ? ("primary" as const) : ("standalone" as const),
      epoch: devices.clusterEpoch, primaryNodeId: devices.primaryNodeId, preferredPrimaryNodeId: devices.preferredPrimaryNodeId,
      primaryOnline: true, primaryName: devices.view(getActualPort(), c.requestOrigin(c.req)).hubName,
      failbackOffer: devices.getFailbackOffer(), conflictBackupNotice: readConflictBackupNotice(clusterPaths) ?? undefined,
    });
  }],
  devRow("DELETE", "/api/devices/cluster-conflict-notice", (c) => {
    clearConflictBackupNotice(c.deps.clusterPaths);
    return { ok: true };
  }, { guard: "owner" }),
  devRow("GET", "/api/devices/peer-bundle", (c) => {
    assertPerm(!c.authority.isMobilePrincipal, "移动端不支持下载节点运行包。", "mobile_update_unsupported");
    const bundle = c.deps.deviceUpdates.readPeerBundle();
    const body = fs.readFileSync(bundle.path);
    writeResponse(c.res, 200, {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-kulo-version": bundle.version,
      "x-kulo-peer-sha256": bundle.sha256,
    }, body);
  }, { enabled: true }),
  devRow("GET", "/api/devices/peer-deps.cjs", (c) => {
    assertPerm(!c.authority.isMobilePrincipal, "移动端不支持下载节点依赖脚本。", "mobile_update_unsupported");
    const deps = c.deps.deviceUpdates.readPeerDepsScript();
    writeResponse(c.res, 200, {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-kulo-deps-sha256": deps.sha256,
    }, deps.script);
  }, { enabled: true }),
  devRow("POST", "/api/devices/check-updates", async (c) => {
    const res = await c.deps.deviceUpdates.checkUpdates({ force: true, signal: c.signal });
    return { ...res, view: sshView(c) };
  }, { guard: "manage", json: "any", maxBytes: 4 * 1024 }),
  devRow("POST", "/api/devices/:targetId/update", async (c) => {
    const targetId = decodeUriParam(c.params.targetId!, () => new KuloHttpError(400, "invalid_device", "设备标识无效。"));
    const res = await c.deps.deviceUpdates.triggerDeviceUpdate(targetId, { force: c.body.force === true, signal: c.signal });
    return { ok: true, ...res, view: sshView(c) };
  }, { guard: "manage", json: "obj", maxBytes: 4 * 1024 }),
  devRow("POST", "/api/devices/:targetId/standby", async (c) => {
    const d = c.deps;
    const { devices } = d;
    if (typeof c.body.enabled !== "boolean") devErr("备用主机开关参数无效。");
    const keys = await d.ensurePrimaryClusterKeys();
    const nodeId = devices.localNodeId !== "local" ? devices.localNodeId : E.readOrCreateNodeIdentity(d.clusterPaths.nodeIdentityPath);
    const result = devices.setDeviceStandby(c.params.targetId!, c.body.enabled, {
      nodeId, standbyPublicKey: keys.x25519PublicKey, identityPublicKey: keys.ed25519PublicKey,
      listenPort: d.getActualPort(), origin: c.requestOrigin(c.req),
    });
    if (result.legacyLocalNodeId) await c.hub.migrateLegacyLocalNode(result.legacyLocalNodeId);
    c.hub.setClusterHostContext({ localNodeId: devices.localNodeId, legacyLocalNodeId: devices.legacyLocalNodeId });
    d.persistPrimaryClusterMembership(c.requestOrigin(c.req));
    if (c.body.enabled) {
      d.clusterSync.start();
      d.fenceMonitor.start();
      void d.clusterSync.triggerBaseline().catch((e) => console.error("[ClusterSync] baseline after setStandby failed:", errMsg(e)));
    }
    return sshView(c);
  }, { guard: "standby", json: "obj", maxBytes: 4 * 1024 }),
  ["POST", "/api/cluster/handover", runClusterHandover, { json: "obj", maxBytes: 8 * 1024 }],
  devRow("PATCH", DEVICE_ID_RE, (c) => {
    const id = decodeUriParam(c.match![1]!, () => new KuloHttpError(400, "invalid_device", "设备标识无效。"));
    c.deps.devices.rename(id, c.body.name as string);
    return sshView(c);
  }, { guard: "manage", json: "obj" }),
  devRow("DELETE", DEVICE_ID_RE, async (c) => {
    const id = decodeUriParam(c.match![1]!, () => new KuloHttpError(400, "invalid_device", "设备标识无效。"));
    await c.deps.performRemoveDevice(id, qStr(c, "force") === "true");
    return { ok: true };
  }, { guard: "manage" }),
]);

export async function handleDevicesAndClusterRoutes(ctx: HubHttpRouteContext, deps: DevicesClusterRoutesDeps): Promise<boolean> {
  const c: DeviceCtx = { ...ctx, deps };
  return (await handleDeviceSshJobRoutes(ctx, {
    sshJobs: deps.sshJobs, localSshHosts: deps.localSshHosts,
    assertDeviceManageControl: (msg, code) => assertPerm(canManage(c), msg, code),
  })) || runHubRouter(deviceRouter, c);
}
