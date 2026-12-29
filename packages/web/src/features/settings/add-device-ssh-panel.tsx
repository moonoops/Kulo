import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { Button, Description, Header, Label, ListBox, SearchField, Select, Separator, Spinner } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { DeviceTypeIcon } from "../../components/device-identity";
import { FoldSection, FormField, StatusAlert } from "../../components/ui-primitives";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { guardImeEnter } from "./device-api";
import type { SshCredentialPrefill } from "./settings-assistant-actions";
import { credHostKey, isSshCredVerified, localHostEndpoint, localHostKey, sshCredEndpoint, type AddDeviceSshPicker } from "./use-add-device-ssh";
import { actionBtn, onSubmitForm } from "./settings-shared-utils";

export interface LocalSshTrustPrompt {
  alias: string; hostname: string; port: number; fingerprint: string; sshSourceDeviceId?: string; trusting?: boolean;
}

export { localHostEndpoint, sshCredEndpoint };

const credTag = (i: P.ConnectionRecordView, bound: ReadonlySet<string>) =>
  bound.has(i.id) ? t("已接入", "Added")
    : i.status === "error" ? t("需要处理", "Needs attention")
      : !isSshCredVerified(i) ? t("待验证", "Unverified") : null;

export const STAGES: Partial<Record<P.DeviceSshOnboardingStage, readonly [string, string]>> = {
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

interface PickerProps {
  picker: AddDeviceSshPicker;
  onSourceChange: (id: string) => void;
  onQueryChange: (value: string) => void;
  onSelectKey: (key: string) => void;
  onRefreshLocal: () => void;
  connectionsError?: string | null; connectionsLoading: boolean; vaultUnavailable: boolean;
}

const narrowSourceQuery = "(max-width: 480px)";
const isNarrowSource = () => window.matchMedia(narrowSourceQuery).matches;
const subscribeSourceWidth = (onChange: () => void) => {
  const query = window.matchMedia(narrowSourceQuery);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};

function SshSourceSelect({ picker: p, locked, onSourceChange }: Pick<PickerProps, "picker" | "onSourceChange"> & { locked: boolean }) {
  const stacked = useSyncExternalStore(subscribeSourceWidth, isNarrowSource, () => false);
  const label = t("凭据来源", "Credential source");
  const content = (d: AddDeviceSshPicker["sources"][number], compact = false) => (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <DeviceTypeIcon kind="computer" size={17} formFactor={d.formFactor} />
      <span className={compact ? "min-w-0 truncate" : "min-w-0 whitespace-normal [overflow-wrap:anywhere]"}>{d.name}</span>
      {d.role && <span className="shrink-0 text-xs text-muted">{d.role}</span>}
    </span>
  );
  return (
    <div className="kulo-compact-fields">
      <Select className={stacked ? "kulo-form-field" : "kulo-compact-row"} variant="primary" fullWidth value={p.source?.id ?? null}
        placeholder={t("选择设备", "Choose device")} isDisabled={locked || !p.allowed || !p.sources.length}
        onChange={id => { if (typeof id === "string" && id !== p.sourceId) onSourceChange(id); }}>
        <Label>{label}</Label>
        <Select.Trigger>
          <Select.Value className="min-w-0">{p.source && content(p.source, true)}</Select.Value>
          <Select.Indicator />
        </Select.Trigger>
        <Select.Popover>
          <ListBox aria-label={label}>
            {p.sources.map(d => (
              <ListBox.Item key={d.id} id={d.id} textValue={[d.name, d.role].filter(Boolean).join(" · ")} className="aria-selected:bg-accent/15">
                {content(d)}<ListBox.ItemIndicator />
              </ListBox.Item>
            ))}
          </ListBox>
        </Select.Popover>
      </Select>
    </div>
  );
}

export function AddDeviceSshPanel(p: PickerProps & {
  name: string; rootDir: string; onChangeField: (k: "name" | "rootDir", val: string) => void;
  locked: boolean; busy: boolean; jobRunning: boolean; job?: P.DeviceSshOnboardingJob; now: number;
  cancelling: boolean; onCancelJob: () => void; waiting: boolean; pollError?: string; sshDevId?: string;
  trustPrompt?: LocalSshTrustPrompt; onTrustAndRetry: () => void; onDismissTrust: () => void;
  authFallbackHost?: P.LocalSshConfigHost;
  onOpenCredentials?: (action: "create" | "verify", prefill?: SshCredentialPrefill) => void;
  onSubmit: () => void;
}) {
  useI18n();
  const { picker } = p;
  const { local, cred, hosts, saved, boundCredIds, query, selectedKey, selectedHost, selectedCred } = picker;
  const disabledKeys = p.locked ? [...hosts.map(h => localHostKey(h.alias)), ...saved.map(c => credHostKey(c.id))]
    : [...local.disabledKeys, ...cred.disabledKeys.map(credHostKey)];
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Newly verified credentials can be below the fold on a long ~/.ssh list.
    if (selectedKey) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
    else if (list.current) list.current.scrollTop = 0;
  }, [picker.sourceId, selectedKey, query, hosts.length]);
  const error = picker.error || (picker.showCredentials && (p.connectionsError || (p.vaultUnavailable && t("Hub 凭据库不可用", "Hub credential vault unavailable"))));
  const loading = picker.loading || (picker.showCredentials && p.connectionsLoading && !cred.all.length);
  const emptyLabel = query.trim() ? t("没有匹配的 SSH 凭据", "No matching SSH credentials")
    : picker.showCredentials ? t("暂无 SSH 配置或已保存的凭据", "No SSH hosts or saved credentials")
      : t("该设备未检测到 ~/.ssh 主机配置。", "No hosts found in ~/.ssh on this device.");

  const statusRow = (label: string, right?: ReactNode) => (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted" role="status">
      <span className="inline-flex items-center gap-2"><Spinner size="sm" />{label}</span>{right}
    </div>
  );

  const openCred = (action: "create" | "verify", prefill?: SshCredentialPrefill) => p.onOpenCredentials?.(action, prefill);

  if (p.trustPrompt) {
    const tp = p.trustPrompt;
    return (
      <div className="kulo-form-stack">
        <div className="space-y-2">
          <p className="text-sm font-medium text-foreground">
            {t(`核对「${tp.alias}」服务器指纹`, `Verify server fingerprint for “${tp.alias}”`)}
          </p>
          <p className="break-words text-xs text-muted">{[picker.source?.name, `${tp.hostname}${tp.port !== 22 ? `:${tp.port}` : ""}`].filter(Boolean).join(" → ")}</p>
          <div className="break-all rounded-2xl bg-surface-secondary p-3 font-mono text-xs text-foreground">{tp.fingerprint}</div>
        </div>
        {picker.error && <StatusAlert status="warning" title={picker.error} />}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button size="sm" variant="tertiary" isDisabled={Boolean(tp.trusting)} onPress={p.onDismissTrust}>{t("取消", "Cancel")}</Button>
          <Button size="sm" variant="primary" isPending={Boolean(tp.trusting)}
            isDisabled={Boolean(tp.trusting || picker.error || !picker.enabled || tp.sshSourceDeviceId !== picker.sshSourceDeviceId)}
            onPress={p.onTrustAndRetry}>
            {t("信任指纹并连接", "Trust fingerprint and connect")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <form id="kulo-device-ssh" className="kulo-form-stack" onSubmit={onSubmitForm(p.onSubmit)} onKeyDown={guardImeEnter}>
        <div className="kulo-list-surface min-w-0">
          <div className="flex min-w-0 flex-col gap-3 px-3 pt-3 pb-2">
            <SshSourceSelect picker={picker} locked={p.locked} onSourceChange={p.onSourceChange} />
            <SearchField className="kulo-context-field" variant="secondary" fullWidth
              aria-label={t("搜索 SSH 主机", "Search SSH hosts")} value={query} onChange={p.onQueryChange}
              isDisabled={p.locked || !picker.allowed}>
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input placeholder={t("搜索主机名、IP 或用户名", "Search host, IP, or username")}
                  autoComplete="off" spellCheck={false} onKeyDown={e => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") e.preventDefault();
                    if (e.key !== "ArrowDown") return;
                    const first = list.current?.querySelector<HTMLElement>('[role="option"]:not([aria-disabled="true"])');
                    if (first) { e.preventDefault(); first.focus(); }
                  }} />
                <SearchField.ClearButton aria-label={t("清空搜索", "Clear search")} />
              </SearchField.Group>
            </SearchField>
            {error && (hosts.length > 0 || saved.length > 0) && <StatusAlert status="warning" title={error} />}
          </div>
          <div ref={list} className="scrollbar h-[clamp(160px,calc(100dvh-450px),280px)] overflow-y-auto overscroll-contain px-1.5">
            {!hosts.length && !saved.length ? (
              <div className="flex min-h-full items-center justify-center px-3 py-4 text-sm text-muted">
                {loading ? statusRow(t("正在读取 SSH 配置…", "Loading SSH config…"))
                  : error ? <StatusAlert status="warning" title={error} /> : <span role="status">{emptyLabel}</span>}
              </div>
            ) : (
              <ListBox key={picker.sourceId} aria-label={t("SSH 主机列表", "SSH hosts")} selectionMode="single" disallowEmptySelection
                selectedKeys={selectedKey ? [selectedKey] : []} disabledKeys={disabledKeys}
                onSelectionChange={(keys) => {
                  if (p.locked || keys === "all" || !keys.size) return;
                  p.onSelectKey(String([...keys][0]));
                }}>
                {hosts.length > 0 && (
                  <ListBox.Section>
                    <Header className="px-2 py-1 text-xs font-medium text-muted">{t("SSH 配置 · ~/.ssh", "SSH config · ~/.ssh")}</Header>
                    {hosts.map(h => {
                      const key = localHostKey(h.alias), ep = localHostEndpoint(h);
                      return (
                        <ListBox.Item key={key} id={key} textValue={`${h.alias} ${ep}`} className="aria-selected:bg-accent/15 aria-selected:font-medium">
                          <KuloIcon name="terminal" size={17} className={selectedKey === key ? "text-accent" : "text-muted"} />
                          <div className="flex min-w-0 flex-1 flex-col">
                            <Label className="truncate">{h.alias}</Label>
                            <Description className="truncate">{ep}</Description>
                          </div>
                          {local.isBound(h) && <span className="kulo-item-description shrink-0">{t("已接入", "Added")}</span>}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      );
                    })}
                  </ListBox.Section>
                )}
                {hosts.length > 0 && saved.length > 0 && <Separator />}
                {saved.length > 0 && (
                  <ListBox.Section>
                    <Header className="px-2 py-1 text-xs font-medium text-muted">{t("Hub 保存的 SSH 凭据", "SSH credentials saved on the Hub")}</Header>
                    {saved.map(c => {
                      const key = credHostKey(c.id), ep = sshCredEndpoint(c), tag = credTag(c, boundCredIds);
                      return (
                        <ListBox.Item key={key} id={key} textValue={`${c.name} ${ep}`} className="aria-selected:bg-accent/15 aria-selected:font-medium">
                          <KuloIcon name="key" size={17} className={selectedKey === key ? "text-accent" : "text-muted"} />
                          <div className="flex min-w-0 flex-1 flex-col">
                            <Label className="truncate">{c.name}</Label>
                            {ep && <Description className="truncate">{ep}</Description>}
                          </div>
                          {tag && <span className="kulo-item-description shrink-0">{tag}</span>}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      );
                    })}
                  </ListBox.Section>
                )}
              </ListBox>
            )}
          </div>
          {!p.sshDevId && (
            <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-separator px-2 py-1.5">
              {actionBtn(<><KuloIcon name="refresh" size={15} />{t("刷新主机", "Refresh hosts")}</>, p.onRefreshLocal, { isDisabled: p.locked || !picker.allowed || picker.loading, isPending: picker.loading })}
              {p.onOpenCredentials && actionBtn(<><KuloIcon name="add" size={15} />{t("向 Hub 添加 SSH 凭据", "Add SSH credential to Hub")}</>, () => openCred("create"), { isDisabled: p.locked || !picker.allowed })}
              {p.onOpenCredentials && cred.unverifiedCount > 0 && actionBtn(t("前往验证", "Verify credentials"), () => openCred("verify"), { isDisabled: p.locked })}
            </div>
          )}
        </div>
        <FoldSection key={picker.sourceId} title={t("更多选项", "More options")}>
          <FormField label={t("工作目录", "Working directory")} value={p.rootDir} isDisabled={p.locked}
            placeholder={t("使用默认目录", "Use default directory")} spellCheck={false} onChange={(v) => p.onChangeField("rootDir", v)} />
          <FormField label={t("设备名称", "Device name")} value={p.name} isDisabled={p.locked} maxLength={100}
            placeholder={selectedHost?.alias ?? selectedCred?.name ?? t("自动识别", "Detect automatically")}
            onChange={(v) => p.onChangeField("name", v)} />
        </FoldSection>
      </form>
      {p.authFallbackHost && p.onOpenCredentials && !p.jobRunning && (
        <div className="flex flex-wrap items-center gap-2">
          {actionBtn(
            t(`为「${p.authFallbackHost.alias}」填写密码或私钥`, `Add password or key for “${p.authFallbackHost.alias}”`),
            () => openCred("create", {
              name: p.authFallbackHost!.alias, host: p.authFallbackHost!.hostname,
              port: p.authFallbackHost!.port, username: p.authFallbackHost!.user,
            }),
            { variant: "secondary", isDisabled: p.busy },
          )}
        </div>
      )}
      {p.jobRunning && p.job && statusRow(
        p.job.status === "cancelling" ? t("正在取消安装…", "Cancelling setup…") : sshOnboardingStageLabel(p.job.stage),
        <div className="flex items-center gap-2">
          <span className="text-xs tabular-nums" aria-hidden="true">{formatOnboardingElapsed(p.now - p.job.startedAt)}</span>
          {actionBtn(t("取消安装", "Cancel"), p.onCancelJob, { isPending: p.cancelling, isDisabled: p.cancelling })}
        </div>,
      )}
      {p.waiting && !p.pollError && statusRow(t("等待设备上线", "Waiting for device to come online"))}
    </>
  );
}
