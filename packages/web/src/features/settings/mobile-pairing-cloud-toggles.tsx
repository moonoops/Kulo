import { useEffect, useRef, useState } from "react";
import { Label, Switch, toast } from "@heroui/react";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { getApnsPushConfig, PUSH_CONFIG_UPDATED_EVENT, saveApnsPushConfig } from "./apns-api";
import { CLOUD_P2P_UPDATED_EVENT, getCloudP2pConfig, saveCloudP2pConfig } from "./cloud-p2p-api";

function saveFailureMessage(cause: unknown, scope: "p2p" | "push"): { message: string; collapse: boolean } {
  const code = cause instanceof KuloApiError ? cause.code : undefined;
  if (cause instanceof KuloApiError && cause.status === 403 &&
    (code === "apns_secure_transport_required" || code === "device_owner_control_required")) {
    return {
      collapse: true,
      message: scope === "p2p"
        ? t("当前连接为只读，请在主机上或通过安全的 HTTPS 连接管理远程直连。", "This connection is read-only. Manage remote direct access on the host or over a secure HTTPS connection.")
        : t("当前连接为只读，请在主机上或通过安全的 HTTPS 连接管理离线推送。", "This connection is read-only. Manage offline push on the host or over a secure HTTPS connection."),
    };
  }
  if (code?.startsWith("connection_vault_")) {
    return {
      collapse: false,
      message: t("请在主机上检查或解锁本地凭据库后重试。", "Check or unlock the local credential vault on the host and try again."),
    };
  }
  if (code === "cluster_handover_in_progress") {
    return {
      collapse: false,
      message: t("主机正在切换，请稍后重试。", "Host handover is in progress. Try again shortly."),
    };
  }
  return {
    collapse: false,
    message: scope === "p2p"
      ? t("远程直连设置保存失败。", "Failed to save remote direct access settings.")
      : t("离线推送设置保存失败。", "Failed to save offline push settings."),
  };
}

