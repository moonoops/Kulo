import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import {
  createClusterAuthHeader,
  probeUrlsHappyEyeballs,
  readOrCreateNodeIdentity,
  saveClusterMembership,
  type ClusterNonceGuard,
  type DeviceRoleTransitions,
  type PreparedDeviceRoleChange,
} from "@kulo/env";
import {
  BUILTIN_MEMORY_SYNC_CAPABILITY,
  MOBILE_HUB_CAPABILITIES,
  formatDeviceChatInvitation,
  formatDeviceInstallerInstructions,
  isValidSpkiSha256,
  parseDeviceJoinInput,
  type ClusterLocalStatusView,
  type DeviceChatInvitation,
  type DeviceInterconnectionView,
} from "@kulo/protocol";
import {
  clearConflictBackupNotice,
  probeRemoteClusterNode,
  readConflictBackupNotice,
  type ClusterFenceMonitor,
  type ClusterPaths,
} from "../cluster-lifecycle.js";
import type { ClusterSyncService } from "../cluster-sync.js";
import { CLUSTER_PUSH_V2_CAPABILITY, CLUSTER_PUSH_V2_FILES, readApnsDevicesVersion } from "../cluster-sync-paths.js";
import { clusterNodeUrls, fetchClusterNode } from "../cluster-sync-transport.js";
import { buildDemotedPeerConfig, syncTlsIdentityToVault } from "../cluster-tls-identity.js";
import type { DeviceSshAddRequest, DeviceSshJobCreateRequest } from "@kulo/protocol";
import type { DeviceSshConnector } from "../device-ssh.js";
import type { DeviceSshJobManager } from "../device-ssh-jobs.js";
import {
  handleDeviceSshJobRoutes,
  isAsyncSshRequest,
  startAsyncSshFromLegacyRoute,
  toDeviceSshHttpError,
} from "./device-ssh-routes.js";
import { DeviceConnectionError, normalizedHubUrl, type DeviceInterconnectionManager } from "../devices.js";
import type { CloudP2pCoordinator } from "../cloud-p2p-coordinator.js";
import type { MobileConnector } from "../mobile-connector.js";
import type { PublicEndpointsService } from "../public-endpoints.js";
import { clusterEndpointCandidates } from "../public-endpoint-candidates.js";
import type { HubHttpRouteContext } from "./context.js";

const CLUSTER_AUTH_HEADER = "x-kulo-cluster-auth";
export const mobileFeatures = { supportsPresence: true, capabilities: [...MOBILE_HUB_CAPABILITIES] };

export function createPeerRouteUpdates() {
  const waiting = new Map<string, () => void>();
  let closed = false;
  const notify = (id?: string) => {
    if (id !== undefined) waiting.get(id)?.();
    else for (const finish of waiting.values()) finish();
  };
  return {
    notify,
    close() { closed = true; notify(); },
    async wait(id: string, res: http.ServerResponse) {
      if (closed || res.destroyed) return;
      waiting.get(id)?.();
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          res.off("close", finish);
          waiting.delete(id);
          resolve();
        };
        const timer = setTimeout(finish, 45_000).unref();
        waiting.set(id, finish);
        res.once("close", finish);
      });
    },
  };
}

export interface DevicesClusterRoutesDeps {
  devices: DeviceInterconnectionManager;
  sshDevices: DeviceSshConnector;
  sshJobs?: DeviceSshJobManager;
  mobileConnector: MobileConnector;
  cloudP2p?: Pick<CloudP2pCoordinator, "enabled" | "getPolicy" | "createPairingSession" | "cancelPairingSession">;
  roleTransitions: DeviceRoleTransitions;
  clusterSync: ClusterSyncService;
  fenceMonitor: ClusterFenceMonitor;
  clusterPaths: ClusterPaths;
  clusterNonceGuard: ClusterNonceGuard;
  peerRouteUpdates: ReturnType<typeof createPeerRouteUpdates>;
  peerRootDir?: string;
  getActualPort: () => number;
  isClusterActive: () => boolean;
  ensurePrimaryClusterKeys: () => Promise<{ x25519PublicKey: string; ed25519PublicKey: string }>;
  persistPrimaryClusterMembership: (origin?: string) => void;
  requireMobileConnector: (req: http.IncomingMessage) => void;
  publicEndpoints: Pick<PublicEndpointsService, "buildMobileMetadata" | "computeProbeProof" | "discoverableRelays" | "getNodeStatus" | "routeForOrigin">;
  deviceView: (req: http.IncomingMessage, url: URL) => DeviceInterconnectionView;
  setInterconnectionFromHttp: (res: http.ServerResponse, enabled: boolean, force?: boolean) => Promise<void>;
  prepareJoinPeer: (input: DeviceChatInvitation, force: boolean, id?: string, rootDir?: string) => Promise<PreparedDeviceRoleChange>;
  performRemoveDevice: (id: string, force: boolean) => Promise<void>;
}

