import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import { probeRemoteClusterNode, type ClusterPaths } from "../cluster-lifecycle.js";
import {
  CLUSTER_PUSH_V2_CAPABILITY, CLUSTER_PUSH_V2_FILES, clusterNodeUrls, fetchClusterNode, readApnsDevicesVersion,
} from "../cluster-sync-extras.js";
import { buildDemotedPeerConfig, syncTlsIdentityToVault } from "../cluster-tls-identity.js";
import { devErr, DeviceConnectionError } from "../device-helpers.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import type { KuloHub } from "../hub.js";
import type { DevicesClusterRoutesDeps } from "./devices-cluster-routes.js";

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

type HandoverDeps = Pick<DevicesClusterRoutesDeps,
  "devices" | "roleTransitions" | "clusterSync" | "fenceMonitor" | "clusterPaths" | "standbyUpgrades" |
  "peerRootDir" | "getActualPort" | "ensurePrimaryClusterKeys"
> & { hub: KuloHub; isClosing: () => boolean };
type Demotion = NonNullable<ReturnType<typeof preparePrimaryDemotion>>;

export class ClusterHandover {
  #readySince?: number;
  #pending?: { nodeId: string; claim: string; commit: () => void };

  constructor(private readonly deps: HandoverDeps) {}

  // A new session must report its own usable baseline. Incremental transfers
  // keep the stability window open if the previous copy remains promotable.
  observe(nodeId: string, status?: P.ClusterSyncStatus) {
    if (nodeId !== this.deps.devices.failoverFromNodeId) return;
    if (!status?.canPromote || !status.syncedGeneration || status.vaultPending || status.pendingUploadFiles ||
        status.state === "error" || status.state === "pending") this.#readySince = undefined;
    else if (status.state === "synced") this.#readySince ??= Date.now();
  }

