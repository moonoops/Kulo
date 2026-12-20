import { useMemo, useState, type ReactNode } from "react";
import { Button, Description, Header, Label, ListBox, SearchField, Separator, Spinner } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { FoldSection, FormField, StatusAlert } from "../../components/ui-primitives";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { guardImeEnter } from "./device-api";
import type { SshCredentialPrefill } from "./settings-assistant-actions";
import { actionBtn, onSubmitForm } from "./settings-shared-utils";

export interface LocalSshTrustPrompt {
  alias: string; hostname: string; port: number; fingerprint: string; trusting?: boolean;
}

export const isSshCredVerified = (i: P.ConnectionRecordView) =>
  i.status === "verified" && i.hasCredential && Boolean(i.host && i.username && i.hostFingerprint);

export const sshCredEndpoint = (c: P.ConnectionRecordView) =>
  c.host ? `${c.username ? `${c.username}@` : ""}${c.host}${c.port && c.port !== 22 ? `:${c.port}` : ""}` : "";

export const localHostEndpoint = (h: P.LocalSshConfigHost) =>
  `${h.user ? `${h.user}@` : ""}${h.hostname}${h.port !== 22 ? `:${h.port}` : ""}`;

export const localHostKey = (alias: string) => `local:${alias}`;
export const credHostKey = (id: string) => `cred:${id}`;

export function classifySshCredentialsForDevice(connections: readonly P.ConnectionRecordView[], boundIds: ReadonlySet<string>) {
  const all = connections.filter((i) => i.kind === "ssh");
  const ok = (i: P.ConnectionRecordView) => isSshCredVerified(i) && !boundIds.has(i.id);
  return {
    all, eligible: all.filter(ok), disabledKeys: all.filter((i) => !ok(i)).map((i) => i.id),
    unverifiedCount: all.filter((i) => !boundIds.has(i.id) && !ok(i)).length,
  };
}

export function classifyLocalSshHostsForDevice(hosts: readonly P.LocalSshConfigHost[], boundAliases: ReadonlySet<string>) {
  const isBound = (h: P.LocalSshConfigHost) => Boolean(h.alreadyDeviceId || boundAliases.has(h.alias));
  return {
    all: hosts,
    eligible: hosts.filter((h) => !isBound(h)),
    disabledKeys: hosts.filter(isBound).map((h) => localHostKey(h.alias)),
    isBound,
  };
}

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