/** Pairing and signed peer discovery authenticate before the general Bearer route gate. */
export async function handleMobileEntryRoutes(
  ctx: Pick<HubHttpRouteContext, "req" | "res" | "pathname" | "readJsonBody" | "sendJson" | "requestOrigin">,
  deps: Pick<DevicesClusterRoutesDeps, "devices" | "mobileConnector" | "cloudP2p" | "requireMobileConnector" | "publicEndpoints" | "clusterNonceGuard" | "peerRouteUpdates">,
): Promise<boolean> {
  const { req, res, pathname, sendJson } = ctx;
  if (pathname === "/api/devices/peer-routes" && req.method === "GET") {
    const pathWithQuery = req.url ?? pathname;
    const { devices } = deps;
    let secret: string | undefined;
    const header = req.headers[CLUSTER_AUTH_HEADER];
    const auth = deps.clusterNonceGuard.verifyAndConsume({ headerValue: typeof header === "string" ? header : undefined,
      method: "GET", pathWithQuery, resolveSecret: id => {
        if (devices.isSshPrincipal(id) || devices.isMobilePrincipal(id)) return;
        secret = devices.resolveClientSecret(id);
        return secret;
      } });
    if (!auth.ok || !secret) throw new DeviceConnectionError("请使用已配对电脑的凭据。", 401, "unauthorized");
    const readSnapshot = () => {
      const transport = deps.mobileConnector.activeStatus;
      if (!transport) throw new DeviceConnectionError("主机安全连接尚未就绪。", 503, "connector_unavailable");
      const { hubId, spkiSHA256, candidates } = deps.publicEndpoints.buildMobileMetadata(transport);
      return { hubId, hubSpkiSHA256: spkiSHA256, hubEndpoints: clusterEndpointCandidates(candidates) };
    };
    let snapshot = readSnapshot();
    const after = new URL(pathWithQuery, "http://localhost").searchParams.get("after");
    if (after && after === createHash("sha256").update(JSON.stringify(snapshot)).digest("hex")) {
      await deps.peerRouteUpdates.wait(auth.nodeId, res);
      if (res.destroyed) return true;
      if (devices.resolveClientSecret(auth.nodeId) !== secret || devices.isMobilePrincipal(auth.nodeId) || devices.isSshPrincipal(auth.nodeId)) {
        throw new DeviceConnectionError("请使用已配对电脑的凭据。", 401, "unauthorized");
      }
      snapshot = readSnapshot();
    }
    res.setHeader(CLUSTER_AUTH_HEADER, createClusterAuthHeader({ secret, nodeId: auth.nodeId, method: "RESPONSE",
      pathWithQuery, nonce: auth.nonce, body: JSON.stringify(snapshot) }).header);
    sendJson(res, 200, snapshot);
    return true;
  }
  const info = pathname === "/api/mobile/info" && req.method === "GET";
  const pair = pathname === "/api/mobile/pair" && req.method === "POST";
  if (!info && !pair) return false;
  deps.requireMobileConnector(req);
  if (info) {
    const nonce = req.headers["x-kulo-probe-nonce"];
    const proof = typeof nonce === "string" && deps.publicEndpoints.computeProbeProof(nonce, ctx.requestOrigin(req));
    if (proof) res.setHeader("X-Kulo-Probe-Proof", proof);
    const status = await deps.mobileConnector.status();
    const { version, hubId, hubName, spkiSHA256 } = deps.publicEndpoints.buildMobileMetadata(status);
    sendJson(res, 200, {
      version, hubId, hubName, spkiSHA256, candidates: status.candidates, ...mobileFeatures,
      ...(deps.cloudP2p ? { cloudP2PPolicy: deps.cloudP2p.getPolicy() } : {}),
    });
  } else {
    let body: unknown;
    try { body = await ctx.readJsonBody(req, 32 * 1024); }
    catch (error) {
      if (error instanceof SyntaxError) throw new DeviceConnectionError("手机配对请求 JSON 无效。", 400, "mobile_invalid_request");
      throw error;
    }
    const base = deps.publicEndpoints.buildMobileMetadata(await deps.mobileConnector.status());
    const metadata = deps.cloudP2p ? { ...base, cloudP2PPolicy: deps.cloudP2p.getPolicy() } : base;
    const profile = deps.devices.pairMobile(body, metadata.spkiSHA256, metadata);
    const invitationId = body && typeof body === "object" && typeof (body as { invitationId?: unknown }).invitationId === "string"
      ? (body as { invitationId: string }).invitationId : undefined;
    if (invitationId) void deps.cloudP2p?.cancelPairingSession(invitationId);
    sendJson(res, 200, profile);
  }
  return true;
}

