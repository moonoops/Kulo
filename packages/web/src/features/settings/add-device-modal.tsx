import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Spinner, Tabs, toast } from "@heroui/react";
import { parseStandaloneDeviceInvitation } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { AppModal, FoldSection, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId, usePolling } from "../../lib/async-hooks";
import { AddDeviceSshPanel, formatOnboardingElapsed, sshOnboardingStageLabel, type LocalSshTrustPrompt } from "./add-device-ssh-panel";
import { classifySshCredentialsForDevice, credHostKey, hubSshSource, initialSshPicker, localHostKey, useAddDeviceSsh, type SshPickerState } from "./use-add-device-ssh";
import { MobilePairingCloudToggles } from "./apns-push-section";
import { buildDeviceSshAddRequest, deviceApi, deviceInvitationAddresses, errText, isIgnorableCancel, shareableInvitationOrigin, validUntil } from "./device-api";
import { copyDeviceText } from "./device-clipboard";
import { MobilePairingPanel } from "./mobile-pairing-panel";
import { TabStrip } from "./model-selection-fields";
import type { SshCredentialPrefill } from "./settings-assistant-actions";
import { actionBtn } from "./settings-shared-utils";

export { classifySshCredentialsForDevice, formatOnboardingElapsed, sshOnboardingStageLabel };

const isJobActive = (j?: P.DeviceSshOnboardingJob) => Boolean(j && (j.status === "running" || j.status === "cancelling"));
const statusRow = (label: string, right?: ReactNode) => (
  <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted" role="status">
    <span className="inline-flex items-center gap-2"><Spinner size="sm" />{label}</span>{right}
  </div>
);

type ModalState = {
  mode?: string; platform?: string; hubUrl: string; customAddr: boolean; name: string; picker: SshPickerState; rootDir: string;
  cancelling: boolean; p2pRev: number; inv?: P.DeviceInvitation & { hubUrl: string }; sshDevId?: string;
  job?: P.DeviceSshOnboardingJob; mobileDevId?: string; busy?: string; error?: string;
  trustPrompt?: LocalSshTrustPrompt; authFallbackHost?: P.LocalSshConfigHost;
};
const initState = (view: P.DeviceInterconnectionView, hubUrl = ""): ModalState => ({
  hubUrl, customAddr: !hubUrl, name: "", picker: initialSshPicker(view), rootDir: "",
  cancelling: false, p2pRev: 0,
});
const PANEL_CLS = "m-0 pt-4 kulo-form-stack";
const PRE_CLS = [
  "scrollbar m-0 max-h-[180px] overflow-auto p-4 font-mono text-xs text-foreground",
  "whitespace-pre-wrap break-words focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[-3px]",
].join(" ");