  #eligible(nodeId: string) {
    const { devices, hub, isClosing, roleTransitions, standbyUpgrades } = this.deps;
    return !isClosing() && devices.enabled && devices.primaryNodeId === devices.localNodeId &&
      devices.failoverFromNodeId === nodeId && !!devices.getStandbyRecord(nodeId)?.syncToken &&
      !!hub.envManager.getEnvDescriptor(nodeId)?.online && roleTransitions.canJoin && !standbyUpgrades.isBusy();
  }

  // Called by the live primary's fence monitor, even with no UI connected.
  async checkFailback(stableMs: number) {
    const { devices, hub, getActualPort } = this.deps;
    const target = devices.failoverFromNodeId;
    if (!target || hub.isHandoverBarrierActive || this.#readySince === undefined) return;
    if (!this.#eligible(target)) {
      if (!hub.envManager.getEnvDescriptor(target)?.online) this.#readySince = undefined;
      return;
    }
    if (Date.now() - this.#readySince < stableMs) return;
    try {
      const result = await this.#switchTo(target, `http://127.0.0.1:${getActualPort()}`, false, true);
      if (!result.busy) void result.change.start();
    } catch (e) {
      if (this.#readySince !== undefined) this.#readySince = Date.now();
      console.error("[Cluster] automatic failback:", hub.connectionManager.redact(String(e)));
    }
  }

  // This is reachable only through a signed standby sync request. No request
  // can initiate a return or choose a target, and a late claim is rejected.
  commitFailback(nodeId: string, claim: string) {
    const p = this.#pending;
    if (!p || p.nodeId !== nodeId || p.claim !== claim || !this.deps.hub.isHandoverBarrierActive || !this.#eligible(nodeId)) return false;
    p.commit();
    return true;
  }

  manual(id: string, origin: string, force: boolean) {
    return this.#switchTo(id, origin, force, false);
  }

  async #switchTo(raw: string, origin: string, force: boolean, automatic: boolean) {
    const d = this.deps;
    const { devices, roleTransitions, clusterSync, fenceMonitor, clusterPaths, hub } = d;
    d.standbyUpgrades.guard();
    if (!roleTransitions.canJoin) devErr("当前运行模式不支持切换主机。", 409, "handover_unsupported");
    const targetNodeId = raw || (devices.preferredPrimaryNodeId !== devices.primaryNodeId ? devices.preferredPrimaryNodeId : "");
    if (!targetNodeId || devices.isLocalPrincipal(targetNodeId)) devErr("请选择要切换的目标备用主机。", 400, "invalid_handover_target");
    const targetRec = devices.getStandbyRecord(targetNodeId);
    if (!targetRec?.syncToken) devErr("目标设备不是已启用的备用主机。", 404, "standby_not_found");
    const targetEnv = hub.envManager.getEnvDescriptor(targetNodeId);
    if (!targetEnv?.online) devErr("目标备用主机当前离线，无法无损切换。", 409, "standby_offline");
    const supportsPushV2 = targetEnv.capabilities?.includes(CLUSTER_PUSH_V2_CAPABILITY);
    const pushUpgrade = () => new DeviceConnectionError("目标备用主机版本过旧，不支持新版推送与外部通知同步，请升级后重试。", 409, "standby_capability_required");
    if (!supportsPushV2 && [...new Set([clusterPaths.hubStateDir, hub.config.stateDir])].some(
      (dir) => CLUSTER_PUSH_V2_FILES.some((n) => fs.lstatSync(path.join(dir, n), { throwIfNoEntry: false })) || readApnsDevicesVersion(path.join(dir, "apns-devices.json")) === 2,
    )) throw pushUpgrade();
    if (!targetEnv.capabilities?.includes(P.BUILTIN_MEMORY_SYNC_CAPABILITY)) devErr("目标备用主机版本过旧，不支持内置记忆同步，请升级后重试。", 409, "standby_capability_required");
    const port = d.getActualPort();
    const topology = devices.buildClusterTopology(port, origin);
    const targetHub = topology.hubs.find((h) => h.nodeId === targetNodeId);
    const targetUrls = targetHub ? clusterNodeUrls(targetHub) : [];
    if (!targetHub || !targetUrls.length) devErr("未找到目标备用主机的可访问地址。", 409, "standby_address_unavailable");
    const activeWork = await hub.inspectActiveWorkForHandover();
    if (activeWork.busy && !force) return { ...activeWork, busy: true as const };
    if (activeWork.busy) await hub.abortActiveWorkForHandover(10_000);
    await d.ensurePrimaryClusterKeys();
    const selfRec = devices.getSelfDeviceRecord();
    if (!selfRec?.syncToken) devErr("本机缺少集群同步凭证，无法切回。", 500, "handover_self_credentials_missing");

    // Race read-only probes, never multiple promotion requests to different
    // addresses of the same machine. A failed probe cannot interrupt writes.
    const { url } = await E.probeUrlsHappyEyeballs(targetUrls, async (candidate, signal) => {
      const status = await probeRemoteClusterNode(candidate, devices.localNodeId, selfRec.clientToken, signal, targetHub);
      if (status?.hubId !== devices.hubId || status.epoch !== topology.epoch || status.primaryNodeId !== devices.localNodeId ||
          status.role !== "standby" || status.handoverInProgress || (automatic && !status.canPromote)) throw new Error("standby_not_ready");
      return candidate;
    }, { timeoutMs: 3_000, staggerMs: 150 }).catch(() => devErr("目标备用主机尚未就绪。", 409, "standby_not_ready"));
    if (d.isClosing() || hub.isHandoverBarrierActive) devErr("主机正在切换，请稍候。", 409, "cluster_handover_in_progress");
    d.standbyUpgrades.guard();
    const checkTarget = () => {
      if (d.isClosing() || !devices.enabled || devices.clusterEpoch !== topology.epoch ||
          devices.resolveSyncSecret(targetNodeId) !== targetRec.syncToken ||
          (automatic && (!this.#eligible(targetNodeId) || this.#readySince === undefined))) {
        devErr("目标备用主机状态已变更。", 409, "standby_not_ready");
      }
    };
    checkTarget();
    syncTlsIdentityToVault(clusterPaths.hubStateDir, clusterPaths.dataDir, devices.hubId);
    const targetEpoch = devices.clusterEpoch + 1;
    const primaryUrl = devices.localHubUrls(port, origin)[0] ?? `http://127.0.0.1:${port}`;
    fenceMonitor.pause();
    hub.beginHandoverBarrier(null);
    let demotion: Demotion | undefined;
    let newPrimaryUrl = url;
    let activeEpoch = targetEpoch;
    const commit = () => {
      // demoteToPeer writes peer.json synchronously before the new primary
      // may start. A restart or a lost reply must not reopen the old writer.
      demotion ??= preparePrimaryDemotion({
        devices, hub, roleTransitions, clusterPaths, topology, epoch: activeEpoch,
        primaryNodeId: targetNodeId, preferredPrimaryNodeId: devices.preferredPrimaryNodeId, primaryUrl: newPrimaryUrl, peerRootDir: d.peerRootDir,
      });
      if (!demotion) devErr("无法保存备用主机身份。", 500, "handover_self_credentials_missing");
      return demotion;
    };
    try {
      // Work may have started during the preflight. Never abort it for an
      // automatic return. Hold the write barrier only for the final snapshot.
      if (!force) {
        const work = await hub.inspectActiveWorkForHandover();
        if (work.busy) return { ...work, busy: true as const };
      }
      const finalManifest = await clusterSync.flushNow();
      if (!supportsPushV2 && finalManifest.requiredCapabilities?.includes(CLUSTER_PUSH_V2_CAPABILITY)) throw pushUpgrade();
      checkTarget();
      const acceptPath = automatic ? "/_kulo/cluster/failback-accept" : "/_kulo/cluster/handover-accept";
      const decisionId = automatic ? randomUUID() : undefined;
      const body = JSON.stringify({ hubId: devices.hubId, targetEpoch, finalGeneration: finalManifest.generation, primaryUrl, decisionId });
      const { header } = E.createClusterAuthHeader({ secret: targetRec.syncToken, nodeId: devices.localNodeId, method: "POST", pathWithQuery: acceptPath, body });
      if (decisionId) this.#pending = {
        nodeId: targetNodeId, claim: P.failbackClaim(devices.hubId, targetNodeId, targetEpoch, finalManifest.generation, decisionId), commit,
      };
      try {
        const r = await fetchClusterNode(`${url}${acceptPath}`, {
          method: "POST", headers: { "content-type": "application/json", [E.CLUSTER_AUTH_HEADER]: header },
          body, signal: AbortSignal.timeout(25_000),
        }, targetHub.spkiSHA256, targetHub.nodeId);
        await r.body?.cancel();
        if (!r.ok || (automatic && !demotion)) throw new Error("handover_not_accepted");
      } catch {
        if (!demotion) devErr("目标备用主机未能完成切回前同步，原主机已恢复服务。", 502, "handover_accept_failed");
      }

      let confirmed = false;
      for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
        try {
          const active = await E.probeUrlsHappyEyeballs([url, ...targetUrls.filter(u => u !== url)], async (candidate, signal) => {
            const st = await probeRemoteClusterNode(candidate, devices.localNodeId, selfRec.clientToken, signal, targetHub);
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
      if (!confirmed && !demotion) devErr("目标主机启动确认超时，原主机已恢复服务。", 504, "handover_activation_timeout");
      const next = commit();
      fenceMonitor.stop();
      try {
        next.saveMembership();
        if (confirmed) hub.envManager.broadcastClusterHandover({
          hubId: devices.hubId, epoch: activeEpoch, newPrimaryNodeId: targetNodeId,
          newPrimaryUrls: [newPrimaryUrl, ...targetUrls.filter((u) => u !== newPrimaryUrl)],
        });
        else console.error("[Cluster] failback committed, waiting for the new primary to come online");
        await clusterSync.close();
      } catch (error) {
        void next.change.start();
        throw error;
      }
      return { busy: false as const, ok: true, targetNodeId, newPrimaryUrl, epoch: activeEpoch, change: next.change };
    } finally {
      this.#pending = undefined;
      if (!demotion) {
        hub.releaseHandoverBarrier();
        fenceMonitor.start();
      }
    }
  }
}