export async function handleDevicesAndClusterRoutes(
  ctx: HubHttpRouteContext,
  deps: DevicesClusterRoutesDeps,
): Promise<boolean> {
  const { hub, req, res, parsedUrl, pathname, authority, readJsonObject, readJsonBody, sendJson, requestOrigin, currentDevice } = ctx;
  const {
    devices, sshDevices, sshJobs, mobileConnector, roleTransitions, clusterSync, fenceMonitor, clusterPaths,
    getActualPort, isClusterActive, ensurePrimaryClusterKeys, persistPrimaryClusterMembership,
    requireMobileConnector, publicEndpoints, deviceView, setInterconnectionFromHttp, prepareJoinPeer, performRemoveDevice,
  } = deps;
  const actualPort = getActualPort();

  const hasDeviceManageControl = Boolean(
    authority.canManageDevices ?? (authority.hasOwnerHubControl || authority.isTrustedMobilePeer),
  );
  const assertOwnerHubControl = (message: string, code = "device_owner_control_required") => {
    if (!authority.hasOwnerHubControl) throw new DeviceConnectionError(message, 403, code);
  };
  const assertDeviceManageControl = (message: string, code = "device_owner_control_required") => {
    if (!hasDeviceManageControl) throw new DeviceConnectionError(message, 403, code);
  };
  const withSshOnboarding = (view: DeviceInterconnectionView): DeviceInterconnectionView => {
    if (!hasDeviceManageControl) return view;
    const sshOnboarding = sshDevices.listOnboardingProgress();
    return sshOnboarding.length > 0 ? { ...view, sshOnboarding } : view;
  };
  const assertDesktopOrHostOwner = (message: string, code = "device_owner_control_required") => {
    if (!authority.hasOwnerHubControl || authority.isMobilePrincipal || authority.isSshPrincipal) {
      throw new DeviceConnectionError(message, 403, code);
    }
  };
  const configuredInvitationOrigin = (hubUrl: string) => {
    if (!hubUrl.startsWith("https://") || !devices.hasPublicOrRelayAccessConfigured()) return;
    const target = new URL(hubUrl);
    target.hostname = target.hostname.replace(/\.$/u, "");
    // Populate configured origins even when the connector has not yet restored its listeners.
    const view = devices.view(actualPort, `http://127.0.0.1:${actualPort}`);
    for (const device of view.devices) publicEndpoints.getNodeStatus(device.id, view);
    if (publicEndpoints.routeForOrigin(target.origin)) return target.origin;
  };
  const computerInvitationTarget = async (rawUrl: unknown, requirePinned = false) => {
    const hubUrl = normalizedHubUrl(rawUrl);
    const origin = configuredInvitationOrigin(hubUrl);
    if (origin) {
      const status = await mobileConnector.status();
      if (!isValidSpkiSha256(status.spkiSHA256)) {
        throw new DeviceConnectionError("未能获取主脑的 TLS 身份指纹。", 503, "connector_invalid_status");
      }
      const { candidates, hubName } = publicEndpoints.buildMobileMetadata(status);
      if (candidates.some(c => c.origin === origin && (c.route === "public" || c.route === "relay") && c.tlsPinned !== false)) {
        return { hubUrl: origin, spkiSHA256: status.spkiSHA256, hubName: hub.connectionManager.redact(hubName) };
      }
    } else if (!requirePinned) {
      return { hubUrl };
    }
    throw new DeviceConnectionError("所选公网入口已不可用，请刷新地址后重试。", 409, "device_address_unavailable");
  };

  if (pathname === "/api/mobile/connection" && req.method === "GET") {
    if (!devices.enabled) throw new DeviceConnectionError("请先开启设备互联。", 409);
    const deviceId = currentDevice(req, parsedUrl);
    const cloudP2PPolicy = deps.cloudP2p?.getPolicy();
    if (authority.isMobilePrincipal) {
      requireMobileConnector(req);
      const status = await mobileConnector.status();
      const base = publicEndpoints.buildMobileMetadata(status);
      const metadata = cloudP2PPolicy ? { ...base, cloudP2PPolicy } : base;
      sendJson(res, 200, { ...devices.mobileProfile(deviceId, metadata, "hub-snapshot"), tailscale: status.tailscale });
      return true;
    }
    assertOwnerHubControl("请通过受信任的 Kulo 客户端查看手机连接配置。");
    const status = await mobileConnector.status();
    sendJson(res, 200, { ...publicEndpoints.buildMobileMetadata(status), tailscale: status.tailscale,
      ...(cloudP2PPolicy ? { cloudP2PPolicy } : {}),
      ...(authority.canManagePublicAccess && { discoverableRelays: publicEndpoints.discoverableRelays() }) });
    return true;
  }
  if (pathname === "/api/mobile/connection/login" && req.method === "POST") {
    assertDesktopOrHostOwner("请通过受信任的桌面端或主机配置远程连接。");
    if (!devices.enabled) throw new DeviceConnectionError("请先开启设备互联。", 409);
    sendJson(res, 200, { authURL: await mobileConnector.login() });
    return true;
  }
  if (pathname === "/api/mobile/invitations" && req.method === "POST") {
    assertDeviceManageControl("请通过受信任的 Kulo 客户端添加移动设备。");
    const body = await readJsonObject(req, 4 * 1024);
    const { name, targetPlatform, deviceNameHint } = body;
    let companionDeviceId = body.companionDeviceId;
    if (targetPlatform === "watchos" && authority.isMobilePrincipal) {
      if (!authority.isTrustedMobilePeer || !authority.principalId || devices.mobileIdentity(authority.principalId)?.platform !== "ios") {
        throw new DeviceConnectionError("请通过已配对的 iPhone 添加 Apple Watch。", 403, "mobile_companion_required");
      }
      companionDeviceId = authority.principalId;
    } else {
      assertDesktopOrHostOwner("请通过受信任的桌面端或主机添加手机。");
    }
    if (!devices.enabled) throw new DeviceConnectionError("请先开启设备互联。", 409);
    const metadata = publicEndpoints.buildMobileMetadata(await mobileConnector.status());
    let pairingSession: Awaited<ReturnType<NonNullable<typeof deps.cloudP2p>["createPairingSession"]>> | undefined;
    if (deps.cloudP2p?.enabled && targetPlatform !== "watchos") {
      try {
        pairingSession = await deps.cloudP2p.createPairingSession({ hubId: devices.hubId, spkiSHA256: metadata.spkiSHA256 });
      } catch (error) {
        if (!metadata.candidates.length) throw error;
      }
    }
    try {
      const created = devices.createMobileInvitation({
        name, targetPlatform, deviceNameHint, companionDeviceId, ...metadata,
        ...(pairingSession ? { p2pPairing: pairingSession.pairing } : {}),
      }, "hub-snapshot");
      pairingSession?.bindInvitation(created.id);
      sendJson(res, 201, created);
    } catch (error) {
      await pairingSession?.cancel();
      throw error;
    }
    return true;
  }
  if (pathname.startsWith("/api/mobile/invitations/") && req.method === "DELETE") {
    assertDesktopOrHostOwner("请通过受信任的桌面端或主机管理手机邀请。");
    const invitationId = decodeURIComponent(pathname.slice("/api/mobile/invitations/".length));
    devices.cancelMobileInvitation(invitationId);
    void deps.cloudP2p?.cancelPairingSession(invitationId);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (pathname === "/api/mobile/connection/lease" && req.method === "POST") {
    requireMobileConnector(req);
    const id = currentDevice(req, parsedUrl);
    if (devices.mobileIdentity(id)?.platform === "watchos") throw new DeviceConnectionError("Apple Watch 不支持执行设备连接。", 403, "mobile_env_unsupported");
    const { mode = "replace" } = await readJsonObject(req, 4 * 1024);
    if (mode !== "staged" && mode !== "replace") throw new DeviceConnectionError("手机连接租约模式无效。", 400, "invalid_request");
    devices.mobileProfile(id, publicEndpoints.buildMobileMetadata(await mobileConnector.status()), "hub-snapshot");
    if (res.destroyed || req.aborted) return true;
    const lease = randomBytes(32).toString("base64url");
    hub.envManager.setDeviceConnectionLease(id, lease, { mode });
    sendJson(res, 200, { lease });
    return true;
  }
  if (pathname === "/api/mobile/probe/media" && req.method === "GET") {
    requireMobileConnector(req);
    res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
    res.end("Kulo mobile transport media probe.\n".repeat(2048));
    return true;
  }

  if (pathname === "/api/devices" && req.method === "GET") {
    sendJson(res, 200, withSshOnboarding(deviceView(req, parsedUrl)));
    return true;
  }
  if (pathname === "/api/devices" && req.method === "PATCH") {
    if (!authority.isHubLocalDisplay) throw new DeviceConnectionError("请在主脑设备上管理互联开关。", 403);
    const body = await readJsonBody(req) as { enabled?: unknown; force?: unknown };
    if (typeof body?.enabled !== "boolean") throw new DeviceConnectionError("互联开关状态无效。");
    await setInterconnectionFromHttp(res, body.enabled, body.force === true);
    sendJson(res, 200, withSshOnboarding(deviceView(req, parsedUrl)));
    return true;
  }
  if (pathname === "/api/devices/chat-invitations" && req.method === "POST") {
    assertDeviceManageControl("请通过受信任的 Kulo 客户端复制接入指令。");
    const body = await readJsonObject(req, 4 * 1024);
    if (typeof body.enable !== "boolean" || typeof body.hubId !== "string") throw new DeviceConnectionError("接入邀请请求无效。");
    if (body.hubId !== devices.hubId) throw new DeviceConnectionError("这条邀请卡属于其他主机。", 409, "device_host_changed");
    if (!devices.enabled && !body.enable) throw new DeviceConnectionError("请开启设备互联后复制。", 409, "device_interconnection_disabled");
    const localView = devices.view(actualPort, `http://127.0.0.1:${actualPort}`);
    const hubUrl = localView.hubUrls[0];
    if (!hubUrl) throw new DeviceConnectionError("未找到其他设备可访问的本机网络地址。", 409, "device_address_unavailable");
    if (!devices.enabled) await setInterconnectionFromHttp(res, true);
    const target = await computerInvitationTarget(hubUrl);
    const { invitation, inviteToken } = devices.createInvitation({ hubUrl: target.hubUrl });
    const instruction = formatDeviceChatInvitation({ ...target, inviteToken, hubId: devices.hubId, hubName: hub.connectionManager.redact(localView.hubName) });
    sendJson(res, 201, { instruction, expiresAt: invitation.expiresAt });
    return true;
  }
  if (pathname === "/api/devices/role-transition" && req.method === "GET") {
    if (!authority.isHubLocalDisplay) throw new DeviceConnectionError("请在本机查看角色切换。", 403);
    const transition = roleTransitions.lookup(parsedUrl.searchParams.get("id") ?? "");
    if (!transition) throw new DeviceConnectionError("未找到这次运行模式切换。", 404);
    sendJson(res, 200, transition);
    return true;
  }
  if (pathname === "/api/devices/join" && req.method === "POST") {
    if (!authority.isHubLocalDisplay) throw new DeviceConnectionError("请在本地客户端执行主机接入操作。", 403);
    const body = await readJsonBody(req) as { input?: unknown; token?: unknown; force?: unknown; rootDir?: unknown };
    if (typeof body?.input !== "string" || !body.input.trim()) throw new DeviceConnectionError("请粘贴设备接入命令或输入主机地址。");
    let parsed: DeviceChatInvitation;
    try { parsed = parseDeviceJoinInput(body.input, typeof body.token === "string" ? body.token : undefined); }
    catch (error) { throw new DeviceConnectionError(error instanceof Error ? error.message : "无效的设备接入命令。", 400); }
    const id = req.headers["x-kulo-transition-id"];
    if (body.rootDir !== undefined && (typeof body.rootDir !== "string" || !body.rootDir.trim() || body.rootDir.length > 4096 || body.rootDir.includes("\0"))) {
      throw new DeviceConnectionError("设备工作目录无效。", 400);
    }
    const change = await prepareJoinPeer(parsed, body.force === true, typeof id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id) ? id : undefined, body.rootDir as string | undefined);
    res.shouldKeepAlive = false;
    res.setHeader("Connection", "close");
    res.once("finish", change.start);
    res.once("close", change.start);
    if (res.destroyed) change.start();
    else sendJson(res, 202, change.receipt);
    return true;
  }
  if (pathname === "/api/devices/invitations" && req.method === "POST") {
    assertDeviceManageControl("请通过受信任的 Kulo 客户端添加设备。");
    const body = await readJsonBody(req) as { name?: unknown; hubUrl?: unknown; requirePinned?: unknown };
    if (!body || typeof body !== "object" || (body.requirePinned !== undefined && typeof body.requirePinned !== "boolean")) {
      throw new DeviceConnectionError("添加设备请求无效。");
    }
    if (!devices.enabled) throw new DeviceConnectionError("请先开启设备互联。", 409);
    const target = await computerInvitationTarget(body.hubUrl, body.requirePinned === true);
    const { invitation, inviteToken } = devices.createInvitation({ name: body.name, hubUrl: target.hubUrl });
    if (target.spkiSHA256) {
      const input = { ...target, inviteToken, hubId: devices.hubId };
      Object.assign(invitation, formatDeviceInstallerInstructions(input), { joinInstruction: formatDeviceChatInvitation(input) });
    }
    sendJson(res, 201, invitation);
    return true;
  }
  if (pathname.startsWith("/api/devices/invitations/") && req.method === "DELETE") {
    assertDeviceManageControl("请通过受信任的 Kulo 客户端取消设备邀请。");
    devices.cancelInvitation(decodeURIComponent(pathname.slice("/api/devices/invitations/".length)));
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (await handleDeviceSshJobRoutes(ctx, { sshJobs, assertDeviceManageControl })) {
    return true;
  }
  if (pathname === "/api/devices/ssh" && req.method === "POST") {
    assertDeviceManageControl("请通过受信任的 Kulo 客户端添加 SSH 设备。");
    if (!devices.enabled) throw new DeviceConnectionError("请先开启设备互联。", 409);
    const body = await readJsonBody(req) as DeviceSshJobCreateRequest;
    if (sshJobs && isAsyncSshRequest(ctx, body)) {
      startAsyncSshFromLegacyRoute(ctx, sshJobs, body);
      return true;
    }
    // First-time onboarding may auto-install standalone Node.js + peer runtime over SSH.
    res.setTimeout?.(600_000);
    const controller = new AbortController();
    const onAborted = () => controller.abort();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    req.once("aborted", onAborted);
    res.once("close", onClose);
    if (req.aborted || res.destroyed || res.writableEnded) controller.abort();
    try {
      const record = await sshDevices.add(body as DeviceSshAddRequest, { signal: controller.signal });
      if (controller.signal.aborted || res.destroyed || res.writableEnded) {
        sshDevices.remove(record.deviceId);
        devices.remove(record.deviceId);
        return true;
      }
      devices.recordSsh(record);
      sendJson(res, 201, deviceView(req, parsedUrl).devices.find((d) => d.id === record.deviceId));
    } catch (error) {
      if (controller.signal.aborted && (res.destroyed || res.writableEnded)) return true;
      throw toDeviceSshHttpError(error);
    } finally {
      req.removeListener("aborted", onAborted);
      res.removeListener("close", onClose);
    }
    return true;
  }
  if (pathname === "/api/devices/cluster-status" && req.method === "GET") {
    const localView = devices.view(actualPort, requestOrigin(req));
    const failbackOffer = devices.getFailbackOffer();
    const conflictNotice = readConflictBackupNotice(clusterPaths);
    const statusView: ClusterLocalStatusView = {
      enabled: isClusterActive(),
      hubId: devices.hubId,
      nodeId: devices.localNodeId,
      role: isClusterActive() ? "primary" : "standalone",
      epoch: devices.clusterEpoch,
      primaryNodeId: devices.primaryNodeId,
      preferredPrimaryNodeId: devices.preferredPrimaryNodeId,
      primaryOnline: true,
      primaryName: localView.hubName,
      ...(failbackOffer ? { failbackOffer } : {}),
      ...(conflictNotice ? { conflictBackupNotice: conflictNotice } : {}),
    };
    sendJson(res, 200, statusView);
    return true;
  }
  if (pathname === "/api/devices/cluster-conflict-notice" && req.method === "DELETE") {
    assertOwnerHubControl("请通过受信任的 Kulo 客户端清除该提示。");
    clearConflictBackupNotice(clusterPaths);
    sendJson(res, 200, { ok: true });
    return true;
  }
  const standbyRoute = /^\/api\/devices\/([^/]+)\/standby$/.exec(pathname);
  if (standbyRoute && req.method === "POST") {
    if (!authority.canManageStandby) {
      throw new DeviceConnectionError("请通过受信任的 Kulo 交互客户端管理备用主机。", 403, "standby_local_control_required");
    }
    const targetId = decodeURIComponent(standbyRoute[1]!);
    const body = await readJsonObject(req, 4 * 1024);
    if (typeof body.enabled !== "boolean") throw new DeviceConnectionError("备用主机开关参数无效。");
    const keys = await ensurePrimaryClusterKeys();
    const myNodeId = devices.localNodeId !== "local"
      ? devices.localNodeId
      : readOrCreateNodeIdentity(clusterPaths.nodeIdentityPath);
    const result = devices.setDeviceStandby(targetId, body.enabled, {
      nodeId: myNodeId,
      standbyPublicKey: keys.x25519PublicKey,
      identityPublicKey: keys.ed25519PublicKey,
      listenPort: actualPort,
      origin: requestOrigin(req),
    });
    if (result.legacyLocalNodeId) await hub.migrateLegacyLocalNode(result.legacyLocalNodeId);
    hub.setClusterHostContext({ localNodeId: devices.localNodeId, legacyLocalNodeId: devices.legacyLocalNodeId });
    persistPrimaryClusterMembership(requestOrigin(req));
    if (body.enabled) {
      clusterSync.start();
      fenceMonitor.start();
      void clusterSync.triggerBaseline().catch((error) => {
        console.error("[ClusterSync] baseline after setStandby failed:", error instanceof Error ? error.message : String(error));
      });
    }
    sendJson(res, 200, withSshOnboarding(deviceView(req, parsedUrl)));
    return true;
  }
  if (pathname === "/api/cluster/handover" && req.method === "POST") {
    if (!authority.canManageStandby) {
      throw new DeviceConnectionError("请通过受信任的 Kulo 交互客户端执行主机切换。", 403, "handover_control_required");
    }
    if (!roleTransitions.canJoin) throw new DeviceConnectionError("当前运行模式不支持切换主机。", 409, "handover_unsupported");
    const body = await readJsonObject(req, 8 * 1024);
    const force = body.force === true;
    const targetNodeId = typeof body.targetNodeId === "string" && body.targetNodeId.trim()
      ? body.targetNodeId.trim()
      : (devices.preferredPrimaryNodeId !== devices.primaryNodeId ? devices.preferredPrimaryNodeId : "");
    if (!targetNodeId || devices.isLocalPrincipal(targetNodeId)) {
      throw new DeviceConnectionError("请选择要切换的目标备用主机。", 400, "invalid_handover_target");
    }
    const targetRecord = devices.getStandbyRecord(targetNodeId);
    if (!targetRecord || !targetRecord.syncToken) throw new DeviceConnectionError("目标设备不是已启用的备用主机。", 404, "standby_not_found");
    const targetEnv = hub.envManager.getEnvDescriptor(targetNodeId);
    if (!targetEnv?.online) throw new DeviceConnectionError("目标备用主机当前离线，无法无损切换。", 409, "standby_offline");
    const supportsPushV2 = targetEnv.capabilities?.includes(CLUSTER_PUSH_V2_CAPABILITY);
    const pushUpgradeRequired = () => new DeviceConnectionError(
      "目标备用主机版本过旧，不支持新版推送与外部通知同步，请升级后重试。", 409, "standby_capability_required");
    if (!supportsPushV2 && [...new Set([clusterPaths.hubStateDir, hub.config.stateDir])].some(dir =>
      CLUSTER_PUSH_V2_FILES.some(name => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })) ||
      readApnsDevicesVersion(path.join(dir, "apns-devices.json")) === 2)) throw pushUpgradeRequired();
    if (!targetEnv.capabilities?.includes(BUILTIN_MEMORY_SYNC_CAPABILITY)) {
      throw new DeviceConnectionError("目标备用主机版本过旧，不支持内置记忆同步，请升级后重试。", 409, "standby_capability_required");
    }
    const topology = devices.buildClusterTopology(actualPort, requestOrigin(req));
    const targetHub = topology.hubs.find((h) => h.nodeId === targetNodeId);
    const targetUrls = targetHub ? clusterNodeUrls(targetHub) : [];
    if (!targetHub || targetUrls.length === 0) throw new DeviceConnectionError("未找到目标备用主机的可访问地址。", 409, "standby_address_unavailable");
    const activeWork = await hub.inspectActiveWorkForHandover();
    if (activeWork.busy && !force) {
      sendJson(res, 409, { error: "当前有正在进行的对话或任务，是否停止并切换主机？", code: "handover_busy", ...activeWork });
      return true;
    }
    if (activeWork.busy && force) await hub.abortActiveWorkForHandover(10_000);
    await ensurePrimaryClusterKeys();
    if (hub.isHandoverBarrierActive) throw new DeviceConnectionError("主机正在切换，请稍候。", 409, "cluster_handover_in_progress");
    const selfRec = devices.getSelfDeviceRecord();
    if (!selfRec?.syncToken) throw new DeviceConnectionError("本机缺少集群同步凭证，无法切回。", 500, "handover_self_credentials_missing");
    syncTlsIdentityToVault(clusterPaths.hubStateDir, clusterPaths.dataDir, devices.hubId);
    const targetEpoch = devices.clusterEpoch + 1;
    const primaryUrl = devices.localHubUrls(actualPort, requestOrigin(req))[0] ?? `http://127.0.0.1:${actualPort}`;
    fenceMonitor.pause();
    hub.beginHandoverBarrier(null);
    let confirmed = false;
    try {
      const finalManifest = await clusterSync.flushNow();
      if (!supportsPushV2 && finalManifest.requiredCapabilities?.includes(CLUSTER_PUSH_V2_CAPABILITY)) throw pushUpgradeRequired();
      const acceptBody = JSON.stringify({ hubId: devices.hubId, targetEpoch, finalGeneration: finalManifest.generation, primaryUrl });
      const acceptPath = "/_kulo/cluster/handover-accept";
      const accepted = await probeUrlsHappyEyeballs(
        targetUrls,
        async (origin, signal) => {
          const { header } = createClusterAuthHeader({ secret: targetRecord.syncToken!, nodeId: devices.localNodeId, method: "POST", pathWithQuery: acceptPath, body: acceptBody });
          const r = await fetchClusterNode(`${origin}${acceptPath}`, {
            method: "POST", headers: { "content-type": "application/json", [CLUSTER_AUTH_HEADER]: header }, body: acceptBody, signal,
          }, targetHub.spkiSHA256, targetHub.nodeId);
          if (!r.ok) throw new Error((await r.text().catch(() => "")) || `HTTP ${r.status}`);
          return origin;
        },
        { timeoutMs: 25_000, staggerMs: 150 },
      ).catch(() => { throw new DeviceConnectionError("目标备用主机未能完成切回前同步，原主机已恢复服务。", 502, "handover_accept_failed"); });
      let newPrimaryUrl = accepted.url;
      let activeEpoch = targetEpoch;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        try {
          const active = await probeUrlsHappyEyeballs([accepted.url, ...targetUrls], async (origin, signal) => {
            const status = await probeRemoteClusterNode(origin, devices.localNodeId, selfRec.clientToken, signal, targetHub);
            if (status?.hubId !== devices.hubId || status.role !== "primary" || !status.active || status.epoch < targetEpoch) {
              throw new Error("目标主机尚未激活。");
            }
            return status.epoch;
          }, { timeoutMs: 2_500 });
          newPrimaryUrl = active.url;
          activeEpoch = active.value;
          confirmed = true;
          break;
        } catch { await new Promise((resolve) => setTimeout(resolve, 250)); }
      }
      if (!confirmed) throw new DeviceConnectionError("目标主机启动确认超时，原主机已恢复服务。", 504, "handover_activation_timeout");
      const nextHubs = topology.hubs.map((h) => ({
        ...h, role: (h.nodeId === targetNodeId ? "primary" : "standby") as "primary" | "standby",
        priority: h.nodeId === targetNodeId ? 0 : Math.max(1, h.priority),
      }));
      const nextTopology = { ...topology, epoch: activeEpoch, primaryNodeId: targetNodeId, updatedAt: Date.now(), hubs: nextHubs };
      const selfTokens = { envToken: selfRec.envToken, clientToken: selfRec.clientToken, syncToken: selfRec.syncToken };
      const peerConfig = buildDemotedPeerConfig({
        deviceId: devices.localNodeId, name: selfRec.name, hubUrl: newPrimaryUrl, selfTokens,
        rootDir: selfRec.rootDir || deps.peerRootDir || hub.config.localEnvRoot || hub.config.stateDir,
        cluster: nextTopology, publicAccess: devices.getNodePublicAccess(devices.localNodeId),
        standbyPublicKey: selfRec.standbyPublicKey, identityPublicKey: selfRec.identityPublicKey,
      });
      const change = roleTransitions.demoteToPeer(peerConfig);
      fenceMonitor.stop();
      let demoteScheduled = false;
      const startDemote = () => {
        if (demoteScheduled) return;
        demoteScheduled = true;
        res.off("finish", startDemote);
        res.off("close", startDemote);
        setTimeout(() => { void change.start(); }, 25);
      };
      res.shouldKeepAlive = false;
      res.setHeader("Connection", "close");
      res.once("finish", startDemote);
      res.once("close", startDemote);
      try {
        saveClusterMembership(clusterPaths.clusterMembershipPath, {
          version: 1, hubId: devices.hubId, nodeId: devices.localNodeId, myRole: "standby", epoch: activeEpoch,
          primaryNodeId: targetNodeId, preferredPrimaryNodeId: devices.preferredPrimaryNodeId,
          selfTokens, hubs: nextHubs, updatedAt: Date.now(),
        });
        hub.envManager.broadcastClusterHandover({
          hubId: devices.hubId, epoch: activeEpoch, newPrimaryNodeId: targetNodeId,
          newPrimaryUrls: [newPrimaryUrl, ...targetUrls.filter((u) => u !== newPrimaryUrl)],
        });
        await clusterSync.close();
        sendJson(res, 202, { ok: true, targetNodeId, newPrimaryUrl, epoch: activeEpoch, receipt: change.receipt });
      } finally {
        if (res.destroyed) startDemote();
      }
      return true;
    } catch (error) {
      if (!confirmed) hub.releaseHandoverBarrier();
      if (isClusterActive()) fenceMonitor.start();
      throw error;
    }
  }
  if (/^\/api\/devices\/[^/]+$/.test(pathname)) {
    const id = decodeURIComponent(pathname.slice("/api/devices/".length));
    if (req.method === "PATCH") {
      assertDeviceManageControl("请通过受信任的 Kulo 客户端重命名设备。");
      const body = await readJsonBody(req) as { name?: unknown };
      devices.rename(id, body?.name);
      sendJson(res, 200, withSshOnboarding(deviceView(req, parsedUrl)));
      return true;
    }
    if (req.method === "DELETE") {
      assertDeviceManageControl("请通过受信任的 Kulo 客户端移除设备。");
      await performRemoveDevice(id, parsedUrl.searchParams.get("force") === "true");
      sendJson(res, 200, { ok: true });
      return true;
    }
  }
  return false;
}
