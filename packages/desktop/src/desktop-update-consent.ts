import type { MessageBoxOptions } from "electron";
import type { KuloUpdateInstallKind } from "@kulo/protocol";
import type { DesktopLocale } from "./desktop-preferences.js";

/** Constructed by the main process from the verified download and the local installation. */
export interface DesktopUpdateReview {
  readonly currentVersion: string;
  readonly version: string;
  readonly archiveSha256: string;
  readonly targetPath: string;
  readonly installKind: KuloUpdateInstallKind;
  readonly fromDevices: boolean;
  readonly releaseNotes?: string;
}

export function desktopUpdatePrompt(review: DesktopUpdateReview, locale?: DesktopLocale): MessageBoxOptions {
  const en = locale === "en";
  const notes = review.releaseNotes?.trim();
  const mac = review.installKind === "mac-bundle";
  const detail = [
    review.fromDevices && (en ? "Requested through device management." : "这次更新由设备管理发起。"),
    en ? "Kulo will quit and restart on this computer." : "这台电脑上的 Kulo 将退出并重新启动。",
    mac && (en ? "The current app will be kept for recovery." : "将保留当前应用副本，供恢复使用。"),
    review.targetPath,
    `SHA-256  ${review.archiveSha256.slice(0, 16)}…`,
    notes && `\n${en ? "Release notes" : "更新说明"}\n${notes.length > 480 ? notes.slice(0, 480) + "…" : notes}`,
  ];
  return {
    type: "question", title: "Kulo",
    message: en
      ? `Update Kulo from v${review.currentVersion} to v${review.version}?`
      : `将 Kulo 从 v${review.currentVersion} 更新到 v${review.version}？`,
    detail: detail.filter(Boolean).join("\n"),
    buttons: en ? ["Update and restart", "Cancel"] : ["更新并重启", "取消"],
    defaultId: 1, cancelId: 1,
  };
}
