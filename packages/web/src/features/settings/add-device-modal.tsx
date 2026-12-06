import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Disclosure, Label, ListBox, Select, Spinner, Tabs, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId, usePolling } from "../../lib/async-hooks";
import { MobilePairingCloudToggles } from "./apns-push-section";
import { deviceInvitationAddresses, shareableInvitationOrigin } from "./device-addresses";
import { buildDeviceSshAddRequest, deviceApi, errText, guardImeEnter, isIgnorableCancel, validUntil } from "./device-api";
import { copyDeviceText } from "./device-clipboard";
import { MobilePairingPanel } from "./mobile-pairing-panel";
import { actionBtn, FormField, onSubmitForm } from "./settings-shared-utils";

const sshEp = (c: P.ConnectionRecordView) =>
  c.host ? `${c.username ? `${c.username}@` : ""}${c.host}${c.port && c.port !== 22 ? `:${c.port}` : ""}` : "";
const sshLbl = (c: P.ConnectionRecordView) => (sshEp(c) ? `${c.name} (${sshEp(c)})` : c.name);
const isSshOk = (i: P.ConnectionRecordView) => i.status === "verified" && i.hasCredential && Boolean(i.host && i.username && i.hostFingerprint);
const isJobActive = (j?: P.DeviceSshOnboardingJob) => Boolean(j && (j.status === "running" || j.status === "cancelling"));

export function classifySshCredentialsForDevice(connections: readonly P.ConnectionRecordView[], boundIds: ReadonlySet<string>) {
  const all = connections.filter((i) => i.kind === "ssh");
  const ok = (i: P.ConnectionRecordView) => isSshOk(i) && !boundIds.has(i.id);
  return {
    all, eligible: all.filter(ok), disabledKeys: all.filter((i) => !ok(i)).map((i) => i.id),
    unverifiedCount: all.filter((i) => !boundIds.has(i.id) && !ok(i)).length,
  };
}
const sshTag = (i: P.ConnectionRecordView, bound: ReadonlySet<string>) =>
  bound.has(i.id) ? t("已接入", "Added") : i.status === "error" ? t("需要处理", "Needs attention") : !isSshOk(i) ? t("待验证", "Unverified") : null;
const STAGES: Partial<Record<P.DeviceSshOnboardingStage, readonly [string, string]>> = {
  "installing-node": ["正在安装远端 Node.js…", "Installing remote Node.js…"],
  "opening-tunnel": ["正在建立安全隧道…", "Opening secure tunnel…"],
  "downloading-peer": ["正在下载接入程序…", "Downloading peer runtime…"],
  "installing-deps": ["正在安装远端运行依赖…", "Installing remote dependencies…"],
  pairing: ["正在启动并配对设备…", "Starting and pairing device…"],
};
export const sshOnboardingStageLabel = (stage?: P.DeviceSshOnboardingStage) =>
  stage && STAGES[stage] ? t(...STAGES[stage]!) : t("正在检查远端环境…", "Checking remote environment…");