export function AddDeviceModal({
  open, reconnectSsh, view, pollError, connections, connectionsLoading = false, connectionsError, onConnectionsRefresh, verifiedHubCredential,
  onOpenSshCredentials, onMobilePushSaved, onClose, onRefresh,
}: {
  open: boolean; reconnectSsh?: boolean; view: P.DeviceInterconnectionView; pollError?: string; connections?: P.ConnectionWorkspaceSnapshot | null;
  verifiedHubCredential?: P.ConnectionRecordView; connectionsError?: string | null; onConnectionsRefresh?: () => void;
  connectionsLoading?: boolean; onOpenSshCredentials?: (a: "create" | "verify", prefill?: SshCredentialPrefill) => void;
  onMobilePushSaved?: () => void; onClose: () => void; onRefresh: () => Promise<void>;
}) {
  useI18n();
  const [s, setS] = useState<ModalState>(() => initState(view));
  const [now, setNow] = useState(Date.now());
  const r = useRef({
    inv: undefined as P.DeviceInvitation | undefined,
    pinned: undefined as string | undefined,
    req: null as AbortController | null,
    jobsReq: null as AbortController | null,
    poll: null as AbortController | null,
    autoTriedUrl: undefined as string | undefined,
  }).current;
  const patch = (next: Partial<ModalState>) => setS((c) => ({ ...c, ...next }));

  const sshSupported = view.sshSupported !== false;
  const tab = s.mode ?? (reconnectSsh ? "ssh" : "mobile");
  const mode = !sshSupported && tab === "ssh" ? "mobile" : tab;
  const jobRunning = isJobActive(s.job);
  const addresses = deviceInvitationAddresses(view);
  const targetId = mode === "command" ? s.inv?.deviceId : mode === "mobile" ? s.mobileDevId : s.sshDevId;
  const target = view.devices.find((d) => d.id === targetId);
  const connected = target?.status === "online";
  const expired = Boolean(s.inv) && now >= s.inv!.expiresAt && !connected;
  const trimmedUrl = s.hubUrl.trim();
  const origin = shareableInvitationOrigin(trimmedUrl);
  const selectedAddr = s.customAddr && origin?.startsWith("http:") ? undefined : addresses.find((a) => a.url === origin);
  const addrValid = s.customAddr ? Boolean(origin) : Boolean(selectedAddr);

  const picker = useAddDeviceSsh(view, open && mode === "ssh", s.picker, connections?.connections);
  const hasEligibleSsh = Boolean(picker.selectedHost || (picker.selectedCred && connections?.vault.available));
  useEffect(() => {
    // Pin the first suggestion. A later refresh must not silently choose another host.
    if (!picker.selectedKey || s.picker.key !== undefined) return;
    setS(current => current.picker === s.picker
      ? { ...current, picker: { ...s.picker, key: picker.selectedKey } } : current);
  }, [picker.selectedKey, s.picker]);
  const refreshSsh = () => {
    patch({ error: undefined, authFallbackHost: undefined });
    if (picker.enabled) void picker.reload();
    if (picker.showCredentials) onConnectionsRefresh?.();
    if (!picker.source?.online) void onRefresh();
  };
  const changePicker = (next: SshPickerState) => {
    r.jobsReq?.abort();
    patch({ picker: next, error: undefined, authFallbackHost: undefined, trustPrompt: undefined });
  };

  if (open && selectedAddr?.requirePinned) r.pinned = origin;
  else if (!open || r.pinned !== origin) r.pinned = undefined;

  const sshFailMsg = t("添加 SSH 设备失败", "Failed to add SSH device");
  const promptHostTrust = async (alias: string, sshSourceDeviceId?: string) => {
    patch({ busy: "ssh-scan", error: undefined, trustPrompt: undefined, authFallbackHost: undefined });
    const ctrl = (r.req = new AbortController());
    try {
      const scan = await deviceApi.scanLocalSshHost({ alias, sshSourceDeviceId }, ctrl.signal);
      if (r.req === ctrl && !ctrl.signal.aborted) patch({ trustPrompt: { ...scan, sshSourceDeviceId } });
    } catch (e) {
      if (r.req === ctrl && !ctrl.signal.aborted) patch({ error: errText(e, t("未能读取服务器指纹", "Failed to scan server fingerprint")) });
    } finally {
      if (r.req === ctrl) {
        r.req = null;
        if (!ctrl.signal.aborted) patch({ busy: undefined });
      }
    }
  };

  const applyJob = (job: P.DeviceSshOnboardingJob, refreshOnEnd = true) => {
    if (job.sshSourceDeviceId !== picker.sshSourceDeviceId) {
      return patch({ job: undefined, cancelling: false, error: t("SSH 凭据来源已变更，请重新选择。", "SSH source changed. Select it again.") });
    }
    if (isJobActive(job)) return patch({ job, cancelling: false, error: undefined });
    if (job.status === "failed" && job.sshConfigHost && job.errorCode === "connection_host_untrusted") {
      patch({ job: undefined, cancelling: false, error: undefined });
      void promptHostTrust(job.sshConfigHost, job.sshSourceDeviceId);
      return;
    }
    const authHost = job.status === "failed" && job.sshConfigHost && job.errorCode === "connection_auth_failed"
      ? picker.local.all.find((h) => h.alias === job.sshConfigHost) : undefined;
    patch({
      job: undefined, cancelling: false, authFallbackHost: authHost, error: undefined,
      ...(job.status === "succeeded" && { sshDevId: job.deviceId ?? job.device?.id }),
      ...(job.status === "failed" && { error: job.error ?? sshFailMsg }),
    });
    if (refreshOnEnd || job.status === "succeeded") return onRefresh();
  };

  useEffect(() => {
    if (!open) {
      setS(initState(view));
      return;
    }
    r.autoTriedUrl = undefined;
    const initial = initState(view, addresses[0]?.url ?? "");
    // A command-paired computer has no known SSH binding. Don't suggest a different machine.
    if (reconnectSsh) initial.picker.key = "";
    setS(initial);
    setNow(Date.now());
    if (!sshSupported || view.canManageHub === false) return;
    const ctrl = (r.jobsReq = new AbortController());
    void deviceApi.listSshJobs(ctrl.signal).then(({ jobs }) => {
      const run = !ctrl.signal.aborted && jobs.find(isJobActive);
      if (run) {
        const key = run.connectionId ? credHostKey(run.connectionId) : run.sshConfigHost ? localHostKey(run.sshConfigHost) : "";
        patch({
          job: run, picker: { key, sourceId: run.sshSourceDeviceId ?? hubSshSource(view), query: "" },
          mode: "ssh", name: run.name ?? "", rootDir: run.rootDir ?? "",
        });
      }
    }, (err: unknown) => {
      if (!ctrl.signal.aborted && !(err instanceof KuloApiError && (err.status === 403 || err.status === 404))) {
        console.warn("[AddDeviceModal] failed to inspect active SSH jobs:", err);
      }
    });
    return () => {
      ctrl.abort();
      r.poll?.abort();
      r.req?.abort();
    };
  }, [open, reconnectSsh]);

  useEffect(() => {
    if (!open || !verifiedHubCredential) return;
    changePicker({ sourceId: hubSshSource(view), key: credHostKey(verifiedHubCredential.id), query: "" });
  }, [open, verifiedHubCredential]);

  usePolling(() => setNow(Date.now()), 1_000, { enabled: open && (Boolean(s.inv && !connected) || jobRunning), pauseWhenHidden: false });
  usePolling(async () => {
    if (!s.job || s.cancelling) return;
    const ctrl = (r.poll = new AbortController());
    try {
      const { job } = await deviceApi.getSshJob(s.job.jobId, ctrl.signal);
      if (!ctrl.signal.aborted) void applyJob(job);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      if (err instanceof KuloApiError && err.status === 404) {
        patch({ job: undefined, cancelling: false });
        void onRefresh();
      } else patch({ error: errText(err, t("未能读取连接进度，正在重试…", "Could not load progress. Retrying…")) });
    }
  }, 1_200, { enabled: open && jobRunning, pauseWhenHidden: false });

  const revokeInvite = async (quiet = false) => {
    const cur = r.inv;
    if (!cur) return;
    if (quiet) r.inv = undefined;
    try { await deviceApi.cancelInvite(cur.id); }
    catch (err) {
      if (isIgnorableCancel(err)) return;
      if (quiet) toast.danger(errText(err, t("取消配对失败", "Failed to cancel pairing")));
      else throw err;
    }
    if (r.inv?.id === cur.id) r.inv = undefined;
  };
  useEffect(() => () => {
    r.req?.abort();
    void revokeInvite(true);
  }, []);

  const close = async () => {
    if (s.busy || s.trustPrompt?.trusting) return;
    patch({ busy: "close" });
    await revokeInvite(true);
    r.req?.abort();
    r.req = null;
    r.jobsReq?.abort();
    r.poll?.abort();
    patch({ busy: undefined });
    onClose();
    void onRefresh();
  };
  const runReq = async (key: string, fb: string, work: (ctrl: AbortController) => Promise<void>) => {
    if (s.busy) return;
    patch({ busy: key, error: undefined });
    const ctrl = (r.req = new AbortController());
    try { await work(ctrl); }
    catch (e) { if (r.req === ctrl && !ctrl.signal.aborted) patch({ error: errText(e, fb) }); }
    finally {
      if (r.req === ctrl) {
        r.req = null;
        if (!ctrl.signal.aborted) patch({ busy: undefined });
      }
    }
  };
  const generate = () => {
    if (s.busy) return;
    if (!addrValid) return patch({ error: t("请选择或输入其他设备可访问的 HTTP 或 HTTPS 地址。", "Select or enter an HTTP or HTTPS URL reachable by other devices.") });
    const pin = selectedAddr?.requirePinned || (origin !== undefined && r.pinned === origin);
    r.autoTriedUrl = trimmedUrl;
    void runReq("invite", t("生成接入命令失败", "Failed to generate connection command"), async (ctrl) => {
      await revokeInvite();
      patch({ inv: undefined });
      const next = await deviceApi.invite(trimmedUrl, s.name.trim() || undefined, ctrl.signal, pin ? { requirePinned: true } : undefined);
      if (ctrl.signal.aborted) return;
      r.inv = next;
      const parsed = next.joinInstruction ? parseStandaloneDeviceInvitation(next.joinInstruction) : undefined;
      if (pin && !parsed?.spkiSHA256) {
        await revokeInvite();
        throw new Error(t("接入命令缺少主机公钥指纹，请更新主机后重新生成。", "The invitation lacks a host key fingerprint. Update the host and generate a new invitation."));
      }
      patch({ inv: { ...next, hubUrl: parsed?.hubUrl ?? trimmedUrl } });
      setNow(Date.now());
      await onRefresh();
    });
  };

  useEffect(() => {
    if (!open || mode !== "command" || s.customAddr || !addrValid || s.inv || s.busy || s.error) return;
    if (r.autoTriedUrl === trimmedUrl) return;
    generate();
  }, [open, mode, s.customAddr, addrValid, trimmedUrl, s.inv, s.busy, s.error]);

  const startSshTarget = (targetSel: P.DeviceSshAddRequest) => {
    r.jobsReq?.abort();
    setNow(Date.now());
    patch({ authFallbackHost: undefined, trustPrompt: undefined });
    void runReq("ssh-start", sshFailMsg, async (ctrl) => {
      const req = buildDeviceSshAddRequest({ ...targetSel, name: s.name, rootDir: s.rootDir });
      const { job } = await deviceApi.startSshJob({ ...req, commandId: generateClientId("web") }, ctrl.signal);
      if (r.req === ctrl && !ctrl.signal.aborted) await applyJob(job, false);
    });
  };
  const addSsh = () => {
    if (jobRunning || !hasEligibleSsh || s.sshDevId || s.busy) return;
    startSshTarget(picker.selectedHost
      ? { sshConfigHost: picker.selectedHost.alias, sshSourceDeviceId: picker.sshSourceDeviceId }
      : { connectionId: picker.selectedCred!.id });
  };
  const trustAndRetry = async () => {
    const tp = s.trustPrompt;
    if (!tp || tp.trusting || tp.sshSourceDeviceId !== picker.sshSourceDeviceId || !picker.enabled || picker.error) return;
    const ctrl = (r.req = new AbortController());
    patch({ trustPrompt: { ...tp, trusting: true }, error: undefined });
    try {
      await deviceApi.trustLocalSshHost({ alias: tp.alias, fingerprint: tp.fingerprint, sshSourceDeviceId: tp.sshSourceDeviceId }, ctrl.signal);
      if (ctrl.signal.aborted) return;
      patch({ trustPrompt: undefined });
      startSshTarget({ sshConfigHost: tp.alias, sshSourceDeviceId: tp.sshSourceDeviceId });
    } catch (e) {
      if (!ctrl.signal.aborted) patch({ trustPrompt: { ...tp, trusting: false }, error: errText(e, t("信任服务器指纹失败", "Failed to trust server fingerprint")) });
    }
  };
  const cancelJob = async () => {
    if (!s.job || s.cancelling || s.job.status === "cancelling") return;
    r.poll?.abort();
    const ctrl = (r.poll = new AbortController());
    patch({ cancelling: true, error: undefined });
    try {
      const { job } = await deviceApi.cancelSshJob(s.job.jobId, ctrl.signal);
      if (!ctrl.signal.aborted) void applyJob(job);
    } catch (e) {
      if (!ctrl.signal.aborted) patch({ cancelling: false, error: errText(e, t("取消安装失败", "Failed to cancel setup")) });
    }
  };
  const copy = (value: string) => {
    patch({ error: undefined });
    void copyDeviceText(value).then(() => toast.success(t("已复制", "Copied")), (e) => patch({ error: errText(e, t("复制失败", "Failed to copy")) }));
  };
  const switchTab = (next: string) => {
    if (next === mode) return;
    if (mode === "command" && r.inv && !connected) {
      r.autoTriedUrl = undefined;
      void revokeInvite(true);
    }
    patch({ mode: next, inv: mode === "command" ? undefined : s.inv, error: undefined, trustPrompt: undefined, authFallbackHost: undefined });
  };

  const busy = Boolean(s.busy || s.trustPrompt?.trusting), offerPin = s.inv ? Boolean(s.inv.joinInstruction) : Boolean(selectedAddr?.requirePinned);
  const preferred = s.platform ?? (selectedAddr?.lan ? "kulo" : "posix");
  const format = preferred === "kulo" && !offerPin ? "posix" : preferred;
  const command = format === "kulo" ? s.inv?.joinInstruction : format === "windows" ? s.inv?.windowsCommand : s.inv?.command;
  const waiting = Boolean(targetId) && !connected && !expired && !target?.error;
  const sshLocked = busy || jobRunning || Boolean(s.sshDevId);
  const sshCancelling = s.cancelling || s.job?.status === "cancelling";
  const formatOpts = [
    { value: "posix", label: "macOS / Linux" },
    { value: "windows", label: "Windows PowerShell" },
    ...(offerPin ? [{ value: "kulo", label: t("已安装 Kulo", "Kulo installed") }] : []),
  ];
  const openCredentials = onOpenSshCredentials
    ? (action: "create" | "verify", prefill?: SshCredentialPrefill) => {
      if (sshLocked || !picker.allowed) return;
      r.jobsReq?.abort();
      onOpenSshCredentials(action, prefill);
    }
    : undefined;
  const tabs = [
    { id: "mobile", label: t("手机扫码", "Scan with phone"), disabled: sshLocked },
    ...(sshSupported ? [{ id: "ssh", label: t("SSH 连接", "SSH connection"), disabled: busy }] : []),
    { id: "command", label: t("运行命令", "Run command"), disabled: sshLocked },
  ];
  const badUrl = Boolean(s.hubUrl) && !addrValid;
  const errAlert = (title: ReactNode, action?: ReactNode) => <StatusAlert status="danger" className="mt-4 break-words" title={title} action={action} />;
  const urlSelect = !s.customAddr ? (
    <SelectField
      label={t("主机地址", "Host URL")} value={addrValid ? s.hubUrl : null} placeholder={t("选择主机地址", "Select a host URL")} isDisabled={busy}
      options={[...addresses.map(({ url, label }) => ({ value: url, label })), { value: "custom", label: t("自定义地址", "Custom URL") }]}
      onChange={(v) => {
        if (v === "custom") {
          r.autoTriedUrl = undefined;
          void revokeInvite(true);
          patch({ customAddr: true, hubUrl: "", inv: undefined, error: undefined });
        } else {
          r.autoTriedUrl = undefined;
          patch({ hubUrl: v, inv: undefined, error: undefined });
        }
      }}
    />
  ) : (
    <FormField
      label={t("主机地址", "Host URL")} value={s.hubUrl} isDisabled={busy}
      isInvalid={badUrl} placeholder="http://192.168.1.10:7788" spellCheck={false}
      errorMessage={badUrl ? t("请使用其他设备可访问的 HTTP 或 HTTPS 地址", "Use an HTTP or HTTPS URL reachable by other devices") : undefined}
      onChange={(v) => patch({ hubUrl: v, error: undefined })}
    />
  );

  return (
    <AppModal
      open={open} onClose={() => void close()} busy={busy} size="lg" title={t("添加设备", "Add device")}
      closeLabel={t("关闭添加设备", "Close add device")} dialogClassName="w-full max-w-[560px] max-[480px]:p-4"
      bodyClassName="text-foreground" footerClassName="flex flex-wrap items-center justify-end gap-2 pt-1"
      footer={
        <>
          <Button variant={connected ? "primary" : "tertiary"} isDisabled={busy} onPress={() => void close()}>
            {connected ? t("完成", "Done") : jobRunning ? t("后台继续", "Continue in background") : t("取消", "Cancel")}
          </Button>
          {!connected && mode === "command" && (s.inv && !expired ? (
            <>
              <Button variant="secondary" isDisabled={busy} onPress={() => copy(s.inv!.agentInstructions)}>{t("复制给 Agent", "Copy for agent")}</Button>
              <Button variant="primary" isDisabled={busy} onPress={() => command && copy(command)}><KuloIcon name="copy" size={16} />{t("复制命令", "Copy command")}</Button>
            </>
          ) : (
            <Button variant="primary" isPending={s.busy === "invite"} isDisabled={busy || !addrValid} onPress={() => generate()}>
              {expired ? t("重新生成", "Regenerate") : t("生成接入命令", "Generate connection command")}
            </Button>
          ))}
          {!connected && sshSupported && mode === "ssh" && !s.sshDevId && !s.trustPrompt && (
            <Button type="submit" form="kulo-device-ssh" variant="primary" isPending={s.busy === "ssh-start" || jobRunning} isDisabled={busy || jobRunning || !hasEligibleSsh}>
              {t("添加设备", "Add device")}
            </Button>
          )}
        </>
      }
    >
      {connected ? <StatusAlert status="success" title={`${target?.name ?? ""} ${t(" 已连接", " Connected")}`} /> : (
        <TabStrip
          rootClass="w-full min-w-0 gap-0" ariaLabel={t("设备接入方式", "Device connection method")}
          selectedKey={mode} items={tabs} onChange={switchTab}
          beforePanels={(s.error || pollError) && errAlert(
            s.error ?? pollError,
            !s.error && <Button variant="tertiary" size="sm" onPress={() => void onRefresh()}>{t("刷新", "Refresh")}</Button>,
          )}
        >
          <Tabs.Panel id="mobile" className={PANEL_CLS}>
            {open && mode === "mobile" && (
              <MobilePairingPanel view={view} onInvitation={(mobileDevId) => patch({ mobileDevId })} onRefresh={onRefresh} refreshTrigger={s.p2pRev} />
            )}
            <MobilePairingCloudToggles
              open={open} active={mode === "mobile"} scopeKey={`${view.hubId}/${view.currentDeviceId}`} onMobilePushSaved={onMobilePushSaved}
              onCloudP2pSaved={() => {
                setS((c) => ({ ...c, p2pRev: c.p2pRev + 1 }));
                onMobilePushSaved?.();
              }}
            />
          </Tabs.Panel>

          {sshSupported && (
            <Tabs.Panel id="ssh" className={PANEL_CLS}>
              <AddDeviceSshPanel
                picker={picker} onRefreshLocal={refreshSsh} connectionsError={connectionsError}
                connectionsLoading={connectionsLoading} vaultUnavailable={connections?.vault.available === false}
                onSourceChange={sourceId => {
                  changePicker({ sourceId, key: "", query: "" });
                  patch({ name: "", rootDir: "" });
                }}
                onQueryChange={query => changePicker(picker.withQuery(query))}
                onSelectKey={key => changePicker({ ...s.picker, key })}
                name={s.name} rootDir={s.rootDir} onChangeField={(k, v) => patch({ [k]: v, error: undefined })}
                locked={sshLocked} busy={busy} jobRunning={jobRunning} job={s.job} now={now}
                cancelling={sshCancelling} onCancelJob={() => void cancelJob()} waiting={waiting} pollError={pollError}
                sshDevId={s.sshDevId} trustPrompt={s.trustPrompt}
                onTrustAndRetry={() => void trustAndRetry()} onDismissTrust={() => patch({ trustPrompt: undefined })}
                authFallbackHost={s.authFallbackHost} onOpenCredentials={openCredentials} onSubmit={addSsh}
              />
            </Tabs.Panel>
          )}

          <Tabs.Panel id="command" className={PANEL_CLS}>
            {s.customAddr ? (
              <div className="kulo-form-grid">
                {urlSelect}
                <SelectField
                  label={offerPin ? t("命令格式", "Command format") : t("目标系统", "Target system")}
                  value={format} isDisabled={busy} options={formatOpts} onChange={(platform) => patch({ platform })}
                />
              </div>
            ) : (
              <SelectField
                label={offerPin ? t("命令格式", "Command format") : t("目标系统", "Target system")}
                value={format} isDisabled={busy} options={formatOpts} onChange={(platform) => patch({ platform })}
              />
            )}
            {s.busy === "invite" && !s.inv && statusRow(t("正在生成接入命令…", "Generating connection command…"))}
            {s.inv && (
              <div className="min-w-0 overflow-hidden rounded-[14px] border border-border bg-surface-secondary">
                <div className="flex min-h-11 items-center justify-between gap-3 border-b border-separator py-1 pr-2 pl-4 text-xs text-muted">
                  <span className="truncate">{s.inv.hubUrl}</span>
                  {!expired && actionBtn(<><KuloIcon name="refresh" size={14} />{t("重新生成", "Regenerate")}</>, () => generate(), { isDisabled: busy, isPending: s.busy === "invite" })}
                </div>
                <pre className={PRE_CLS} tabIndex={0} aria-label={t("设备接入命令", "Device connection command")}>{command}</pre>
              </div>
            )}
            {expired && <StatusAlert status="warning" title={t("接入命令已过期", "Connection command expired")} />}
            {waiting && !pollError && statusRow(t("等待设备接入", "Waiting for device"), s.inv && <span className="text-xs tabular-nums">{validUntil(s.inv.expiresAt)}</span>)}
            <FoldSection title={t("更多选项", "More options")}>
              {!s.customAddr && urlSelect}
              <FormField
                label={t("设备名称", "Device name")} value={s.name} isDisabled={busy} maxLength={100}
                placeholder={t("自动识别", "Detect automatically")} onChange={(v) => patch({ name: v, error: undefined })}
              />
            </FoldSection>
          </Tabs.Panel>
          {target?.error && errAlert(target.error)}
        </TabStrip>
      )}
    </AppModal>
  );
}
