import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Spinner, Tabs, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { AppModal, FoldSection, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId, usePolling } from "../../lib/async-hooks";
import {
  AddDeviceSshPanel, classifyLocalSshHostsForDevice, classifySshCredentialsForDevice,
  credHostKey, formatOnboardingElapsed, localHostKey, sshOnboardingStageLabel,
  type LocalSshTrustPrompt,
} from "./add-device-ssh-panel";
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
  mode: string; platform: string; hubUrl: string; customAddr: boolean; name: string; sshKey: string; rootDir: string;
  cancelling: boolean; p2pRev: number; inv?: P.DeviceInvitation; sshDevId?: string;
  job?: P.DeviceSshOnboardingJob; mobileDevId?: string; busy?: string; error?: string;
  localHosts: P.LocalSshConfigHost[]; localLoading: boolean; localLoaded: boolean; localError?: string;
  trustPrompt?: LocalSshTrustPrompt; authFallbackHost?: P.LocalSshConfigHost;
};
const initState = (hubUrl = "", sshKey = ""): ModalState => ({
  mode: "mobile", platform: "posix", hubUrl, customAddr: !hubUrl, name: "", sshKey, rootDir: "",
  cancelling: false, p2pRev: 0, localHosts: [], localLoading: false, localLoaded: false,
});
const PANEL_CLS = "m-0 pt-4 kulo-form-stack";
const PRE_CLS = [
  "scrollbar m-0 max-h-[180px] overflow-auto p-4 font-mono text-xs text-foreground",
  "whitespace-pre-wrap break-words focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[-3px]",
].join(" ");

