import { useEffect, useState } from "react";
import { Button, Dropdown, Label, Separator } from "@heroui/react";
import { canTargetEnvForExecution, type DeviceInterconnectionView, type EnvNodeDescriptor } from "@kulo/protocol";
import { DeviceName, DevicePresence, formatDeviceLabel, orderDevices, watchDeviceIds } from "../../components/device-identity";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { deviceApi } from "../settings/device-api";

const AUTO = "auto";
export const normalizeTargetDeviceId = (id: string) => (id === AUTO ? "" : id);
export const resolveTargetDeviceFallbackName = (id: string, known?: ReadonlyMap<string, string>) => known?.get(id) ?? id;
export const sortTargetDevices = (envs: readonly EnvNodeDescriptor[], currentDeviceId?: string) => orderDevices(envs, { currentDeviceId, preferHub: true, sortByName: true });

export function ChatTargetDeviceMenu({ envs, selectedDeviceId, connected = false, currentDeviceId, disabled = false, onSelect }: {
  envs: readonly EnvNodeDescriptor[]; selectedDeviceId: string; connected?: boolean; currentDeviceId?: string; disabled?: boolean; onSelect: (deviceId: string) => void;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<DeviceInterconnectionView>();
  const selId = normalizeTargetDeviceId(selectedDeviceId);
  const envKey = envs.map((e) => `${e.id}:${e.name}:${e.online}`).join("|");
  const shouldResolve = connected && currentDeviceId === undefined && (envs.length > 1 || Boolean(selId));

  useEffect(() => {
    if (!shouldResolve) return;
    const ac = new AbortController();
    void deviceApi.get(ac.signal).then(
      (v) => { if (!ac.signal.aborted) setView(v); },
      (e: unknown) => { if (!ac.signal.aborted) console.warn("[KuloTargetDevice] Failed to resolve current device identity", e); },
    );
    return () => ac.abort();
  }, [shouldResolve, envKey]);

  const curId = currentDeviceId ?? (view?.currentDeviceKnown === true ? view.currentDeviceId : undefined);
  const names = new Map(view?.devices.map((d) => [d.id, d.name]) ?? []);
  const watches = watchDeviceIds(view?.devices, envs);
  const selWatch = watches.has(selId);
  const sorted = sortTargetDevices(envs.filter((e) => !watches.has(e.id) && (canTargetEnvForExecution(e) || e.id === selId)).map((e) => ({ ...e, name: names.get(e.id) ?? e.name })), curId);
  const selDev = selId ? sorted.find((e) => e.id === selId) : undefined;
  if (sorted.length <= 1 && !selId) return null;

  const isCur = (id: string) => Boolean(curId && id === curId);
  const fallback = selId ? resolveTargetDeviceFallbackName(selId, names) : "";
  const auto = t("自动", "Auto");
  const aria = t("执行设备", "Target device");
  const label = selWatch ? t("请重新选择设备", "Choose another device") : selDev ? formatDeviceLabel(selDev.name, isCur(selDev.id)) : fallback || auto;
  const title = selId && !selWatch ? `${label} · ${selDev?.online ? t("在线", "Online") : t("离线", "Offline")}` : label;

  const itemCls = "kulo-navigation-menu-item";
  const wrapLabel = "kulo-navigation-menu-label min-w-0 flex-1 whitespace-normal break-words";

  return (
    <Dropdown>
      <Button size="sm" variant={selId ? "secondary" : "ghost"} isDisabled={disabled} className="kulo-window-control kulo-target-device-trigger min-w-0 max-w-36 sm:max-w-56 shrink-0 gap-1.5 px-2" aria-label={aria}>
        <span className="flex min-w-0 items-center gap-1.5" title={title}>
          <KuloIcon name="devices" size={16} className="shrink-0 text-muted" />
          {selDev ? (
            <>
              <span className="hidden min-w-0 items-center sm:flex"><DeviceName name={selDev.name} isCurrent={isCur(selDev.id)} singleLine /></span>
              <DevicePresence online={selDev.online} showOnlineText={false} />
            </>
          ) : (
            <>
              <span className="hidden min-w-0 truncate sm:inline">{selId ? label : auto}</span>
              {selId && !selWatch && <DevicePresence online={false} showOnlineText={false} />}
            </>
          )}
          <KuloIcon name="chevron-down" size={14} className="hidden shrink-0 text-muted sm:inline" />
        </span>
      </Button>
      <Dropdown.Popover placement="bottom end" className="w-72 max-w-[calc(100vw-2rem)]">
        <Dropdown.Menu
          className="kulo-navigation-menu" aria-label={aria} selectionMode="single"
          selectedKeys={selWatch ? [] : [selId ? `device:${selId}` : AUTO]}
          disabledKeys={sorted.filter((e) => !e.online && e.id !== selId).map((e) => `device:${e.id}`)}
          onAction={(k) => onSelect(String(k) === AUTO ? "" : String(k).slice(7))}
        >
          <Dropdown.Item id={AUTO} textValue={auto} className={itemCls}><Dropdown.ItemIndicator /><Label className="kulo-navigation-menu-label">{auto}</Label></Dropdown.Item>
          <Separator />
          {selId && !selDev && !selWatch && (
            <Dropdown.Item id={`device:${selId}`} textValue={fallback} className={itemCls}>
              <Dropdown.ItemIndicator /><Label className={wrapLabel}>{fallback}</Label><DevicePresence online={false} className="ml-auto" />
            </Dropdown.Item>
          )}
          {sorted.map((d) => (
            <Dropdown.Item key={d.id} id={`device:${d.id}`} textValue={formatDeviceLabel(d.name, isCur(d.id))} className={itemCls}>
              <Dropdown.ItemIndicator />
              <Label className={wrapLabel}><DeviceName name={d.name} isCurrent={isCur(d.id)} /></Label>
              <DevicePresence online={d.online} className="ml-auto" />
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
