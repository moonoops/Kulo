import { useEffect, useMemo, useState } from "react";
import { Button, Description, Label, ListBox, SearchField } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { orderDevices } from "../../components/device-identity";
import { SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAbortableResource, useCurrentDeviceId } from "../../lib/async-hooks";
import { localHostEndpoint } from "./add-device-ssh-panel";
import { distinctLabels } from "./option-labels";
import { loadingRow, Note } from "./settings-shared-utils";

export function useSshDeviceHosts(opts: {
  envs?: readonly P.EnvNodeDescriptor[];
  currentDeviceId?: string;
  connected: boolean;
  open: boolean;
}) {
  const { t } = useI18n();
  const computers = useMemo(
    () => (opts.envs ?? []).filter((e) => e.executionKind !== "native-device"),
    [opts.envs],
  );
  const { deviceId } = useCurrentDeviceId({
    enabled: opts.open && opts.connected && computers.length > 1 && !opts.currentDeviceId,
  });
  const devices = useMemo(
    () => orderDevices(computers, { currentDeviceId: opts.currentDeviceId ?? deviceId ?? undefined, preferHub: true }),
    [computers, opts.currentDeviceId, deviceId],
  );
  const labels = useMemo(() => distinctLabels(devices, (d) => d.name, (d) => d.id), [devices]);
  const deviceOptions = useMemo(
    () => devices.map((d) => ({
      value: d.id,
      label: d.online ? labels.get(d.id)! : [labels.get(d.id)!, t("离线", "Offline")].join(" · "),
    })),
    [devices, labels, t],
  );
  const [picked, setPicked] = useState<string>();
  useEffect(() => {
    if (!opts.open) setPicked(undefined);
  }, [opts.open]);
  const selected = devices.find((d) => d.id === picked) ?? devices.find((d) => d.online) ?? devices[0];
  const selectedId = selected?.id ?? "";
  const scope = computers.length ? selectedId : undefined;
  const enabled = opts.open && opts.connected && (!computers.length || Boolean(selected?.online));
  const [requestScope, setRequestScope] = useState(scope);

  const res = useAbortableResource(
    (signal) => {
      setRequestScope(scope);
      return kuloRest.listSshConfigHosts(scope, signal);
    },
    [scope, opts.open],
    {
      enabled,
      fallbackError: t("未能读取 ~/.ssh 配置，请重试。", "Could not load ~/.ssh config. Try again."),
      keepPreviousOnReload: false,
    },
  );
  const changing = enabled && requestScope !== scope;
  const data = !changing && (!scope || selected?.online) ? res.data : null;
  const loading = enabled && (changing || res.loading || (!res.data && !res.error));
  const hosts = data?.hosts ?? [];
  const sshSupported = data ? data.sshSupported : true;
  const unsupportedReason = data?.unsupportedReason;
  const resolvedEnvId = data?.envId ?? selectedId;
  const resolvedDeviceName = data?.deviceName ?? (selected ? labels.get(selected.id) ?? selected.name : "");

  const reload = () => {
    if (opts.connected && !res.loading && (!scope || selected?.online)) void res.reload();
  };

  return {
    devices, deviceOptions, selected, selectedId, resolvedEnvId, resolvedDeviceName,
    pick: setPicked, hosts, sshSupported, unsupportedReason, loading,
    error: changing || selected?.online === false ? null : res.error,
    reload,
  };
}

function unsupportedText(reason: P.DeviceSshConfigHostsResponse["unsupportedReason"], t: ReturnType<typeof useI18n>["t"]) {
  if (reason === "windows") return t("此设备为 Windows 系统，暂不支持读取 ~/.ssh 配置。", "Reading ~/.ssh config is not supported on Windows.");
  if (reason === "upgrade_required") return t("请先更新此设备上的 Kulo 以读取 ~/.ssh 配置。", "Update Kulo on this device to read ~/.ssh config.");
  return t("此设备暂不支持读取 ~/.ssh 配置。", "This device does not support reading ~/.ssh config.");
}

