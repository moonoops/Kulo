import { getLanguage, translate as t, useI18n } from "../../kulo-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Disclosure, FieldError, Input, Label, ListBox, Modal, Select, Spinner, Switch, Tabs, TextField, toast } from "@heroui/react";
import type {
  ConnectionRecordView,
  ConnectionWorkspaceSnapshot,
  DeviceInterconnectionView,
  DeviceInvitation,
  DeviceSshOnboardingJob,
  DeviceSshOnboardingStage,
} from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { getApnsPushConfig, PUSH_CONFIG_UPDATED_EVENT, saveApnsPushConfig } from "./apns-api";
import { deviceInvitationAddresses, shareableInvitationOrigin } from "./device-addresses";
import { buildDeviceSshAddRequest, deviceApi } from "./device-api";
import { copyDeviceText } from "./device-clipboard";
import { MobilePairingPanel } from "./mobile-pairing-panel";
import "./add-device-modal.css";

function formatSshEndpoint(connection: ConnectionRecordView): string {
  if (!connection.host) return "";
  const userPart = connection.username ? `${connection.username}@` : "";
  const portPart = connection.port && connection.port !== 22 ? `:${connection.port}` : "";
  return `${userPart}${connection.host}${portPart}`;
}

function formatSshLabel(connection: ConnectionRecordView): string {
  const endpoint = formatSshEndpoint(connection);
  return endpoint ? `${connection.name} (${endpoint})` : connection.name;
}

export function classifySshCredentialsForDevice(
  connections: readonly ConnectionRecordView[],
  boundConnectionIds: ReadonlySet<string>,
) {
  const all = connections.filter((item) => item.kind === "ssh");
  const isEligible = (item: ConnectionRecordView) =>
    item.status === "verified" &&
    item.hasCredential &&
    Boolean(item.host && item.username) &&
    Boolean(item.hostFingerprint) &&
    !boundConnectionIds.has(item.id);
  const eligible = all.filter(isEligible);
  const disabledKeys = all.filter((item) => !isEligible(item)).map((item) => item.id);
  const unverifiedCount = all.filter((item) => !boundConnectionIds.has(item.id) && !isEligible(item)).length;
  return { all, eligible, disabledKeys, unverifiedCount };
}

function sshDisabledTag(item: ConnectionRecordView, boundIds: ReadonlySet<string>): string | null {
  if (boundIds.has(item.id)) return t("已接入", "Added");
  if (item.status === "error") return t("需要处理", "Needs attention");
  if (item.status !== "verified" || !item.hasCredential || !item.host || !item.username || !item.hostFingerprint) {
    return t("待验证", "Unverified");
  }
  return null;
}

export function sshOnboardingStageLabel(stage?: DeviceSshOnboardingStage): string {
  switch (stage) {
    case "installing-node":
      return t("正在安装远端 Node.js…", "Installing remote Node.js…");
    case "opening-tunnel":
      return t("正在建立安全隧道…", "Opening secure tunnel…");
    case "downloading-peer":
      return t("正在下载接入程序…", "Downloading peer runtime…");
    case "installing-deps":
      return t("正在安装远端运行依赖…", "Installing remote dependencies…");
    case "pairing":
      return t("正在启动并配对设备…", "Starting and pairing device…");
    case "probing":
    default:
      return t("正在检查远端环境…", "Checking remote environment…");
  }
}

