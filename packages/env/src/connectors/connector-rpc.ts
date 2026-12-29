import { randomBytes } from "node:crypto";
import * as P from "@kulo/protocol";
import type { LocalEnvServices } from "../agent-stream-spawn.js";
import type { BridgeState } from "../bridge-ws.js";
import { codedErr, errMsg, isOpenWs, sendWsJson, tryCall } from "../rpc-channel.js";
import { failed } from "./cli-runner.js";
import { invokeDeviceConnector } from "./device-connectors.js";

export function normalizedConnectorConfig(cfg: P.ConnectorSourceConfig): P.ConnectorSourceConfig {
  return {
    driverId: cfg.driverId, enabled: Boolean(cfg.enabled),
    deviceIds: cfg.deviceIds?.slice(), deviceEpochs: cfg.deviceEpochs && { ...cfg.deviceEpochs },
    mutedApps: [...new Set(cfg.mutedApps.map((i) => i.trim()).filter(Boolean))].slice(0, 256),
  };
}

export async function callDeviceConnector(
  s: BridgeState, local: LocalEnvServices | null, id: string, request: P.ConnectorCallRequest, timeoutMs: number, signal?: AbortSignal,
): Promise<P.ConnectorCallResult> {
  if (!P.isConnectorCallRequest(request)) return failed("invalid_request", "连接器请求格式无效");
  if (s.closed || signal?.aborted) return failed("cancelled", "连接器调用已取消。");
  if (s.isLocalEnv(id)) {
    if (request.driverId === "ssh-onboarding") return failed("invalid_request", "仅支持由已配对的远程电脑发起 SSH 接入。");
    if (!s.localDescriptor || !local) return failed("env_unavailable", "本机执行环境未启用");
    const timeout = AbortSignal.timeout(timeoutMs);
    return invokeDeviceConnector(local, request, signal ? AbortSignal.any([signal, timeout]) : timeout);
  }
  const peer = s.peers.get(id);
  if (!peer || peer.state !== "online" || !isOpenWs(peer.ws) || peer.descriptor.executionKind !== "pi-env" ||
      !s.remoteOn || s.revoked.has(id) || !s.leases.acceptsActive(id, peer.lease)) return failed("env_offline", "设备当前不在线。");
  const caps = peer.descriptor.capabilities;
  if (request.driverId === "ssh-onboarding") {
    if (!caps.includes(P.DEVICE_SSH_ONBOARDING_CAPABILITY) || !caps.includes(P.DEVICE_SSH_CONFIG_CAPABILITY)
      || !caps.includes(P.DEVICE_CONNECTORS_CAPABILITY)) {
      return failed("connection_device_unsupported", "请更新设备上的 Kulo，并通过安全连接互联后重试。");
    }
  } else if (request.driverId === "ssh-config") {
    if (!caps.includes(P.DEVICE_SSH_CONFIG_CAPABILITY)) return failed("ssh_config_unsupported", "请更新设备上的 Kulo 以使用该设备的 ~/.ssh 配置。");
  } else {
    const legacySpark = request.driverId === "spark-mail" && (request.action === "status" || request.action === "create_draft" || !request.params?.expectedAccountFingerprint);
    if (!caps.includes(legacySpark ? P.CONNECTORS_CAPABILITY : P.DEVICE_CONNECTORS_CAPABILITY)) return failed("connectors_unsupported", "请更新设备上的 Kulo。");
    if (request.driverId === "spark-mail" && request.action === "create_draft" && request.params?.requireAccountBinding === true &&
        !caps.includes(P.SPARK_VERIFIED_BINDING_CAPABILITY)) return failed("spark_binding_unsupported", "请更新设备上的 Kulo 以核验 Spark 账号。");
  }
  return s.rpc.connector.send(peer.ws, "hub.connector_call", { request }, {
    id: "cc-" + randomBytes(8).toString("hex"), envId: id, meta: undefined, timeoutMs, signal,
    timeoutError: () => codedErr("连接器调用超时", "timeout"), abortError: () => codedErr("连接器调用已取消", "cancelled"),
    onCancel: (e) => { if (isOpenWs(e.ws) && caps.includes(P.DEVICE_CONNECTORS_CAPABILITY)) tryCall(() => sendWsJson(e.ws!, { type: "hub.connector_cancel", requestId: e.id })); },
    wrapDispatchError: () => codedErr("发送连接器调用失败", "send_failed"),
  }).catch((err: unknown) => failed((err as { code?: string })?.code ?? "env_disconnected", errMsg(err, "发送连接器调用失败")));
}