export function SshDeviceHostPicker(p: {
  picker: ReturnType<typeof useSshDeviceHosts>;
  connected: boolean;
  disabled: boolean;
  selectedAlias: string;
  onDeviceChange: (envId: string) => void;
  onSelectHost: (envId: string, deviceName: string, host: P.LocalSshConfigHost) => void;
}) {
  const { t } = useI18n();
  const { picker } = p;
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const visible = useMemo(() => (
    !q ? picker.hosts : picker.hosts.filter((h) =>
      h.alias.toLowerCase().includes(q)
      || h.hostname.toLowerCase().includes(q)
      || (h.user?.toLowerCase().includes(q) ?? false))
  ), [picker.hosts, q]);
  const disabledKeys = useMemo(
    () => (p.disabled ? picker.hosts.map((h) => h.alias) : picker.hosts.filter((h) => Boolean(h.matchedConnectionId)).map((h) => h.alias)),
    [picker.hosts, p.disabled],
  );
  const offline = picker.selected?.online === false;
  const selectedKeys = p.selectedAlias && picker.hosts.some((h) => h.alias === p.selectedAlias && !h.matchedConnectionId)
    ? [p.selectedAlias] : [];

  return (
    <div className="kulo-form-stack">
      {picker.devices.length > 0 && (
        <SelectField
          label={t("设备", "Device")} variant="secondary" layout="form"
          value={picker.selectedId || null} isDisabled={p.disabled}
          options={picker.deviceOptions}
          onChange={(id) => {
            if (id === picker.selectedId) return;
            setQuery("");
            picker.pick(id);
            p.onDeviceChange(id);
          }}
        />
      )}
      {!p.connected ? (
        <StatusAlert status="warning">{t("与中枢连接已断开", "Disconnected from the hub")}</StatusAlert>
      ) : offline ? (
        <Note>{t("设备离线", "Device offline")}</Note>
      ) : picker.loading && !picker.hosts.length ? (
        loadingRow(t("正在读取 ~/.ssh 配置…", "Loading ~/.ssh config…"))
      ) : picker.error ? (
        <StatusAlert
          status="danger"
          action={<Button size="sm" variant="ghost" isDisabled={p.disabled} onPress={picker.reload}>{t("重试", "Retry")}</Button>}
        >
          {picker.error}
        </StatusAlert>
      ) : !picker.sshSupported ? (
        <Note>{unsupportedText(picker.unsupportedReason, t)}</Note>
      ) : !picker.hosts.length ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Note>{t("该设备未检测到 ~/.ssh 主机配置。", "No hosts found in ~/.ssh on this device.")}</Note>
          <Button size="sm" variant="ghost" isDisabled={p.disabled} isPending={picker.loading} onPress={picker.reload}>
            <KuloIcon name="refresh" size={14} />{t("刷新", "Refresh")}
          </Button>
        </div>
      ) : (
        <div className="kulo-form-field">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm text-foreground">{t("~/.ssh 主机", "~/.ssh hosts")}</span>
            <Button size="sm" variant="ghost" isDisabled={p.disabled} isPending={picker.loading} onPress={picker.reload}>
              <KuloIcon name="refresh" size={14} />{t("刷新", "Refresh")}
            </Button>
          </div>
          {picker.hosts.length > 6 && (
            <SearchField
              className="kulo-context-field" variant="secondary" fullWidth
              aria-label={t("搜索 SSH 主机", "Search SSH hosts")} value={query} onChange={setQuery} isDisabled={p.disabled}
            >
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input placeholder={t("搜索主机名、IP 或用户", "Search host, IP, or user")} />
                <SearchField.ClearButton aria-label={t("清空搜索", "Clear search")} />
              </SearchField.Group>
            </SearchField>
          )}
          <div className="kulo-list-surface scrollbar max-h-[min(36dvh,240px)] overflow-y-auto overscroll-contain">
            {visible.length === 0 ? (
              <p className="px-3 py-4 text-center text-sm text-muted">{t("无匹配主机", "No matching hosts")}</p>
            ) : (
              <ListBox
                aria-label={t("SSH 主机列表", "SSH hosts")} selectionMode="single" disallowEmptySelection
                selectedKeys={selectedKeys} disabledKeys={disabledKeys}
                onSelectionChange={(keys) => {
                  if (p.disabled || keys === "all" || !keys.size) return;
                  const alias = String([...keys][0]);
                  const host = picker.hosts.find((h) => h.alias === alias);
                  if (host && !host.matchedConnectionId) {
                    p.onSelectHost(picker.resolvedEnvId, picker.resolvedDeviceName, host);
                  }
                }}
              >
                {visible.map((h) => {
                  const ep = localHostEndpoint(h);
                  const added = Boolean(h.matchedConnectionId);
                  return (
                    <ListBox.Item key={h.alias} id={h.alias} textValue={`${h.alias} ${ep}`} className="aria-selected:bg-accent/10">
                      <div className="flex min-w-0 flex-1 flex-col">
                        <Label className="truncate">{h.alias}</Label>
                        <Description className="truncate">{ep}</Description>
                      </div>
                      {added && <span className="kulo-item-description shrink-0">{t("已添加", "Added")}</span>}
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  );
                })}
              </ListBox>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