export function MobilePairingCloudToggles({
  open,
  active,
  scopeKey,
  onCloudP2pSaved,
  onMobilePushSaved,
}: {
  open: boolean;
  active: boolean;
  scopeKey: string;
  onCloudP2pSaved?: () => void;
  onMobilePushSaved?: () => void;
}) {
  useI18n();
  const [cloudP2pEnabled, setCloudP2pEnabled] = useState<boolean>();
  const [cloudP2pBusy, setCloudP2pBusy] = useState(false);
  const cloudP2pBusyRef = useRef(false);
  const cloudP2pRevision = useRef(0);

  const [mobilePushEnabled, setMobilePushEnabled] = useState<boolean>();
  const [mobilePushBusy, setMobilePushBusy] = useState(false);
  const mobilePushBusyRef = useRef(false);
  const mobilePushRevision = useRef(0);

  useEffect(() => {
    setCloudP2pEnabled(undefined);
    cloudP2pBusyRef.current = false;
    setCloudP2pBusy(false);
    setMobilePushEnabled(undefined);
    mobilePushBusyRef.current = false;
    setMobilePushBusy(false);
    return () => {
      cloudP2pRevision.current++;
      mobilePushRevision.current++;
    };
  }, [open, scopeKey]);

  useEffect(() => {
    if (!open || !active || typeof window === "undefined") return;
    let p2pRead: AbortController | undefined;
    let pushRead: AbortController | undefined;

    const loadP2p = () => {
      if (cloudP2pBusyRef.current) return;
      p2pRead?.abort();
      const controller = new AbortController();
      p2pRead = controller;
      const revision = ++cloudP2pRevision.current;
      const current = () => !controller.signal.aborted && revision === cloudP2pRevision.current;
      void getCloudP2pConfig(controller.signal).then((config) => {
        if (current()) {
          setCloudP2pEnabled((previous) =>
            config.canManageCloudP2p && (!config.enabled || previous !== undefined)
              ? Boolean(config.enabled)
              : undefined,
          );
        }
      }, (cause: unknown) => {
        if (!current() || (cause instanceof Error && cause.name === "AbortError")) return;
        setCloudP2pEnabled(undefined);
      });
    };

    const loadPush = (quiet: boolean) => {
      if (mobilePushBusyRef.current) return;
      pushRead?.abort();
      const controller = new AbortController();
      pushRead = controller;
      const revision = ++mobilePushRevision.current;
      const current = () => !controller.signal.aborted && revision === mobilePushRevision.current;
      void getApnsPushConfig(controller.signal).then((config) => {
        if (current()) {
          setMobilePushEnabled((previous) =>
            config.canManageApnsCredentials && !(config.configured && config.enabled) && (!config.pushRelayEnabled || previous !== undefined)
              ? Boolean(config.pushRelayEnabled)
              : undefined,
          );
        }
      }, (cause: unknown) => {
        if (!current() || (cause instanceof Error && cause.name === "AbortError")) return;
        if (cause instanceof KuloApiError && cause.status === 403) {
          setMobilePushEnabled(undefined);
        } else if (!quiet) {
          setMobilePushEnabled(undefined);
          toast.danger(t("离线推送设置读取失败。", "Failed to load offline push settings."));
        }
      });
    };

    const onP2pUpdated = () => loadP2p();
    const onPushUpdated = () => loadPush(true);
    window.addEventListener(CLOUD_P2P_UPDATED_EVENT, onP2pUpdated);
    window.addEventListener(PUSH_CONFIG_UPDATED_EVENT, onPushUpdated);
    loadP2p();
    loadPush(false);
    return () => {
      window.removeEventListener(CLOUD_P2P_UPDATED_EVENT, onP2pUpdated);
      window.removeEventListener(PUSH_CONFIG_UPDATED_EVENT, onPushUpdated);
      p2pRead?.abort();
      pushRead?.abort();
    };
  }, [open, active, scopeKey]);

  const toggleCloudP2p = async (next: boolean) => {
    if (cloudP2pBusyRef.current || cloudP2pEnabled === undefined) return;
    const revision = ++cloudP2pRevision.current;
    cloudP2pBusyRef.current = true;
    setCloudP2pBusy(true);
    try {
      const config = await saveCloudP2pConfig({ enabled: next });
      if (revision === cloudP2pRevision.current) {
        setCloudP2pEnabled(config.canManageCloudP2p ? Boolean(config.enabled) : undefined);
      }
      onCloudP2pSaved?.();
    } catch (cause: unknown) {
      if (revision !== cloudP2pRevision.current) return;
      const failure = saveFailureMessage(cause, "p2p");
      if (failure.collapse) setCloudP2pEnabled(undefined);
      toast.danger(failure.message);
    } finally {
      if (revision === cloudP2pRevision.current) {
        cloudP2pRevision.current++;
        cloudP2pBusyRef.current = false;
        setCloudP2pBusy(false);
      }
    }
  };

  const toggleMobilePush = async (next: boolean) => {
    if (mobilePushBusyRef.current || mobilePushEnabled === undefined) return;
    const revision = ++mobilePushRevision.current;
    mobilePushBusyRef.current = true;
    setMobilePushBusy(true);
    try {
      const config = await saveApnsPushConfig({ pushRelayEnabled: next });
      if (revision === mobilePushRevision.current) {
        setMobilePushEnabled(config.canManageApnsCredentials && !(config.configured && config.enabled)
          ? Boolean(config.pushRelayEnabled) : undefined);
      }
      onMobilePushSaved?.();
    } catch (cause: unknown) {
      if (revision !== mobilePushRevision.current) return;
      const failure = saveFailureMessage(cause, "push");
      if (failure.collapse) setMobilePushEnabled(undefined);
      toast.danger(failure.message);
    } finally {
      if (revision === mobilePushRevision.current) {
        mobilePushRevision.current++;
        mobilePushBusyRef.current = false;
        setMobilePushBusy(false);
      }
    }
  };

  if (!open || !active || (cloudP2pEnabled === undefined && mobilePushEnabled === undefined)) return null;

  return (
    <div className="kulo-compact-fields">
      {cloudP2pEnabled !== undefined && (
        <Switch className="w-full" isSelected={cloudP2pEnabled} isDisabled={cloudP2pBusy} onChange={(next) => void toggleCloudP2p(next)}>
          <Switch.Content className="kulo-compact-row kulo-compact-row--toggle">
            <Label className="text-sm text-foreground">{t("启用远程直连（P2P）", "Enable remote direct access (P2P)")}</Label>
            <Switch.Control><Switch.Thumb /></Switch.Control>
          </Switch.Content>
        </Switch>
      )}
      {mobilePushEnabled !== undefined && (
        <Switch className="w-full" isSelected={mobilePushEnabled} isDisabled={mobilePushBusy} onChange={(next) => void toggleMobilePush(next)}>
          <Switch.Content className="kulo-compact-row kulo-compact-row--toggle">
            <Label className="text-sm text-foreground">{t("启用离线推送", "Enable offline push")}</Label>
            <Switch.Control><Switch.Thumb /></Switch.Control>
          </Switch.Content>
        </Switch>
      )}
    </div>
  );
}
