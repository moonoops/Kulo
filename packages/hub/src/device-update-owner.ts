import type { RemoteDeviceUpdateRequest } from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import type { KuloHubConfig } from "./config.js";
import { KuloHttpError } from "./core/errors.js";
import { desktopReviewOwner } from "./customization-owner.js";

export type ReviewDeviceInstall = (install: {
  deviceId: string; name?: string; current?: string; binding: string;
  request: RemoteDeviceUpdateRequest;
}, signal?: AbortSignal) => Promise<void>;

// The installed Mac app checks its own updates at the target. For other
// nodes the controller must review the selected files before stopping work.
export function deviceUpdateOwner(config: Pick<KuloHubConfig, "customization" | "managedProgramPaths">): ReviewDeviceInstall | undefined {
  const host = config.customization;
  if (!host?.trustedRoot && !config.managedProgramPaths?.length) return;
  const ask = host?.trustedRoot && desktopReviewOwner(host.trustedRoot, host.nodePath);
  return async (install, signal) => {
    const { deviceId, name, current, request } = install;
    if (!ask) throw new KuloHttpError(403, "update_owner_unavailable", "此主机无法独立核对本人，未发送更新。请在目标设备上核对并更新。");
    const peer = request.mode === "peer-bundle";
    const archive = peer ? request.peerBundleSha256 : request.expectedArchiveSha256;
    if (!request.expectedVersion || !archive || (peer && !request.depsScriptSha256)) {
      throw new KuloHttpError(409, "update_unselected", "未选定更新包，请先检查更新。");
    }
    const diff = [
      `目标设备　${JSON.stringify(name ?? deviceId)}（${JSON.stringify(deviceId)}）`,
      `${peer ? "执行节点" : "无头运行时"}　${current ?? "未知版本"} → ${request.expectedVersion}`,
      `更新包 SHA-256　${archive}`,
      ...(peer ? [`依赖脚本 SHA-256　${request.depsScriptSha256}`] : []),
      request.force ? "允许中断目标设备上正在运行的任务。更新后将重启 Kulo。" : "更新后将重启目标设备上的 Kulo。",
    ].join("\n");
    const sourceDigest = canonicalFingerprint(["device_update", install]);
    const approved = await ask({ scope: { operation: "device_update", sourceDigest }, diff }, signal ?? new AbortController().signal);
    if (!approved) throw new KuloHttpError(409, "update_owner_cancelled", "已取消本机核对，未发送更新。");
  };
}