export function formatOnboardingElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1_000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
const statusRow = (label: string, right?: ReactNode) => (
  <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted" role="status">
    <span className="inline-flex items-center gap-2"><Spinner size="sm" />{label}</span>{right}
  </div>
);
const moreOptions = (children: ReactNode) => (
  <Disclosure>
    <Disclosure.Heading>
      <Disclosure.Trigger className="inline-flex min-h-(--kulo-control-height-compact) items-center gap-2 text-sm text-muted">
        {t("更多选项", "More options")}<Disclosure.Indicator />
      </Disclosure.Trigger>
    </Disclosure.Heading>
    <Disclosure.Content><Disclosure.Body className="kulo-form-stack pt-4">{children}</Disclosure.Body></Disclosure.Content>
  </Disclosure>
);
function NamedSelect({ label, value, placeholder, isDisabled, isRequired, disabledKeys, valueText, options, onChange }: {
  label: string; value: string | null; placeholder?: string; isDisabled?: boolean; isRequired?: boolean;
  disabledKeys?: readonly string[]; valueText?: string;
  options: readonly { value: string; label: string; text?: string; sub?: string }[]; onChange: (v: string) => void;
}) {
  return (
    <Select
      className="kulo-form-field" variant="secondary" fullWidth isDisabled={isDisabled} isRequired={isRequired}
      disabledKeys={disabledKeys} value={value} placeholder={placeholder} onChange={(v) => { if (v) onChange(String(v)); }}
    >
      <Label>{label}</Label>
      <Select.Trigger>
        <Select.Value className={valueText ? "truncate" : undefined}>{valueText ? () => valueText : undefined}</Select.Value>
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox aria-label={label}>
          {options.map((o) => (
            <ListBox.Item key={o.value} id={o.value} textValue={o.text ?? o.label}>
              {o.sub ? (
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm text-foreground">{o.label}</span>
                  <span className="break-words text-xs text-muted">{o.sub}</span>
                </div>
              ) : o.label}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}
type ModalState = {
  mode: string; platform: string; hubUrl: string; customAddr: boolean; name: string; connId: string; rootDir: string;
  cancelling: boolean; p2pRev: number; inv?: P.DeviceInvitation; sshDevId?: string;
  job?: P.DeviceSshOnboardingJob; mobileDevId?: string; busy?: string; error?: string;
};
const initState = (hubUrl = "", connId = ""): ModalState =>
  ({ mode: "command", platform: "posix", hubUrl, customAddr: !hubUrl, name: "", connId, rootDir: "", cancelling: false, p2pRev: 0 });
const PANEL_CLS = "m-0 pt-4 kulo-form-stack";
const PRE_CLS = [
  "scrollbar m-0 max-h-[180px] overflow-auto p-4 font-mono text-xs text-foreground",
  "whitespace-pre-wrap break-words focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[-3px]",
].join(" ");

export function AddDeviceModal({
  open, view, pollError, connections, connectionsLoading = false, onOpenSshCredentials, onMobilePushSaved, onClose, onRefresh,
}: {
  open: boolean; view: P.DeviceInterconnectionView; pollError?: string; connections?: P.ConnectionWorkspaceSnapshot | null;
  connectionsLoading?: boolean; onOpenSshCredentials?: (a: "create" | "verify") => void;
  onMobilePushSaved?: () => void; onClose: () => void; onRefresh: () => Promise<void>;
}) {
  useI18n();
  const [s, setS] = useState<ModalState>(() => initState());
  const [now, setNow] = useState(Date.now());
  const r = useRef({ inv: undefined as P.DeviceInvitation | undefined, pinned: undefined as string | undefined, req: null as AbortController | null }).current;
  const patch = (next: Partial<ModalState>) => setS((c) => ({ ...c, ...next }));

  const sshSupported = view.sshSupported !== false;
  const mode = !sshSupported && s.mode === "ssh" ? "command" : s.mode;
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
  const boundIds = useMemo(() => new Set(view.devices.map((d) => d.sshConnectionId).filter((id): id is string => Boolean(id))), [view.devices]);
  const ssh = useMemo(() => classifySshCredentialsForDevice(connections?.connections ?? [], boundIds), [connections?.connections, boundIds]);
  const connId = !jobRunning && (!s.connId || !ssh.eligible.some((i) => i.id === s.connId)) ? (ssh.eligible[0]?.id ?? "") : s.connId;
  const selSsh = ssh.eligible.find((i) => i.id === connId);
  if (open && selectedAddr?.requirePinned) r.pinned = origin;
  else if (!open || r.pinned !== origin) r.pinned = undefined;

  const sshFailMsg = t("添加 SSH 设备失败", "Failed to add SSH device");
  const applyJob = (job: P.DeviceSshOnboardingJob, refreshOnEnd = true) => {
    if (isJobActive(job)) return patch({ job });
    patch({
      job: undefined, cancelling: false,
      ...(job.status === "succeeded" && { sshDevId: job.deviceId ?? job.device?.id }),
      ...(job.status === "failed" && { error: job.error ?? sshFailMsg }),
    });
    if (refreshOnEnd || job.status === "succeeded") return onRefresh();
  };

  useEffect(() => {
    if (!open) return;
    setS(initState(addresses[0]?.url ?? "", ssh.eligible[0]?.id ?? ""));
    setNow(Date.now());
    if (!sshSupported || view.canManageHub === false) return;
    const ctrl = new AbortController();
    void deviceApi.listSshJobs(ctrl.signal).then(({ jobs }) => {
      const run = !ctrl.signal.aborted && jobs.find(isJobActive);
      if (run) patch({ job: run, connId: run.connectionId, mode: "ssh" });
    }, (err: unknown) => {
      if (!ctrl.signal.aborted && !(err instanceof KuloApiError && (err.status === 403 || err.status === 404))) {
        console.warn("[AddDeviceModal] failed to inspect active SSH jobs:", err);
      }
    });
    return () => ctrl.abort();
  }, [open]);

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
    void revokeInvite(true);
  }, []);

  const close = async () => {
    if (s.busy) return;
    patch({ busy: "close" });
    await revokeInvite(true);
    r.req?.abort();
    r.req = null;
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
    void runReq("invite", t("生成接入命令失败", "Failed to generate connection command"), async (ctrl) => {
      await revokeInvite();
      patch({ inv: undefined });
      const next = await deviceApi.invite(trimmedUrl, s.name.trim() || undefined, ctrl.signal, pin ? { requirePinned: true } : undefined);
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
  const addSsh = () => {
    if (jobRunning || !selSsh) return;
    setNow(Date.now());
    void runReq("ssh-start", sshFailMsg, async (ctrl) => {
      const req = buildDeviceSshAddRequest({ connectionId: selSsh.id, name: s.name, rootDir: s.rootDir });
      const { job } = await deviceApi.startSshJob({ ...req, commandId: generateClientId("web") }, ctrl.signal);
      if (r.req === ctrl && !ctrl.signal.aborted) await applyJob(job, false);
    });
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

  const busy = Boolean(s.busy);
  const offerPin = s.inv ? Boolean(s.inv.joinInstruction) : Boolean(selectedAddr?.requirePinned);
  const format = s.platform === "kulo" && !offerPin ? "posix" : s.platform;
  const command = format === "kulo" ? s.inv?.joinInstruction : format === "windows" ? s.inv?.windowsCommand : s.inv?.command;
  const waiting = Boolean(targetId) && !connected && !expired && !target?.error;
  const fieldsDis = Boolean(s.busy || s.inv || s.sshDevId);
  const sshLocked = busy || jobRunning || Boolean(s.sshDevId);
  const sshCancelling = s.cancelling || s.job?.status === "cancelling";
  const formatOpts = [
    { value: "posix", label: "macOS / Linux" },
    { value: "windows", label: "Windows PowerShell" },
    ...(offerPin ? [{ value: "kulo", label: t("已安装 Kulo", "Kulo installed") }] : []),
  ];
  const ff = (
    k: "hubUrl" | "name" | "rootDir", label: string, isDisabled: boolean,
    extra?: { placeholder?: string; maxLength?: number; spellCheck?: boolean; isInvalid?: boolean; errorMessage?: string },
  ) => <FormField label={label} value={s[k]} isDisabled={isDisabled} onChange={(v) => patch({ [k]: v, error: undefined })} {...extra} />;
  const credBtns = (variant?: "secondary", verifyFirst = false) => {
    if (!onOpenSshCredentials) return null;
    const go = (a: "create" | "verify") => { if (!s.busy) void close().then(() => onOpenSshCredentials(a)); };
    const dis = busy || jobRunning;
    const vBtn = ssh.unverifiedCount > 0 && actionBtn(t("前往验证", "Verify credentials"), () => go("verify"), { variant, isDisabled: dis });
    const cBtn = actionBtn(
      <><KuloIcon name="add" size={14} />{t("添加 SSH 凭据", "Add SSH credential")}</>,
      () => go("create"), { variant, isDisabled: dis },
    );
    return <div className="flex flex-wrap items-center gap-2">{verifyFirst ? vBtn : cBtn}{verifyFirst ? cBtn : vBtn}</div>;
  };
  const tabs = [
    ["command", t("运行命令", "Run command"), sshLocked],
    ["mobile", t("手机扫码", "Scan with phone"), sshLocked || Boolean(s.inv)],
    sshSupported && ["ssh", t("SSH 连接", "SSH connection"), busy || Boolean(s.inv)],
  ].filter((x): x is [string, string, boolean] => Boolean(x));
  const badUrl = Boolean(s.hubUrl) && !addrValid;
  const errAlert = (title: ReactNode, action?: ReactNode) => <StatusAlert status="danger" className="mt-4 break-words" title={title} action={action} />;
  const emptySsh = ssh.all.length === 0 ? t("尚未添加 SSH 凭据", "No SSH credentials added")
    : ssh.unverifiedCount > 0 ? t("暂无已验证的 SSH 凭据", "No verified SSH credentials") : t("已有 SSH 凭据均已接入", "All SSH credentials are already added");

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
              <Button variant="primary" isDisabled={busy} onPress={() => command && copy(command)}>
                <KuloIcon name="copy" size={16} />{t("复制命令", "Copy command")}
              </Button>
            </>
          ) : (
            <Button variant="primary" isPending={s.busy === "invite"} isDisabled={busy || !addrValid} onPress={generate}>
              {expired ? t("重新生成", "Regenerate") : t("生成接入命令", "Generate connection command")}
            </Button>
          ))}
          {!connected && sshSupported && mode === "ssh" && !s.sshDevId && ssh.eligible.length > 0 && (
            <Button
              type="submit" form="kulo-device-ssh" variant="primary"
              isPending={s.busy === "ssh-start" || jobRunning} isDisabled={busy || jobRunning || !selSsh}
            >
              {t("添加设备", "Add device")}
            </Button>
          )}
        </>
      }
    >
      {connected ? <StatusAlert status="success" title={`${target?.name ?? ""} ${t(" 已连接", " Connected")}`} /> : (
        <Tabs className="w-full min-w-0 gap-0" selectedKey={mode} onSelectionChange={(k) => patch({ mode: String(k), error: undefined })}>
          <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
            <Tabs.List aria-label={t("设备接入方式", "Device connection method")} className="w-max">
              {tabs.map(([id, label, dis]) => (
                <Tabs.Tab key={id} id={id} className="w-auto shrink-0 whitespace-nowrap" isDisabled={dis}>
                  {label}<Tabs.Indicator />
                </Tabs.Tab>
              ))}
            </Tabs.List>
          </Tabs.ListContainer>
          {(s.error || pollError) && errAlert(
            s.error ?? pollError,
            !s.error && <Button variant="tertiary" size="sm" onPress={() => void onRefresh()}>{t("刷新", "Refresh")}</Button>,
          )}

          <Tabs.Panel id="command" className={PANEL_CLS}>
            <div className="kulo-form-grid">
              {!s.customAddr ? (
                <NamedSelect
                  label={t("主机地址", "Host URL")} value={addrValid ? s.hubUrl : null} placeholder={t("选择主机地址", "Select a host URL")} isDisabled={fieldsDis}
                  options={[...addresses.map(({ url, label }) => ({ value: url, label })), { value: "custom", label: t("自定义地址", "Custom URL") }]}
                  onChange={(v) => patch(v === "custom" ? { customAddr: true, hubUrl: "", error: undefined } : { hubUrl: v, error: undefined })}
                />
              ) : ff("hubUrl", t("主机地址", "Host URL"), fieldsDis, {
                isInvalid: badUrl, placeholder: "http://192.168.1.10:7788", spellCheck: false,
                errorMessage: badUrl ? t("请使用其他设备可访问的 HTTP 或 HTTPS 地址", "Use an HTTP or HTTPS URL reachable by other devices") : undefined,
              })}
              <NamedSelect
                label={offerPin ? t("命令格式", "Command format") : t("目标系统", "Target system")}
                value={format} isDisabled={busy} options={formatOpts} onChange={(platform) => patch({ platform })}
              />
            </div>
            {moreOptions(ff("name", t("设备名称", "Device name"), fieldsDis, { maxLength: 100, placeholder: t("自动识别", "Detect automatically") }))}
            {s.inv && (
              <div className="min-w-0 overflow-hidden rounded-[14px] border border-border bg-surface-secondary">
                <div className="flex min-h-11 items-center justify-between gap-3 border-b border-separator py-1 pr-2 pl-4 text-xs text-muted">
                  <span>{t("接入命令", "Connection command")}</span>
                  {!expired && actionBtn(
                    <><KuloIcon name="refresh" size={14} />{t("重新生成", "Regenerate")}</>,
                    generate, { isDisabled: busy, isPending: s.busy === "invite" },
                  )}
                </div>
                <pre className={PRE_CLS} tabIndex={0} aria-label={t("设备接入命令", "Device connection command")}>{command}</pre>
              </div>
            )}
            {expired && <StatusAlert status="warning" title={t("接入命令已过期", "Connection command expired")} />}
            {waiting && !pollError && statusRow(
              t("等待设备接入", "Waiting for device"),
              s.inv && <span className="text-xs tabular-nums">{validUntil(s.inv.expiresAt)}</span>,
            )}
          </Tabs.Panel>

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
              {connectionsLoading && !connections ? statusRow(t("正在读取 SSH 凭据…", "Loading SSH credentials…"))
                : Boolean(connections && !connections.vault.available) ? (
                  <StatusAlert status="warning" title={t("本地凭据库不可用", "Local credential vault unavailable")} />
                ) : ssh.eligible.length > 0 ? (
                  <form id="kulo-device-ssh" className="kulo-form-stack" onSubmit={onSubmitForm(addSsh)} onKeyDown={guardImeEnter}>
                    <NamedSelect
                      label={t("SSH 凭据", "SSH credential")} value={connId || null} isRequired isDisabled={sshLocked} disabledKeys={ssh.disabledKeys}
                      valueText={selSsh ? sshLbl(selSsh) : t("选择已验证的 SSH 凭据", "Select a verified SSH credential")}
                      options={ssh.all.map((i) => ({
                        value: i.id, label: i.name, text: sshLbl(i),
                        sub: [sshEp(i), sshTag(i, boundIds)].filter(Boolean).join(" · ") || undefined,
                      }))}
                      onChange={(v) => patch({ connId: v, error: undefined })}
                    />
                    {!s.sshDevId && credBtns()}
                    {moreOptions(
                      <>
                        {ff("rootDir", t("工作目录", "Working directory"), sshLocked, { placeholder: t("使用默认目录", "Use default directory"), spellCheck: false })}
                        {ff("name", t("设备名称", "Device name"), sshLocked, { maxLength: 100, placeholder: selSsh?.name ?? t("自动识别", "Detect automatically") })}
                      </>,
                    )}
                  </form>
                ) : (
                  <div className="flex flex-col items-start gap-3 rounded-[14px] border border-border bg-surface-secondary p-4">
                    <span className="text-sm font-medium text-foreground">{emptySsh}</span>
                    {credBtns("secondary", true)}
                  </div>
                )}
              {jobRunning && s.job && statusRow(
                s.job.status === "cancelling" ? t("正在取消安装…", "Cancelling setup…") : sshOnboardingStageLabel(s.job.stage),
                <div className="flex items-center gap-2">
                  <span className="text-xs tabular-nums" aria-hidden="true">{formatOnboardingElapsed(now - s.job.startedAt)}</span>
                  {actionBtn(t("取消安装", "Cancel"), () => void cancelJob(), { isPending: sshCancelling, isDisabled: sshCancelling })}
                </div>,
              )}
              {waiting && !pollError && statusRow(t("等待设备上线", "Waiting for device to come online"))}
            </Tabs.Panel>
          )}
          {target?.error && errAlert(target.error)}
        </Tabs>
      )}
    </AppModal>
  );
}