export function AddDeviceSshPanel(p: {
  localHosts: readonly P.LocalSshConfigHost[]; localLoading: boolean; localError?: string; onRefreshLocal: () => void;
  connections?: P.ConnectionWorkspaceSnapshot | null; connectionsLoading: boolean;
  boundCredIds: ReadonlySet<string>; boundAliases: ReadonlySet<string>;
  selectedKey: string; onSelectKey: (key: string) => void;
  name: string; rootDir: string; onChangeField: (k: "name" | "rootDir", val: string) => void;
  locked: boolean; busy: boolean; jobRunning: boolean; job?: P.DeviceSshOnboardingJob; now: number;
  cancelling: boolean; onCancelJob: () => void; waiting: boolean; pollError?: string; sshDevId?: string;
  trustPrompt?: LocalSshTrustPrompt; onTrustAndRetry: () => void; onDismissTrust: () => void;
  authFallbackHost?: P.LocalSshConfigHost;
  onOpenCredentials?: (action: "create" | "verify", prefill?: SshCredentialPrefill) => void;
  onSubmit: () => void;
}) {
  useI18n();
  const [query, setQuery] = useState("");
  const local = useMemo(() => classifyLocalSshHostsForDevice(p.localHosts, p.boundAliases), [p.localHosts, p.boundAliases]);
  const cred = useMemo(() => classifySshCredentialsForDevice(p.connections?.connections ?? [], p.boundCredIds), [p.connections?.connections, p.boundCredIds]);

  const q = query.trim().toLowerCase();
  const visibleLocal = useMemo(() => (
    !q ? local.all : local.all.filter((h) =>
      h.alias.toLowerCase().includes(q) || h.hostname.toLowerCase().includes(q) || (h.user?.toLowerCase().includes(q) ?? false))
  ), [local.all, q]);
  const visibleCred = useMemo(() => (
    !q ? cred.all : cred.all.filter((c) =>
      c.name.toLowerCase().includes(q) || (c.host?.toLowerCase().includes(q) ?? false) || (c.username?.toLowerCase().includes(q) ?? false))
  ), [cred.all, q]);

  const disabledKeys = useMemo(() => [
    ...local.disabledKeys,
    ...cred.disabledKeys.map(credHostKey),
  ], [local.disabledKeys, cred.disabledKeys]);

  const selectedLocal = p.selectedKey.startsWith("local:") ? local.all.find((h) => localHostKey(h.alias) === p.selectedKey) : undefined;
  const selectedCred = p.selectedKey.startsWith("cred:") ? cred.all.find((c) => credHostKey(c.id) === p.selectedKey) : undefined;
  const totalCount = local.all.length + cred.all.length;
  const vaultUnavailable = Boolean(p.connections && !p.connections.vault.available);
  const initialLoading = totalCount === 0 && (p.localLoading || (p.connectionsLoading && !p.connections));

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
          <p className="text-xs text-muted">{`${tp.hostname}${tp.port !== 22 ? `:${tp.port}` : ""}`}</p>
          <div className="break-all rounded-2xl bg-surface-secondary p-3 font-mono text-xs text-foreground">{tp.fingerprint}</div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button size="sm" variant="tertiary" isDisabled={Boolean(tp.trusting)} onPress={p.onDismissTrust}>{t("取消", "Cancel")}</Button>
          <Button size="sm" variant="primary" isPending={Boolean(tp.trusting)} isDisabled={Boolean(tp.trusting)} onPress={p.onTrustAndRetry}>
            {t("信任指纹并连接", "Trust fingerprint and connect")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      {p.localError && (
        <StatusAlert
          status="warning" title={p.localError}
          action={actionBtn(t("重试", "Retry"), p.onRefreshLocal, { isDisabled: p.localLoading })}
        />
      )}
      {vaultUnavailable && local.all.length === 0 && (
        <StatusAlert status="warning" title={t("本地凭据库不可用", "Local credential vault unavailable")} />
      )}
      {initialLoading ? statusRow(t("正在读取本机 SSH 主机…", "Loading local SSH hosts…")) : totalCount > 0 ? (
        <form id="kulo-device-ssh" className="kulo-form-stack" onSubmit={onSubmitForm(p.onSubmit)} onKeyDown={guardImeEnter}>
          {totalCount > 6 && (
            <SearchField
              className="kulo-context-field" variant="secondary" fullWidth
              aria-label={t("搜索 SSH 主机", "Search SSH hosts")} value={query} onChange={setQuery} isDisabled={p.locked}
            >
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input placeholder={t("搜索主机名、IP 或用户", "Search host, IP, or user")} />
                <SearchField.ClearButton />
              </SearchField.Group>
            </SearchField>
          )}
          <div className="kulo-list-surface scrollbar max-h-[240px] overflow-y-auto">
            {visibleLocal.length === 0 && visibleCred.length === 0 ? (
              <p className="px-3 py-4 text-center text-sm text-muted">{t("无匹配主机", "No matching hosts")}</p>
            ) : (
              <div>
                <ListBox
                  aria-label={t("SSH 主机列表", "SSH hosts")} selectionMode="single" disallowEmptySelection
                  selectedKeys={p.selectedKey ? new Set([p.selectedKey]) : new Set()}
                  disabledKeys={p.locked ? [...local.all.map((h) => localHostKey(h.alias)), ...cred.all.map((c) => credHostKey(c.id))] : disabledKeys}
                  onSelectionChange={(keys) => {
                    if (keys === "all") return;
                    const first = [...keys][0];
                    if (first !== undefined) p.onSelectKey(String(first));
                  }}
                >
                  {visibleLocal.length > 0 && (
                    <ListBox.Section>
                      <Header className="px-2 py-1 text-xs font-medium text-muted">{t("本机 ~/.ssh", "Local ~/.ssh")}</Header>
                      {visibleLocal.map((h) => {
                        const key = localHostKey(h.alias);
                        const bound = local.isBound(h);
                        const ep = localHostEndpoint(h);
                        const desc = [ep, bound ? t("已接入", "Added") : null].filter(Boolean).join(" · ");
                        return (
                          <ListBox.Item key={key} id={key} textValue={`${h.alias} ${ep}`}>
                            <div className="flex min-w-0 flex-1 flex-col">
                              <Label className="truncate">{h.alias}</Label>
                              <Description className="truncate">{desc}</Description>
                            </div>
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                        );
                      })}
                    </ListBox.Section>
                  )}
                  {visibleLocal.length > 0 && visibleCred.length > 0 && <Separator />}
                  {visibleCred.length > 0 && (
                    <ListBox.Section>
                      <Header className="px-2 py-1 text-xs font-medium text-muted">{t("已保存 SSH 凭据", "Saved SSH credentials")}</Header>
                      {visibleCred.map((c) => {
                        const key = credHostKey(c.id);
                        const ep = sshCredEndpoint(c);
                        const desc = [ep, credTag(c, p.boundCredIds)].filter(Boolean).join(" · ");
                        return (
                          <ListBox.Item key={key} id={key} textValue={`${c.name} ${ep}`}>
                            <div className="flex min-w-0 flex-1 flex-col">
                              <Label className="truncate">{c.name}</Label>
                              {desc && <Description className="truncate">{desc}</Description>}
                            </div>
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                        );
                      })}
                    </ListBox.Section>
                  )}
                </ListBox>
              </div>
            )}
          </div>
          {!p.sshDevId && (
            <div className="flex flex-wrap items-center gap-2">
              {actionBtn(<><KuloIcon name="refresh" size={14} />{t("刷新主机", "Refresh hosts")}</>, p.onRefreshLocal, { isDisabled: p.locked || p.localLoading, isPending: p.localLoading })}
              {p.onOpenCredentials && actionBtn(<><KuloIcon name="add" size={14} />{t("添加 SSH 凭据", "Add SSH credential")}</>, () => openCred("create"), { isDisabled: p.busy || p.jobRunning })}
              {p.onOpenCredentials && cred.unverifiedCount > 0 && actionBtn(t("前往验证", "Verify credentials"), () => openCred("verify"), { isDisabled: p.busy || p.jobRunning })}
            </div>
          )}
          <FoldSection title={t("更多选项", "More options")}>
            <FormField
              label={t("工作目录", "Working directory")} value={p.rootDir} isDisabled={p.locked}
              placeholder={t("使用默认目录", "Use default directory")} spellCheck={false}
              onChange={(v) => p.onChangeField("rootDir", v)}
            />
            <FormField
              label={t("设备名称", "Device name")} value={p.name} isDisabled={p.locked} maxLength={100}
              placeholder={selectedLocal?.alias ?? selectedCred?.name ?? t("自动识别", "Detect automatically")}
              onChange={(v) => p.onChangeField("name", v)}
            />
          </FoldSection>
        </form>
      ) : (
        <div className="flex flex-col items-start gap-3 rounded-[14px] border border-border bg-surface-secondary p-4">
          <span className="text-sm font-medium text-foreground">
            {t("未在 ~/.ssh 找到主机，也尚未添加 SSH 凭据", "No hosts found in ~/.ssh and no SSH credentials added")}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {actionBtn(<><KuloIcon name="refresh" size={14} />{t("刷新主机", "Refresh hosts")}</>, p.onRefreshLocal, { variant: "secondary", isDisabled: p.localLoading, isPending: p.localLoading })}
            {p.onOpenCredentials && actionBtn(<><KuloIcon name="add" size={14} />{t("添加 SSH 凭据", "Add SSH credential")}</>, () => openCred("create"), { variant: "secondary", isDisabled: p.busy || p.jobRunning })}
          </div>
        </div>
      )}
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
