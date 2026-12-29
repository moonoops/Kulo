import { DEVICE_CONNECTORS_CAPABILITY } from "@kulo/protocol";
import type { ConnectorCallRequest, ConnectorCallResult, ConnectorSourceConfig, DeviceConnectorCandidate } from "@kulo/protocol";
import type { LocalEnvServices } from "../agent-stream-spawn.js";
import { failed, fingerprint, object, resolveCli, text } from "./cli-runner.js";
import { discoverGitHub, invokeGitHub } from "./github-cli.js";
import { discoverLark, invokeLark } from "./lark-cli.js";
import { invokeNative, nativeApplicationsAvailable } from "./native-applications.js";
import { invokeSshConfigConnector, type SshOnboardingContext } from "./ssh-config.js";

export function connectorConfigForDevice(cfg: ConnectorSourceConfig, id: string, capabilities?: readonly string[]): ConnectorSourceConfig {
  const sourceId = cfg.deviceEpochs && Object.hasOwn(cfg.deviceEpochs, id) ? cfg.deviceEpochs[id] : undefined;
  const enabled = cfg.enabled && (!cfg.deviceIds || cfg.deviceIds.includes(id)) && (!cfg.deviceEpochs || (Boolean(sourceId) && (!capabilities || capabilities.includes(DEVICE_CONNECTORS_CAPABILITY))));
  return { driverId: cfg.driverId, enabled, mutedApps: enabled ? [...cfg.mutedApps] : [], ...(enabled && sourceId ? { sourceId } : {}) };
}

export async function discoverSpark(svc: Pick<LocalEnvServices, "sparkConnector">, signal?: AbortSignal): Promise<DeviceConnectorCandidate[]> {
  const result = await svc.sparkConnector.invoke({ driverId: "spark-mail", action: "status" }, signal);
  if (result.code === "spark_cli_not_installed") return [];
  const data = object(result.data);
  const ids = [...new Set(Array.isArray(data.accountIds) ? data.accountIds.map((id) => text(id).toLowerCase()).filter(Boolean) : [])];
  if (!result.ok || !ids.length || data.accountCount !== ids.length) return [{ driverId: "spark-mail", ready: false }];
  return [{ driverId: "spark-mail", ready: true, accountLabel: ids.length === 1 ? ids[0] : undefined, accountFingerprint: fingerprint(ids) }];
}

async function discover(svc: LocalEnvServices, filter?: DeviceConnectorCandidate["driverId"][], signal?: AbortSignal): Promise<DeviceConnectorCandidate[]> {
  const allow = (id: DeviceConnectorCandidate["driverId"]) => !filter || filter.includes(id);
  const gh = allow("gh") && resolveCli("gh", signal), lark = allow("lark-cli") && resolveCli("lark-cli", signal);
  const candidates: DeviceConnectorCandidate[] = [];
  if (svc.notificationSensor) candidates.push({ driverId: "macos-notifications", ready: true });
  if (nativeApplicationsAvailable()) candidates.push({ driverId: "messages", ready: false }, { driverId: "mail", ready: false });
  const attempts = await Promise.allSettled([
    gh ? discoverGitHub(gh).then((candidate) => [candidate]) : [],
    lark ? discoverLark(lark) : [],
    allow("spark-mail") && svc.notificationSensor ? discoverSpark(svc, signal) : [],
  ]);
  for (const result of attempts) if (result.status === "fulfilled") candidates.push(...result.value);
  return candidates.filter((candidate) => allow(candidate.driverId));
}

const active = new WeakMap<LocalEnvServices, number>();
export async function invokeDeviceConnector(
  svc: LocalEnvServices, request: ConnectorCallRequest, signal?: AbortSignal, onboarding?: SshOnboardingContext,
): Promise<ConnectorCallResult> {
  // Waiters are bounded by the tunnel registry and must not starve short-lived connector calls.
  const monitor = request.driverId === "ssh-onboarding" && (request.action === "wait" || request.action === "close");
  if (!monitor) {
    if ((active.get(svc) ?? 0) >= 16) return failed("connector_busy", "设备暂时繁忙，请稍后重试。");
    active.set(svc, (active.get(svc) ?? 0) + 1);
  }
  try {
    signal?.throwIfAborted();
    switch (request.driverId) {
      case "device": return { ok: true, data: await discover(svc, request.driverIds, signal) };
      case "spark-mail": return await svc.sparkConnector.invoke(request, signal);
      case "mail": case "messages": return await invokeNative(svc.projects.privateDirectory, request, signal);
      case "ssh-config": case "ssh-onboarding":
        return await invokeSshConfigConnector(svc.projects.privateDirectory, request, signal, undefined, onboarding);
      case "gh": case "lark-cli": {
        const run = resolveCli(request.driverId, signal);
        if (!run) return failed("cli_missing", "未检测到已绑定的命令行程序。");
        return await (request.driverId === "gh" ? invokeGitHub(run, request) : invokeLark(run, request));
      }
    }
  } catch {
    return signal?.aborted ? failed("timeout", "连接器调用已取消。") : failed("internal_error", "连接器执行失败。");
  } finally { if (!monitor) active.set(svc, (active.get(svc) ?? 1) - 1); }
}