export function AddDeviceModal({
  open, view, pollError, connections, connectionsLoading = false, onOpenSshCredentials, onMobilePushSaved, onClose, onRefresh,
}: {
  open: boolean; view: P.DeviceInterconnectionView; pollError?: string; connections?: P.ConnectionWorkspaceSnapshot | null;
  connectionsLoading?: boolean; onOpenSshCredentials?: (a: "create" | "verify", prefill?: SshCredentialPrefill) => void;
  onMobilePushSaved?: () => void; onClose: () => void; onRefresh: () => Promise<void>;
}) {
  useI18n();
  const [s, setS] = useState<ModalState>(() => initState());
  const [now, setNow] = useState(Date.now());
  const r = useRef({
    inv: undefined as P.DeviceInvitation | undefined,
    pinned: undefined as string | undefined,
    req: null as AbortController | null,
    localReq: null as AbortController | null,
    autoTriedUrl: undefined as string | undefined,
  }).current;
  const patch = (next: Partial<ModalState>) => setS((c) => ({ ...c, ...next }));

  const sshSupported = view.sshSupported !== false;
  const mode = !sshSupported && s.mode === "ssh" ? "mobile" : s.mode;
  const jobRunning = isJobActive(s.job);
  const addresses = deviceInvitationAddresses(view);
  const targetId = mode === "command" ? s.inv?.deviceId : mode === "mobile" ? s.mobileDevId : s.sshDevId;
  const target = view.devices.find((d) => d.id === targetId);
  const connected = target?.status === "online";
  const expired = Boolean(s.inv) && now >= s.inv!.expiresAt && !connected;
  const trimmedUrl = s.hubUrl.trim();
  const origin = shareableInvitationOrigin(trimmedUrl);
  const selectedAddr = addresses.find((a) => a.url === origin);
  const addrValid = s.customAddr ? Boolean(origin) : Boolean(selectedAddr);

  const boundCredIds = useMemo(() => new Set(view.devices.map((d) => d.sshConnectionId).filter((id): id is string => Boolean(id))), [view.devices]);
  const boundAliases = useMemo(() => new Set(view.devices.map((d) => d.sshConfigHost).filter((a): a is string => Boolean(a))), [view.devices]);
  const ssh = useMemo(() => classifySshCredentialsForDevice(connections?.connections ?? [], boundCredIds), [connections?.connections, boundCredIds]);
  const local = useMemo(() => classifyLocalSshHostsForDevice(s.localHosts, boundAliases), [s.localHosts, boundAliases]);
  const defaultSshKey = local.eligible[0] ? localHostKey(local.eligible[0].alias)
    : ssh.eligible[0] ? credHostKey(ssh.eligible[0].id) : "";
  const isSshKeyEligible = (key: string) => (
    key.startsWith("local:") ? local.eligible.some((h) => localHostKey(h.alias) === key)
      : key.startsWith("cred:") ? ssh.eligible.some((c) => credHostKey(c.id) === key) : false
  );
  const sshKey = !jobRunning && (!s.sshKey || !isSshKeyEligible(s.sshKey)) ? defaultSshKey : s.sshKey;
  const selLocal = sshKey.startsWith("local:") ? local.eligible.find((h) => localHostKey(h.alias) === sshKey) : undefined;
  const selCred = sshKey.startsWith("cred:") ? ssh.eligible.find((c) => credHostKey(c.id) === sshKey) : undefined;
  const hasEligibleSsh = Boolean(selLocal || selCred);

  if (open && selectedAddr?.requirePinned) r.pinned = origin;
  else if (!open || r.pinned !== origin) r.pinned = undefined;

  const sshFailMsg = t("添加 SSH 设备失败", "Failed to add SSH device");
  const loadLocalHosts = () => {
    if (!sshSupported || view.canManageHub === false) return;
    r.localReq?.abort();
    const ctrl = (r.localReq = new AbortController());
    patch({ localLoading: true, localError: undefined });
    void deviceApi.listLocalSshHosts(ctrl.signal).then(({ hosts }) => {
      if (ctrl.signal.aborted) return;
      patch({ localHosts: hosts, localLoading: false, localLoaded: true, localError: undefined });
    }, (err: unknown) => {
      if (ctrl.signal.aborted) return;
      if (err instanceof KuloApiError && (err.status === 403 || err.status === 404)) {
        patch({ localHosts: [], localLoading: false, localLoaded: true, localError: undefined });
        return;
      }
      patch({ localLoading: false, localLoaded: true, localError: errText(err, t("读取本机 ~/.ssh 配置失败", "Failed to read local ~/.ssh config")) });
    });
  };

  const promptHostTrust = async (alias: string) => {
    patch({ busy: "ssh-scan", error: undefined, trustPrompt: undefined, authFallbackHost: undefined });
    const ctrl = (r.req = new AbortController());
    try {
      const scan = await deviceApi.scanLocalSshHost({ alias }, ctrl.signal);
      if (r.req === ctrl && !ctrl.signal.aborted) patch({ trustPrompt: scan });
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
    if (isJobActive(job)) return patch({ job });
    if (job.status === "failed" && job.sshConfigHost && job.errorCode === "connection_host_untrusted") {
      patch({ job: undefined, cancelling: false, error: undefined });
      void promptHostTrust(job.sshConfigHost);
      return;
    }
    const authHost = job.status === "failed" && job.sshConfigHost && job.errorCode === "connection_auth_failed"
      ? s.localHosts.find((h) => h.alias === job.sshConfigHost) : undefined;
    patch({
      job: undefined, cancelling: false, authFallbackHost: authHost,
      ...(job.status === "succeeded" && { sshDevId: job.deviceId ?? job.device?.id }),
      ...(job.status === "failed" && { error: job.error ?? sshFailMsg }),
    });
    if (refreshOnEnd || job.status === "succeeded") return onRefresh();
  };

  useEffect(() => {
    if (!open) return;
    r.autoTriedUrl = undefined;
    setS(initState(addresses[0]?.url ?? ""));
    setNow(Date.now());
    if (!sshSupported || view.canManageHub === false) return;
    const ctrl = new AbortController();
    void deviceApi.listSshJobs(ctrl.signal).then(({ jobs }) => {
      const run = !ctrl.signal.aborted && jobs.find(isJobActive);
      if (run) {
        const key = run.connectionId ? credHostKey(run.connectionId) : run.sshConfigHost ? localHostKey(run.sshConfigHost) : "";
        patch({ job: run, sshKey: key, mode: "ssh" });
      }
    }, (err: unknown) => {
      if (!ctrl.signal.aborted && !(err instanceof KuloApiError && (err.status === 403 || err.status === 404))) {
        console.warn("[AddDeviceModal] failed to inspect active SSH jobs:", err);
      }
    });
    return () => {
      ctrl.abort();
      r.localReq?.abort();
    };
  }, [open]);

  useEffect(() => {
    if (!open || mode !== "ssh" || s.localLoaded || s.localLoading || !sshSupported || view.canManageHub === false) return;
    loadLocalHosts();
  }, [open, mode, s.localLoaded, s.localLoading, sshSupported, view.canManageHub]);

  usePolling(() => setNow(Date.now()), 1_000, { enabled: open && (Boolean(s.inv && !connected) || jobRunning), pauseWhenHidden: false });
  usePolling(async () => {
    if (!s.job) return;
    try { void applyJob((await deviceApi.getSshJob(s.job.jobId)).job); }
    catch (err) {
      if (err instanceof KuloApiError && err.status === 404) {
        patch({ job: undefined, cancelling: false });
        void onRefresh();
      }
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
    r.localReq?.abort();
    void revokeInvite(true);
  }, []);

  const close = async () => {
    if (s.busy) return;
    patch({ busy: "close" });
    await revokeInvite(true);
    r.req?.abort();
    r.req = null;
    r.localReq?.abort();
    r.localReq = null;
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
  const generate = (overrideUrl?: string) => {
    if (s.busy) return;
    const url = (overrideUrl ?? s.hubUrl).trim();
    const effOrigin = shareableInvitationOrigin(url);
    const effAddr = addresses.find((a) => a.url === effOrigin);
    const valid = s.customAddr ? Boolean(effOrigin) : Boolean(effAddr);
    if (!valid) return patch({ error: t("请选择或输入其他设备可访问的 HTTP 或 HTTPS 地址。", "Select or enter an HTTP or HTTPS URL reachable by other devices.") });
    const pin = effAddr?.requirePinned || (effOrigin !== undefined && r.pinned === effOrigin);
    r.autoTriedUrl = url;
    void runReq("invite", t("生成接入命令失败", "Failed to generate connection command"), async (ctrl) => {
      await revokeInvite();
      patch({ inv: undefined });
      const next = await deviceApi.invite(url, s.name.trim() || undefined, ctrl.signal, pin ? { requirePinned: true } : undefined);
      if (ctrl.signal.aborted) return;
      r.inv = next;
      if (pin && !next.joinInstruction) {
        await revokeInvite();
        throw new Error(t("主机未返回钉扎邀请，请更新主机后重试。", "Update the host to generate a pinned invitation."));
      }
      patch({ inv: next });
      setNow(Date.now());
      await onRefresh();
    });
  };

  useEffect(() => {
    if (!open || mode !== "command" || s.customAddr || !addrValid || s.inv || s.busy || s.error) return;
    if (r.autoTriedUrl === trimmedUrl) return;
    generate(trimmedUrl);
  }, [open, mode, s.customAddr, addrValid, trimmedUrl, s.inv, s.busy, s.error]);

  const startSshTarget = (targetSel: { connectionId?: string; sshConfigHost?: string }) => {
    setNow(Date.now());
    patch({ authFallbackHost: undefined, trustPrompt: undefined });
    void runReq("ssh-start", sshFailMsg, async (ctrl) => {
      const req = buildDeviceSshAddRequest({ ...targetSel, name: s.name, rootDir: s.rootDir });
      const { job } = await deviceApi.startSshJob({ ...req, commandId: generateClientId("web") }, ctrl.signal);
      if (r.req === ctrl && !ctrl.signal.aborted) await applyJob(job, false);
    });
  };
  const addSsh = () => {
    if (jobRunning || !hasEligibleSsh) return;
    startSshTarget(selLocal ? { sshConfigHost: selLocal.alias } : { connectionId: selCred!.id });
  };
  const trustAndRetry = async () => {
    const tp = s.trustPrompt;
    if (!tp || tp.trusting) return;
    patch({ trustPrompt: { ...tp, trusting: true }, error: undefined });
    try {
      await deviceApi.trustLocalSshHost({ alias: tp.alias, fingerprint: tp.fingerprint });
      patch({ trustPrompt: undefined });
      startSshTarget({ sshConfigHost: tp.alias });
    } catch (e) {
      patch({ trustPrompt: { ...tp, trusting: false }, error: errText(e, t("信任服务器指纹失败", "Failed to trust server fingerprint")) });
    }
  };
  const cancelJob = async () => {
    if (!s.job || s.cancelling) return;
    patch({ cancelling: true, error: undefined });
    try { void applyJob((await deviceApi.cancelSshJob(s.job.jobId)).job); }
    catch (e) { patch({ cancelling: false, error: errText(e, t("取消安装失败", "Failed to cancel setup")) }); }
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

  const busy = Boolean(s.busy), offerPin = s.inv ? Boolean(s.inv.joinInstruction) : Boolean(selectedAddr?.requirePinned);
  const format = s.platform === "kulo" && !offerPin ? "posix" : s.platform;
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
      if (!s.busy) void close().then(() => onOpenSshCredentials(action, prefill));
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
          {!connected && sshSupported && mode === "ssh" && !s.sshDevId && !s.trustPrompt && hasEligibleSsh && (
            <Button type="submit" form="kulo-device-ssh" variant="primary" isPending={s.busy === "ssh-start" || jobRunning} isDisabled={busy || jobRunning}>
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
                localHosts={s.localHosts} localLoading={s.localLoading} localError={s.localError} onRefreshLocal={loadLocalHosts}
                connections={connections} connectionsLoading={connectionsLoading}
                boundCredIds={boundCredIds} boundAliases={boundAliases}
                selectedKey={sshKey} onSelectKey={(key) => patch({ sshKey: key, error: undefined, authFallbackHost: undefined })}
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
                  <span className="truncate">{trimmedUrl || t("接入命令", "Connection command")}</span>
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