export function formatOnboardingElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function AddDeviceModal({
  open,
  view,
  pollError,
  connections,
  connectionsLoading = false,
  onOpenSshCredentials,
  onMobilePushSaved,
  onClose,
  onRefresh,
}: {
  open: boolean;
  view: DeviceInterconnectionView;
  pollError?: string;
  connections?: ConnectionWorkspaceSnapshot | null;
  connectionsLoading?: boolean;
  onOpenSshCredentials?: (action: "create" | "verify") => void;
  onMobilePushSaved?: () => void;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}) {
  useI18n();
  const [mode, setMode] = useState("command");
  const [platform, setPlatform] = useState("posix");
  const [hubUrl, setHubUrl] = useState("");
  const [customAddress, setCustomAddress] = useState(false);
  const [name, setName] = useState("");
  const [selectedConnectionId, setSelectedConnectionId] = useState("");
  const [rootDir, setRootDir] = useState("");
  const [invitation, setInvitation] = useState<DeviceInvitation>();
  const [sshDeviceId, setSshDeviceId] = useState<string>();
  const [activeSshJob, setActiveSshJob] = useState<DeviceSshOnboardingJob>();
  const [cancellingSsh, setCancellingSsh] = useState(false);
  const [mobileDeviceId, setMobileDeviceId] = useState<string>();
  const [mobilePushEnabled, setMobilePushEnabled] = useState<boolean>();
  const [mobilePushBusy, setMobilePushBusy] = useState(false);
  const mobilePushBusyRef = useRef(false);
  const mobilePushRevision = useRef(0);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(Date.now());
  const inviteRef = useRef<DeviceInvitation | undefined>(undefined);
  const pinnedSelection = useRef<string | undefined>(undefined);
  const requestRef = useRef<AbortController | null>(null);
  const sshJobRunning = Boolean(activeSshJob && (activeSshJob.status === "running" || activeSshJob.status === "cancelling"));
  const addresses = deviceInvitationAddresses(view);
  const targetId = mode === "command" ? invitation?.deviceId : mode === "mobile" ? mobileDeviceId : sshDeviceId;
  const target = view.devices.find((device) => device.id === targetId);
  const connected = target?.status === "online";
  const expired = !!invitation && now >= invitation.expiresAt && !connected;
  const trimmedHubUrl = hubUrl.trim();
  const shareableOrigin = shareableInvitationOrigin(trimmedHubUrl);
  const selectedAddress = addresses.find((address) => address.url === shareableOrigin);
  const addressValid = customAddress ? !!shareableOrigin : !!selectedAddress;
  const sshProgress = activeSshJob
    ? { stage: activeSshJob.stage, startedAt: activeSshJob.startedAt }
    : undefined;

  const boundSshIds = useMemo(
    () => new Set(view.devices.map((device) => device.sshConnectionId).filter((id): id is string => Boolean(id))),
    [view.devices],
  );
  const sshState = useMemo(
    () => classifySshCredentialsForDevice(connections?.connections ?? [], boundSshIds),
    [connections?.connections, boundSshIds],
  );
  const selectedSsh = sshState.eligible.find((item) => item.id === selectedConnectionId);
  const vaultUnavailable = Boolean(connections && !connections.vault.available);
  const sshSupported = view.sshSupported !== false;

  useEffect(() => {
    setMobilePushEnabled(undefined);
    mobilePushBusyRef.current = false;
    setMobilePushBusy(false);
    return () => { mobilePushRevision.current++; };
  }, [open, view.hubId, view.currentDeviceId]);

  useEffect(() => {
    if (!open || mode !== "mobile" || typeof window === "undefined") return;
    let read: AbortController | undefined;
    const load = (quiet: boolean) => {
      if (mobilePushBusyRef.current) return;
      read?.abort();
      const controller = new AbortController();
      read = controller;
      const revision = ++mobilePushRevision.current;
      const current = () => !controller.signal.aborted && revision === mobilePushRevision.current;
      void getApnsPushConfig(controller.signal).then((config) => {
        if (current()) setMobilePushEnabled(previous =>
          config.canManageApnsCredentials && !config.configured && (!config.pushRelayEnabled || previous !== undefined)
            ? Boolean(config.pushRelayEnabled) : undefined);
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
    const onConfigUpdated = () => load(true);
    window.addEventListener(PUSH_CONFIG_UPDATED_EVENT, onConfigUpdated);
    load(false);
    return () => {
      window.removeEventListener(PUSH_CONFIG_UPDATED_EVENT, onConfigUpdated);
      read?.abort();
    };
  }, [open, mode, view.hubId, view.currentDeviceId]);

  const toggleMobilePush = async (next: boolean) => {
    if (mobilePushBusyRef.current || mobilePushEnabled === undefined) return;
    const revision = ++mobilePushRevision.current;
    mobilePushBusyRef.current = true;
    setMobilePushBusy(true);
    try {
      const config = await saveApnsPushConfig({ pushRelayEnabled: next });
      if (revision === mobilePushRevision.current) setMobilePushEnabled(config.canManageApnsCredentials && !config.configured
        ? Boolean(config.pushRelayEnabled) : undefined);
      onMobilePushSaved?.();
    } catch (cause: unknown) {
      if (revision !== mobilePushRevision.current) return;
      const code = cause instanceof KuloApiError ? cause.code : undefined;
      if (cause instanceof KuloApiError && cause.status === 403 &&
        (code === "apns_secure_transport_required" || code === "device_owner_control_required")) {
        setMobilePushEnabled(undefined);
        toast.danger(t("当前连接为只读，请在主机上或通过安全的 HTTPS 连接管理离线推送。", "This connection is read-only. Manage offline push on the host or over a secure HTTPS connection."));
      } else if (code?.startsWith("connection_vault_")) {
        toast.danger(t("请在主机上检查或解锁本地凭据库后重试。", "Check or unlock the local credential vault on the host and try again."));
      } else if (code === "cluster_handover_in_progress") {
        toast.danger(t("主机正在切换，请稍后重试。", "Host handover is in progress. Try again shortly."));
      } else {
        toast.danger(t("离线推送设置保存失败。", "Failed to save offline push settings."));
      }
    } finally {
      if (revision === mobilePushRevision.current) {
        mobilePushRevision.current++;
        mobilePushBusyRef.current = false;
        setMobilePushBusy(false);
      }
    }
  };

  useEffect(() => {
    // A refresh can remove a managed route while the same custom URL is still in the field.
    if (open && selectedAddress?.requirePinned) pinnedSelection.current = shareableOrigin;
    else if (!open || pinnedSelection.current !== shareableOrigin) pinnedSelection.current = undefined;
  }, [open, selectedAddress?.requirePinned, shareableOrigin]);

  const cancelInvitation = async () => {
    const current = inviteRef.current;
    if (!current) return;
    try {
      await deviceApi.cancelInvite(current.id);
    } catch (err) {
      if (!(err instanceof KuloApiError && (err.status === 404 || err.status === 410))) throw err;
    }
    if (inviteRef.current?.id === current.id) inviteRef.current = undefined;
  };

  useEffect(() => {
    if (!sshSupported && mode === "ssh") setMode("command");
  }, [sshSupported, mode]);

  useEffect(() => {
    if (!open) return;
    const initial = addresses[0]?.url ?? "";
    setHubUrl(initial);
    setCustomAddress(!initial);
    setName("");
    setSelectedConnectionId(sshState.eligible[0]?.id ?? "");
    setRootDir("");
    setMode("command");
    setPlatform("posix");
    setInvitation(undefined);
    setSshDeviceId(undefined);
    setActiveSshJob(undefined);
    setCancellingSsh(false);
    setMobileDeviceId(undefined);
    setBusy(undefined);
    setError(undefined);
    setNow(Date.now());
    if (sshSupported && view.canManageHub !== false) {
      const controller = new AbortController();
      void deviceApi.listSshJobs(controller.signal).then(({ jobs }) => {
        if (controller.signal.aborted) return;
        const running = jobs.find((item) => item.status === "running" || item.status === "cancelling");
        if (running) {
          setActiveSshJob(running);
          setSelectedConnectionId(running.connectionId);
          setMode("ssh");
        }
      }).catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof KuloApiError && (err.status === 403 || err.status === 404)) return;
        console.warn("[AddDeviceModal] failed to inspect active SSH jobs:", err);
      });
      return () => controller.abort();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (!selectedConnectionId || !sshState.eligible.some((item) => item.id === selectedConnectionId)) {
      if (!sshJobRunning) setSelectedConnectionId(sshState.eligible[0]?.id ?? "");
    }
  }, [open, selectedConnectionId, sshState.eligible, sshJobRunning]);

  useEffect(() => {
    if (!open || !((invitation && !connected) || sshJobRunning)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [open, invitation, connected, sshJobRunning]);

  useEffect(() => {
    if (!open || !activeSshJob || (activeSshJob.status !== "running" && activeSshJob.status !== "cancelling")) return;
    const jobId = activeSshJob.jobId;
    let disposed = false;
    let pollController: AbortController | undefined;
    const poll = async () => {
      if (disposed) return;
      pollController?.abort();
      const controller = new AbortController();
      pollController = controller;
      try {
        const { job } = await deviceApi.getSshJob(jobId, controller.signal);
        if (disposed || controller.signal.aborted) return;
        if (job.status === "succeeded") {
          setActiveSshJob(undefined);
          setCancellingSsh(false);
          const resolvedId = job.deviceId ?? job.device?.id;
          if (resolvedId) setSshDeviceId(resolvedId);
          void onRefresh();
        } else if (job.status === "failed") {
          setActiveSshJob(undefined);
          setCancellingSsh(false);
          setError(job.error ?? t("添加 SSH 设备失败", "Failed to add SSH device"));
          void onRefresh();
        } else if (job.status === "cancelled") {
          setActiveSshJob(undefined);
          setCancellingSsh(false);
          void onRefresh();
        } else {
          setActiveSshJob(job);
        }
      } catch (err) {
        if (!disposed && !controller.signal.aborted && err instanceof KuloApiError && err.status === 404) {
          setActiveSshJob(undefined);
          setCancellingSsh(false);
          void onRefresh();
        }
      }
    };
    const timer = window.setInterval(() => { void poll(); }, 1_200);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      pollController?.abort();
    };
  }, [open, activeSshJob?.jobId, activeSshJob?.status, onRefresh]);

  useEffect(() => () => {
    requestRef.current?.abort();
    const current = inviteRef.current;
    inviteRef.current = undefined;
    if (current) void deviceApi.cancelInvite(current.id).catch((err: unknown) => {
      if (!(err instanceof KuloApiError && (err.status === 404 || err.status === 410))) {
        toast.danger(err instanceof Error ? err.message : t("取消配对失败", "Failed to cancel pairing"));
      }
    });
  }, []);

  const close = async () => {
    if (busy) return;
    setBusy("close");
    try {
      await cancelInvitation();
    } catch (err) {
      toast.danger(err instanceof Error ? err.message : t("取消配对失败", "Failed to cancel pairing"));
    } finally {
      // Aborting requestRef only cancels an in-flight start/invite request; detached Hub SSH jobs keep running.
      requestRef.current?.abort();
      requestRef.current = null;
      setBusy(undefined);
      onClose();
      void onRefresh();
    }
  };

  const openSshCredentials = async (action: "create" | "verify") => {
    if (busy || !onOpenSshCredentials) return;
    await close();
    onOpenSshCredentials(action);
  };

  const validateAddress = () => {
    if (addressValid) return true;
    setError(t("请选择或输入其他设备可访问的 HTTP 或 HTTPS 地址。", "Select or enter an HTTP or HTTPS URL reachable by other devices."));
    return false;
  };

  const generate = async () => {
    if (busy || !validateAddress()) return;
    const requirePinned = selectedAddress?.requirePinned || (shareableOrigin !== undefined && pinnedSelection.current === shareableOrigin);
    setBusy("invite");
    setError(undefined);
    const controller = new AbortController();
    requestRef.current = controller;
    try {
      await cancelInvitation();
      setInvitation(undefined);
      const next = await deviceApi.invite(trimmedHubUrl, name.trim() || undefined, controller.signal,
        requirePinned ? { requirePinned: true } : undefined);
      if (controller.signal.aborted) return;
      inviteRef.current = next;
      if (requirePinned && !next.joinInstruction) {
        await cancelInvitation();
        throw new Error(t("主机未返回钉扎邀请，请更新主机后重试。", "Update the host to generate a pinned invitation."));
      }
      setInvitation(next);
      setNow(Date.now());
      await onRefresh();
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : t("生成接入命令失败", "Failed to generate connection command"));
    } finally {
      if (!controller.signal.aborted) setBusy(undefined);
    }
  };

  const addSsh = async () => {
    if (busy || sshJobRunning || !selectedSsh) return;
    const started = Date.now();
    setBusy("ssh-start");
    setNow(started);
    setError(undefined);
    const controller = new AbortController();
    requestRef.current = controller;
    try {
      const baseRequest = buildDeviceSshAddRequest({ connectionId: selectedSsh.id, name, rootDir });
      const commandId = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const { job } = await deviceApi.startSshJob({ ...baseRequest, commandId }, controller.signal);
      if (requestRef.current === controller && !controller.signal.aborted) {
        if (job.status === "succeeded") {
          const resolvedId = job.deviceId ?? job.device?.id;
          if (resolvedId) setSshDeviceId(resolvedId);
          await onRefresh();
        } else if (job.status === "failed") {
          setError(job.error ?? t("添加 SSH 设备失败", "Failed to add SSH device"));
        } else if (job.status !== "cancelled") {
          setActiveSshJob(job);
        }
      }
    } catch (err) {
      if (requestRef.current === controller && !controller.signal.aborted) {
        setError(err instanceof Error ? err.message : t("添加 SSH 设备失败", "Failed to add SSH device"));
      }
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        if (!controller.signal.aborted) {
          setBusy(undefined);
        }
      }
    }
  };

  const cancelSshJob = async () => {
    if (!activeSshJob || cancellingSsh) return;
    setCancellingSsh(true);
    setError(undefined);
    try {
      const { job } = await deviceApi.cancelSshJob(activeSshJob.jobId);
      if (job.status === "cancelled") {
        setActiveSshJob(undefined);
        setCancellingSsh(false);
        void onRefresh();
      } else {
        setActiveSshJob(job);
      }
    } catch (err) {
      setCancellingSsh(false);
      setError(err instanceof Error ? err.message : t("取消安装失败", "Failed to cancel setup"));
    }
  };

  const copy = async (value: string) => {
    setError(undefined);
    try {
      await copyDeviceText(value);
      toast.success(t("已复制", "Copied"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("复制失败", "Failed to copy"));
    }
  };

  const changeTarget = (set: (value: string) => void, value: string) => {
    set(value);
    setError(undefined);
  };

  const offerInstalled = invitation ? !!invitation.joinInstruction : !!selectedAddress?.requirePinned;
  const format = platform === "kulo" && !offerInstalled ? "posix" : platform;
  const formatLabel = offerInstalled ? t("命令格式", "Command format") : t("目标系统", "Target system");
  const command = format === "kulo" ? invitation?.joinInstruction : format === "windows" ? invitation?.windowsCommand : invitation?.command;
  const waiting = !!targetId && !connected && !expired && !target?.error;
  const fieldsDisabled = !!busy || !!invitation || !!sshDeviceId;
  const expiryLabel = invitation ? new Date(invitation.expiresAt).toLocaleTimeString(getLanguage(), { hour: "2-digit", minute: "2-digit" }) : "";

  return (
    <Modal isOpen={open} onOpenChange={(next) => { if (!next) void close(); }}>
      <Modal.Backdrop isDismissable={!busy} isKeyboardDismissDisabled={!!busy}>
        <Modal.Container placement="center" size="lg" scroll="inside">
          <Modal.Dialog aria-label={t("添加设备", "Add device")} className="kulo-add-device-dialog">
            <Modal.Header className="kulo-add-device-header">
              <Modal.Heading>{t("添加设备", "Add device")}</Modal.Heading>
              <Modal.CloseTrigger aria-label={t("关闭添加设备", "Close add device")} className="kulo-add-device-close" isDisabled={!!busy} />
            </Modal.Header>
            <Modal.Body className="kulo-add-device-body">
              {connected ? (
                <Alert status="success"><Alert.Indicator /><Alert.Content><Alert.Title>{target.name} {t(" 已连接", " Connected")}</Alert.Title></Alert.Content></Alert>
              ) : (
                <Tabs className="kulo-add-device-tabs" selectedKey={mode} onSelectionChange={(key) => { setMode(String(key)); setError(undefined); }}>
                  <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0"><Tabs.List aria-label={t("设备接入方式", "Device connection method")} className="w-max">
                    <Tabs.Tab id="command" className="w-auto shrink-0 whitespace-nowrap" isDisabled={!!busy || sshJobRunning || !!sshDeviceId}>{t("运行命令", "Run command")}<Tabs.Indicator /></Tabs.Tab>
                    <Tabs.Tab id="mobile" className="w-auto shrink-0 whitespace-nowrap" isDisabled={!!busy || sshJobRunning || !!invitation || !!sshDeviceId}>{t("手机扫码", "Scan with phone")}<Tabs.Indicator /></Tabs.Tab>
                    {sshSupported && <Tabs.Tab id="ssh" className="w-auto shrink-0 whitespace-nowrap" isDisabled={!!busy || !!invitation}>{t("SSH 连接", "SSH connection")}<Tabs.Indicator /></Tabs.Tab>}
                  </Tabs.List></Tabs.ListContainer>
                  {(error || pollError) && <Alert status="danger" className="kulo-add-device-alert"><Alert.Indicator /><Alert.Content><Alert.Title>{error ?? pollError}</Alert.Title></Alert.Content>
                    {!error && <Button variant="tertiary" size="sm" onPress={() => void onRefresh()}>{t("刷新", "Refresh")}</Button>}
                  </Alert>}
                  <Tabs.Panel id="command" className="kulo-add-device-panel kulo-form-stack">
                    <div className="kulo-form-grid">
                      {!customAddress ? (
                        <Select className="kulo-form-field" variant="secondary" fullWidth value={addressValid ? hubUrl : null} placeholder={t("选择主机地址", "Select a host URL")} isDisabled={fieldsDisabled} onChange={(value) => {
                          if (value === "custom") { setCustomAddress(true); changeTarget(setHubUrl, ""); }
                          else if (value) changeTarget(setHubUrl, String(value));
                        }}>
                          <Label>{t("主机地址", "Host URL")}</Label>
                          <Select.Trigger><Select.Value className="kulo-add-device-address-value" /><Select.Indicator /></Select.Trigger>
                          <Select.Popover><ListBox aria-label={t("主机地址", "Host URL")}>
                            {addresses.map(({ url, label }) => <ListBox.Item key={url} id={url} textValue={label}>{label}<ListBox.ItemIndicator /></ListBox.Item>)}
                            <ListBox.Item id="custom" textValue={t("自定义地址", "Custom URL")}>{t("自定义地址", "Custom URL")}</ListBox.Item>
                          </ListBox></Select.Popover>
                        </Select>
                      ) : (
                        <TextField className="kulo-form-field" variant="secondary" fullWidth value={hubUrl} onChange={(value) => changeTarget(setHubUrl, value)} isDisabled={fieldsDisabled} isInvalid={!!hubUrl && !addressValid}>
                          <Label>{t("主机地址", "Host URL")}</Label><Input placeholder="http://192.168.1.10:7788" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
                          <FieldError>{t("请使用其他设备可访问的 HTTP 或 HTTPS 地址", "Use an HTTP or HTTPS URL reachable by other devices")}</FieldError>
                        </TextField>
                      )}
                      <Select className="kulo-form-field" variant="secondary" fullWidth value={format} isDisabled={!!busy} onChange={(value) => value && setPlatform(String(value))}>
                        <Label>{formatLabel}</Label><Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                        <Select.Popover><ListBox aria-label={formatLabel}>
                          <ListBox.Item id="posix" textValue="macOS / Linux">macOS / Linux<ListBox.ItemIndicator /></ListBox.Item>
                          <ListBox.Item id="windows" textValue="Windows PowerShell">Windows PowerShell<ListBox.ItemIndicator /></ListBox.Item>
                          {offerInstalled && <ListBox.Item id="kulo" textValue={t("已安装 Kulo", "Kulo installed")}>{t("已安装 Kulo", "Kulo installed")}<ListBox.ItemIndicator /></ListBox.Item>}
                        </ListBox></Select.Popover>
                      </Select>
                    </div>
                    <Disclosure className="kulo-add-device-options">
                      <Disclosure.Heading><Disclosure.Trigger className="kulo-add-device-options-trigger">{t("更多选项", "More options")}<Disclosure.Indicator /></Disclosure.Trigger></Disclosure.Heading>
                      <Disclosure.Content><Disclosure.Body className="kulo-form-stack kulo-add-device-option-fields">
                        <TextField className="kulo-form-field" variant="secondary" fullWidth value={name} onChange={(value) => changeTarget(setName, value)} isDisabled={fieldsDisabled} maxLength={100}>
                          <Label>{t("设备名称", "Device name")}</Label><Input placeholder={t("自动识别", "Detect automatically")} />
                        </TextField>
                      </Disclosure.Body></Disclosure.Content>
                    </Disclosure>
                    {invitation && <div className="kulo-add-device-command-box">
                      <div className="kulo-add-device-command-heading">
                        <span>{t("接入命令", "Connection command")}</span>
                        {!expired && <Button variant="ghost" size="sm" isPending={busy === "invite"} isDisabled={!!busy} onPress={() => void generate()}><KuloIcon name="refresh" size={14} />{t("重新生成", "Regenerate")}</Button>}
                      </div>
                      <pre className="kulo-add-device-command" tabIndex={0} aria-label={t("设备接入命令", "Device connection command")}>{command}</pre>
                    </div>}
                    {expired && <Alert status="warning"><Alert.Indicator /><Alert.Content><Alert.Title>{t("接入命令已过期", "Connection command expired")}</Alert.Title></Alert.Content></Alert>}
                    {waiting && !pollError && <div className="kulo-add-device-status" role="status"><span className="kulo-add-device-status-label"><Spinner size="sm" />{t("等待设备接入", "Waiting for device")}</span><span className="kulo-add-device-expiry">{t(`${expiryLabel} 前有效`, `Valid until ${expiryLabel}`)}</span></div>}
                  </Tabs.Panel>
                  <Tabs.Panel id="mobile" className="kulo-add-device-panel kulo-form-stack">
                    {open && mode === "mobile" && <MobilePairingPanel view={view} onInvitation={setMobileDeviceId} onRefresh={onRefresh} />}
                    {open && mode === "mobile" && mobilePushEnabled !== undefined && <div className="kulo-compact-fields">
                      <Switch className="w-full" isSelected={mobilePushEnabled} isDisabled={mobilePushBusy} onChange={(next) => void toggleMobilePush(next)}>
                        <Switch.Content className="kulo-compact-row kulo-compact-row--toggle">
                          <Label className="text-sm text-foreground">{t("启用离线推送", "Enable offline push")}</Label>
                          <Switch.Control><Switch.Thumb /></Switch.Control>
                        </Switch.Content>
                      </Switch>
                    </div>}
                  </Tabs.Panel>
                  {sshSupported && <Tabs.Panel id="ssh" className="kulo-add-device-panel kulo-form-stack">
                    {connectionsLoading && !connections ? (
                      <div className="kulo-add-device-status" role="status">
                        <span className="kulo-add-device-status-label"><Spinner size="sm" />{t("正在读取 SSH 凭据…", "Loading SSH credentials…")}</span>
                      </div>
                    ) : vaultUnavailable ? (
                      <Alert status="warning">
                        <Alert.Indicator />
                        <Alert.Content><Alert.Title>{t("本地凭据库不可用", "Local credential vault unavailable")}</Alert.Title></Alert.Content>
                      </Alert>
                    ) : sshState.eligible.length > 0 ? (
                      <form id="kulo-device-ssh" className="kulo-form-stack" onSubmit={(event) => { event.preventDefault(); void addSsh(); }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
                        }}>
                        <Select
                          className="kulo-form-field"
                          variant="secondary"
                          fullWidth
                          isRequired
                          value={selectedConnectionId || null}
                          disabledKeys={sshState.disabledKeys}
                          isDisabled={!!busy || sshJobRunning || !!sshDeviceId}
                          onChange={(value) => { setSelectedConnectionId(value ? String(value) : ""); setError(undefined); }}
                        >
                          <Label>{t("SSH 凭据", "SSH credential")}</Label>
                          <Select.Trigger>
                            <Select.Value className="kulo-add-device-address-value">
                              {() => selectedSsh ? formatSshLabel(selectedSsh) : t("选择已验证的 SSH 凭据", "Select a verified SSH credential")}
                            </Select.Value>
                            <Select.Indicator />
                          </Select.Trigger>
                          <Select.Popover>
                            <ListBox aria-label={t("SSH 凭据", "SSH credential")}>
                              {sshState.all.map((item) => {
                                const endpoint = formatSshEndpoint(item);
                                const tag = sshDisabledTag(item, boundSshIds);
                                return (
                                  <ListBox.Item key={item.id} id={item.id} textValue={formatSshLabel(item)}>
                                    <div className="kulo-add-device-ssh-option">
                                      <span className="kulo-add-device-ssh-option-name">{item.name}</span>
                                      {(endpoint || tag) && (
                                        <span className="kulo-add-device-ssh-option-meta">
                                          {endpoint}{endpoint && tag ? " · " : ""}{tag ?? ""}
                                        </span>
                                      )}
                                    </div>
                                    <ListBox.ItemIndicator />
                                  </ListBox.Item>
                                );
                              })}
                            </ListBox>
                          </Select.Popover>
                        </Select>
                        {onOpenSshCredentials && !sshDeviceId && (
                          <div className="kulo-add-device-ssh-links">
                            <Button size="sm" variant="ghost" isDisabled={!!busy || sshJobRunning} onPress={() => void openSshCredentials("create")}>
                              <KuloIcon name="add" size={14} />
                              {t("添加 SSH 凭据", "Add SSH credential")}
                            </Button>
                            {sshState.unverifiedCount > 0 && (
                              <Button size="sm" variant="ghost" isDisabled={!!busy || sshJobRunning} onPress={() => void openSshCredentials("verify")}>
                                {t("前往验证", "Verify credentials")}
                              </Button>
                            )}
                          </div>
                        )}
                        <Disclosure className="kulo-add-device-options">
                          <Disclosure.Heading><Disclosure.Trigger className="kulo-add-device-options-trigger">{t("更多选项", "More options")}<Disclosure.Indicator /></Disclosure.Trigger></Disclosure.Heading>
                          <Disclosure.Content><Disclosure.Body className="kulo-form-stack kulo-add-device-option-fields">
                            <TextField className="kulo-form-field" variant="secondary" fullWidth value={rootDir} onChange={(value) => changeTarget(setRootDir, value)} isDisabled={!!busy || sshJobRunning || !!sshDeviceId}>
                              <Label>{t("工作目录", "Working directory")}</Label><Input placeholder={t("使用默认目录", "Use default directory")} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
                            </TextField>
                            <TextField className="kulo-form-field" variant="secondary" fullWidth value={name} onChange={(value) => changeTarget(setName, value)} isDisabled={!!busy || sshJobRunning || !!sshDeviceId} maxLength={100}>
                              <Label>{t("设备名称", "Device name")}</Label><Input placeholder={selectedSsh?.name ?? t("自动识别", "Detect automatically")} />
                            </TextField>
                          </Disclosure.Body></Disclosure.Content>
                        </Disclosure>
                      </form>
                    ) : (
                      <div className="kulo-add-device-ssh-empty">
                        <span className="kulo-add-device-ssh-empty-title">
                          {sshState.all.length === 0
                            ? t("尚未添加 SSH 凭据", "No SSH credentials added")
                            : sshState.unverifiedCount > 0
                              ? t("暂无已验证的 SSH 凭据", "No verified SSH credentials")
                              : t("已有 SSH 凭据均已接入", "All SSH credentials are already added")}
                        </span>
                        {onOpenSshCredentials && (
                          <div className="kulo-add-device-ssh-empty-actions">
                            {sshState.unverifiedCount > 0 && (
                              <Button size="sm" variant="secondary" isDisabled={!!busy} onPress={() => void openSshCredentials("verify")}>
                                {t("前往验证", "Verify credentials")}
                              </Button>
                            )}
                            <Button size="sm" variant="secondary" isDisabled={!!busy} onPress={() => void openSshCredentials("create")}>
                              <KuloIcon name="add" size={14} />
                              {t("添加 SSH 凭据", "Add SSH credential")}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                    {sshJobRunning && activeSshJob && (
                      <div className="kulo-add-device-status" role="status">
                        <span className="kulo-add-device-status-label">
                          <Spinner size="sm" />
                          {activeSshJob.status === "cancelling"
                            ? t("正在取消安装…", "Cancelling setup…")
                            : sshOnboardingStageLabel(sshProgress?.stage)}
                        </span>
                        <div className="flex items-center gap-2">
                          <span className="kulo-add-device-expiry" aria-hidden="true">
                            {formatOnboardingElapsed(now - (sshProgress?.startedAt ?? now))}
                          </span>
                          <Button
                            size="sm"
                            variant="ghost"
                            isPending={cancellingSsh || activeSshJob.status === "cancelling"}
                            isDisabled={cancellingSsh || activeSshJob.status === "cancelling"}
                            onPress={() => void cancelSshJob()}
                          >
                            {t("取消安装", "Cancel")}
                          </Button>
                        </div>
                      </div>
                    )}
                    {waiting && !pollError && <div className="kulo-add-device-status" role="status"><span className="kulo-add-device-status-label"><Spinner size="sm" />{t("等待设备上线", "Waiting for device to come online")}</span></div>}
                  </Tabs.Panel>}
                  {target?.error && <Alert status="danger" className="kulo-add-device-alert"><Alert.Indicator /><Alert.Content><Alert.Title>{target.error}</Alert.Title></Alert.Content></Alert>}
                </Tabs>
              )}
            </Modal.Body>
            <Modal.Footer className="kulo-add-device-footer">
              <Button variant={connected ? "primary" : "tertiary"} isDisabled={!!busy} onPress={() => void close()}>
                {connected ? t("完成", "Done") : sshJobRunning ? t("后台继续", "Continue in background") : t("取消", "Cancel")}
              </Button>
              {!connected && mode === "command" && (invitation && !expired ? <>
                <Button variant="secondary" isDisabled={!!busy} onPress={() => void copy(invitation.agentInstructions)}>{t("复制给 Agent", "Copy for agent")}</Button>
                <Button variant="primary" isDisabled={!!busy} onPress={() => command && void copy(command)}><KuloIcon name="copy" size={16} />{t("复制命令", "Copy command")}</Button>
              </> : <Button variant="primary" isPending={busy === "invite"} isDisabled={!!busy || !addressValid} onPress={() => void generate()}>{expired ? t("重新生成", "Regenerate") : t("生成接入命令", "Generate connection command")}</Button>)}
              {!connected && sshSupported && mode === "ssh" && !sshDeviceId && sshState.eligible.length > 0 && (
                <Button type="submit" form="kulo-device-ssh" variant="primary" isPending={busy === "ssh-start" || sshJobRunning} isDisabled={!!busy || sshJobRunning || !selectedSsh}>
                  {t("添加设备", "Add device")}
                </Button>
              )}
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
