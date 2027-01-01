import { useEffect, useRef, useState } from "react";
import { Button, Spinner, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { FormField, StatusAlert } from "../../components/ui-primitives";
import { errMsg, kuloRest } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";

const ACTIVE_BLE_STATES = new Set<P.MuseBlePairingState>([
  "starting", "awaiting_permission", "advertising", "connected", "handshaking", "verifying",
]);
const SLOW_ADVERTISING_HINT_MS = 25_000;

export const MUSE_GADGETS_PORTAL_URL = "https://gadgets.muse.ai";

export interface MuseBlePairingPanelProps {
  accountId: string;
  liveGuideBot?: P.PersonalBridgeAccountView;
  connected: boolean;
  museBusy: boolean;
  museError: string | null;
  onClearMuseSdk: () => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
}

export function MuseBlePairingPanel({
  accountId,
  liveGuideBot,
  connected,
  museBusy,
  museError,
  onClearMuseSdk,
  onBusyChange,
}: MuseBlePairingPanelProps) {
  const { t } = useI18n();
  const [bleStatus, setBleStatus] = useState<P.MuseBlePairingStatus | null>(null);
  const [sdkToken, setSdkToken] = useState("");
  const [repairOpen, setRepairOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [slowAdvertising, setSlowAdvertising] = useState(false);
  const activeRef = useRef(false);

  const isBleActive = Boolean(bleStatus && ACTIVE_BLE_STATES.has(bleStatus.state));
  activeRef.current = isBleActive;
  const isPaired = Boolean(liveGuideBot?.hasMuseSdk);
  const showPairingControls = !isPaired || repairOpen || isBleActive;
  const hostName = bleStatus?.hostName;
  const bleName = bleStatus?.bleName ?? "MG-kulo";

  useEffect(() => {
    let cancelled = false;
    setBleStatus(null);
    setLocalError(null);
    setRepairOpen(false);
    setSlowAdvertising(false);
    if (!connected) return;
    void kuloRest.getMuseBlePairing(accountId)
      .then((status) => { if (!cancelled) setBleStatus(status); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [accountId, connected]);

  useEffect(() => {
    if (!connected || !isBleActive) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await kuloRest.getMuseBlePairing(accountId);
        if (cancelled) return;
        setBleStatus(next);
        if (next.state === "paired") {
          setRepairOpen(false);
          setSdkToken("");
          toast.success(t("已完成 Meta Muse 蓝牙配对", "Meta Muse paired via Bluetooth"));
          window.dispatchEvent(new Event("kulo:personal-bots-updated"));
        }
      } catch {
        // Keep polling while modal is open and active.
      }
    };
    const initialTimer = window.setTimeout(() => { void poll(); }, 300);
    const intervalTimer = window.setInterval(() => { void poll(); }, 1_200);
    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalTimer);
    };
  }, [accountId, connected, isBleActive, t]);

  useEffect(() => {
    setSlowAdvertising(false);
    if (bleStatus?.state !== "advertising") return;
    const timer = window.setTimeout(() => setSlowAdvertising(true), SLOW_ADVERTISING_HINT_MS);
    return () => window.clearTimeout(timer);
  }, [bleStatus?.state, bleStatus?.bleName]);

  useEffect(() => () => {
    if (activeRef.current) {
      void kuloRest.stopMuseBlePairing(accountId).catch(() => undefined);
    }
  }, [accountId]);

  const startPairing = async () => {
    if (!connected || actionBusy || museBusy) return;
    setActionBusy(true);
    onBusyChange?.(true);
    setLocalError(null);
    try {
      const status = await kuloRest.startMuseBlePairing(
        accountId,
        sdkToken.trim() ? { sdkToken: sdkToken.trim() } : {},
      );
      setBleStatus(status);
    } catch (e) {
      setLocalError(errMsg(e, "无法启动蓝牙配对", "Could not start Bluetooth pairing"));
    } finally {
      setActionBusy(false);
      onBusyChange?.(false);
    }
  };

  const stopPairing = async () => {
    if (!connected || actionBusy) return;
    setActionBusy(true);
    onBusyChange?.(true);
    try {
      const status = await kuloRest.stopMuseBlePairing(accountId);
      setBleStatus(status);
      setLocalError(null);
    } catch (e) {
      setLocalError(errMsg(e, "停止蓝牙配对失败", "Could not stop Bluetooth pairing"));
    } finally {
      setActionBusy(false);
      onBusyChange?.(false);
    }
  };

  const errorText = localError ?? museError ?? (bleStatus?.state === "error" ? bleStatus.error : undefined) ?? liveGuideBot?.lastPushError;

  const statusTitle = !bleStatus
    ? ""
    : bleStatus.state === "awaiting_permission"
      ? t("等待蓝牙权限授权…", "Waiting for Bluetooth permission…")
      : bleStatus.state === "starting"
        ? (hostName
          ? t(`正在启动「${hostName}」蓝牙广播…`, `Starting Bluetooth on ${hostName}…`)
          : t("正在启动本机蓝牙广播…", "Starting Mac Bluetooth advertising…"))
        : bleStatus.state === "advertising"
          ? (hostName
            ? t(`正在通过「${hostName}」广播：${bleName}`, `Advertising on ${hostName}: ${bleName}`)
            : t(`正在广播蓝牙设备：${bleName}`, `Advertising Bluetooth device: ${bleName}`))
          : bleStatus.state === "connected"
            ? t("已连接手机 Muse App，等待握手…", "Phone Muse App connected, waiting for handshake…")
            : bleStatus.state === "handshaking"
              ? t("正在完成加密握手，请在手机 Muse App 确认…", "Completing encrypted handshake — confirm in Muse App…")
              : t("已收到配对凭据，正在校验并保存…", "Credentials received, verifying and saving…");

  const tokenPlaceholder = liveGuideBot?.museSdkHasToken
    ? (bleStatus?.pairingSource === "local-peer"
      ? t("重新在本机配对时请粘贴 SDK Token（mgst_...）", "Paste SDK Token (mgst_...) to re-pair on this Mac")
      : t("已保存 SDK Token，留空将沿用现有凭据", "Saved SDK Token will be reused if left blank"))
    : "mgst_...";

  return (
    <>
      <StatusAlert
        status={isPaired ? "success" : "default"}
        title={isPaired
          ? t(`已启用官方 Muse Link SDK（节点：${liveGuideBot?.museSdkNodeId ?? "已配对"}）`, `Muse Link SDK active (${liveGuideBot?.museSdkNodeId ?? "paired"})`)
          : t("采用官方 Muse Link SDK 方案发送", "Outbound via official Muse Link SDK")}
        action={isPaired ? (
          <div className="flex items-center gap-1">
            {!showPairingControls && (
              <Button size="sm" variant="ghost" isDisabled={!connected || museBusy || actionBusy} onPress={() => setRepairOpen(true)}>
                {t("重新配对", "Re-pair")}
              </Button>
            )}
            <Button size="sm" variant="ghost" isDisabled={!connected || museBusy || actionBusy} onPress={() => void onClearMuseSdk()}>
              {t("清除配置", "Clear")}
            </Button>
          </div>
        ) : undefined}
      >
        {t(
          "目前 Meta 官方暂不支持 MCP Events（SEP-3415）标准推送协议，因此向 Meta Muse 发送消息采用官方 meta/muse-gadget-sdk（Muse Link SDK）方案。发送图片仅支持 JPEG / PNG / GIF / WebP，单张不超过 2 MiB（最多 4 张）；接收回复与文件仍走上方 MCP 通道。",
          "Meta does not yet support MCP Events (SEP-3415), so outbound messages use Meta's official meta/muse-gadget-sdk (Muse Link SDK). Sent attachments support JPEG, PNG, GIF, or WebP images up to 2 MiB each (max 4); replies still arrive via MCP above.",
        )}
      </StatusAlert>

      {errorText && <StatusAlert status="danger">{errorText}</StatusAlert>}

      {showPairingControls && (
        bleStatus?.supported === false ? (
          <StatusAlert status="warning" title={t("当前主机不支持蓝牙一键配对", "Bluetooth pairing unavailable on this host")}>
            {bleStatus.unsupportedReason}
          </StatusAlert>
        ) : (
          <>
            <FormField
              label={t("SDK Token（mgst_...）", "SDK Token (mgst_...)")}
              value={sdkToken}
              onChange={(v) => { setSdkToken(v); setLocalError(null); }}
              type="password"
              code
              placeholder={tokenPlaceholder}
              description={t(
                "在 gadgets.muse.ai 账户设置中生成 SDK Token 后填入，再点击下方按钮通过 Mac 蓝牙配对。",
                "Generate your SDK Token at gadgets.muse.ai, paste it here, then start Bluetooth pairing.",
              )}
              isDisabled={!connected || actionBusy || isBleActive || museBusy}
            />

            <div className="flex flex-wrap items-center gap-2">
              {isBleActive ? (
                <Button variant="secondary" isPending={actionBusy} isDisabled={!connected || actionBusy} onPress={() => void stopPairing()}>
                  {t("停止蓝牙配对", "Stop Bluetooth pairing")}
                </Button>
              ) : (
                <Button variant="primary" isPending={actionBusy} isDisabled={!connected || actionBusy || museBusy} onPress={() => void startPairing()}>
                  {t("开始蓝牙配对", "Start Bluetooth pairing")}
                </Button>
              )}
              <Button
                variant="secondary"
                isDisabled={actionBusy}
                onPress={() => window.open(MUSE_GADGETS_PORTAL_URL, "_blank", "noopener,noreferrer")}
              >
                <KuloIcon name="open-file" size={16} />
                {t("打开 gadgets.muse.ai", "Open gadgets.muse.ai")}
              </Button>
              {isPaired && repairOpen && !isBleActive && (
                <Button variant="ghost" size="sm" onPress={() => setRepairOpen(false)}>
                  {t("取消重新配对", "Cancel")}
                </Button>
              )}
            </div>

            {isBleActive && bleStatus && (
              <StatusAlert status="default" title={statusTitle}>
                {bleStatus.state === "advertising" ? (
                  <>
                    <ol className="m-0 list-decimal pl-4 text-xs">
                      <li>
                        {t(
                          "手机打开 Muse App → Settings → Devices，开启 Developer mode 和 Allow community devices",
                          "Open Muse App → Settings → Devices and enable Developer mode & Allow community devices",
                        )}
                      </li>
                      <li>
                        {t(
                          `点击 Add Device，选择「${bleName}」完成配对，成功后此处自动变绿`,
                          `Tap Add Device and select “${bleName}” — this screen updates automatically`,
                        )}
                      </li>
                    </ol>
                    {slowAdvertising && (
                      <p className="mt-2 mb-0 text-xs text-muted">
                        {hostName
                          ? t(
                            `仍未连上？请将手机靠近「${hostName}」，确认 Muse App 已开启 Developer mode 与 Allow community devices，或停止后重试。`,
                            `Still waiting? Keep your phone close to ${hostName}, verify Developer mode & Allow community devices in Muse App, or stop and retry.`,
                          )
                          : t(
                            "仍未连上？请将手机靠近 Mac，确认 Muse App 已开启 Developer mode 与 Allow community devices，或停止后重试。",
                            "Still waiting? Keep your phone close to your Mac, verify Developer mode & Allow community devices in Muse App, or stop and retry.",
                          )}
                      </p>
                    )}
                  </>
                ) : bleStatus.state === "awaiting_permission" ? (
                  <div className="flex items-center gap-2 text-xs">
                    <Spinner size="sm" aria-label={t("等待授权", "Waiting for permission")} />
                    <span>
                      {hostName
                        ? t(
                          `请在「${hostName}」的系统弹窗中允许 Kulo 使用蓝牙。`,
                          `Allow Kulo to use Bluetooth in the system prompt on ${hostName}.`,
                        )
                        : t(
                          "请在系统弹窗中允许 Kulo 使用蓝牙。",
                          "Allow Kulo to use Bluetooth in the system prompt.",
                        )}
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-xs">
                    <Spinner size="sm" aria-label={t("配对中", "Pairing")} />
                    <span>
                      {hostName
                        ? t(`请保持手机靠近「${hostName}」，勿关闭本窗口。`, `Keep your phone near ${hostName} and leave this dialog open.`)
                        : t("请保持手机靠近 Mac，勿关闭本窗口。", "Keep your phone near your Mac and leave this dialog open.")}
                    </span>
                  </div>
                )}
              </StatusAlert>
            )}
          </>
        )
      )}
    </>
  );
}
