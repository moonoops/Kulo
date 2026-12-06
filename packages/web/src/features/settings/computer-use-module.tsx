import { useRef, type ReactNode } from "react";
import { Chip, Table } from "@heroui/react";
import type { ComputerUseSettings, EnvNodeDescriptor } from "@kulo/protocol";
import { SettingsTable, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId } from "../../lib/async-hooks";
import { SettingsList, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import {
  actionBtn, bindMapRef, cellCls, emptyTableState, focusLater, statusChip, TableCols, useKeyedAction, useMonotonicSnapshot,
} from "./settings-shared-utils";

export interface ComputerUseSnapshotState { revision: number; computerUse: ComputerUseSettings }
const PLATFORMS: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };
export const td = (k: string, c: ReactNode) => <Table.Cell className={cellCls(k)}>{c}</Table.Cell>;
export const is409 = (c: unknown) => c instanceof KuloApiError && c.status === 409;
export function runSnap<T>(
  act: ReturnType<typeof useKeyedAction>, accept: (next: T) => void, onRefresh: () => void, op: string, work: () => Promise<T>,
  o?: { onDone?: (next: T) => void; onErr?: (msg: string, c: unknown) => void; onFinally?: () => void; keep?: boolean },
) {
  void act.run(op, async () => {
    const next = await work();
    if (!act.mounted.current) return;
    accept(next);
    act.setError(undefined);
    onRefresh();
    o?.onDone?.(next);
  }, {
    keepError: o?.keep, onFinally: o?.onFinally,
    onError: o?.onErr ?? ((msg) => {
      act.setError(msg);
      onRefresh();
    }),
  });
}
export const acceptComputerUseState = (prev: ComputerUseSnapshotState | null, next: ComputerUseSnapshotState): ComputerUseSnapshotState =>
  !prev || next.revision > prev.revision ? next : prev;
type Props = { state: ComputerUseSnapshotState | null; envs: EnvNodeDescriptor[]; connected: boolean; disabled?: boolean; onRefresh: () => void };
export const ComputerUseModule = (props: Props) => <ComputerUseWorkspace key={props.state === null ? "unloaded" : "loaded"} {...props} />;

function ComputerUseWorkspace({ state: incoming, envs, connected, disabled = false, onRefresh }: Props) {
  useI18n();
  const [state, accept] = useMonotonicSnapshot(incoming, (prev, next) => (next ? acceptComputerUseState(prev, next) : prev));
  const act = useKeyedAction(t("电脑操控设置保存失败，请重试。", "Failed to save Computer Use settings."));
  const switches = useRef(new Map<"browser" | "desktop", HTMLElement>());
  useSettingsPending(Boolean(act.busy));

  const current = state?.computerUse ?? { browserEnabled: true, desktopEnabled: true };
  const blocked = !connected || disabled || !state || Boolean(act.busy);
  const computers = envs.filter((env) => env.executionKind !== "native-device");

  const toggle = (target: "browser" | "desktop", enabled: boolean) => {
    if (!state || !connected || disabled) return;
    const next = { ...current, [target === "browser" ? "browserEnabled" : "desktopEnabled"]: enabled };
    runSnap(act, accept, onRefresh, target,
      () => kuloRest.updateComputerUse({ ...next, expectedRevision: state.revision, commandId: generateClientId("computer-use") }),
      { onFinally: () => { if (act.mounted.current) focusLater(() => switches.current.get(target)?.querySelector<HTMLInputElement>("input")?.focus()); } });
  };
  const statusOf = (on: boolean, cap: string): readonly [string, "default" | "success" | "warning"] => !on
    ? [t("已停用", "Disabled"), "default"] : !computers.length ? [t("已启用", "Enabled"), "success"]
    : computers.some((e) => e.online && e.capabilities.includes(cap)) ? [t("可用", "Ready"), "success"]
    : [t("设备未就绪", "Device unavailable"), "warning"];
  const controls = [
    ["browser", current.browserEnabled, "agent-browser", "浏览器操控", "Browser control"],
    ["desktop", current.desktopEnabled, "agent-desktop", "桌面操控", "Desktop control"],
  ] as const;
  const cols = [
    ["name", t("设备", "Device"), "primary", true], ["platform", t("系统", "Platform"), "meta"],
    ["capabilities", t("支持能力", "Capabilities"), "meta"], ["status", t("状态", "Status"), "meta"],
  ] as const;

  const renderDevice = (env: EnvNodeDescriptor) => {
    const caps = ([["agent-browser", t("浏览器", "Browser")], ["agent-desktop", t("桌面", "Desktop")]] as const).filter(([c]) => env.capabilities.includes(c));
    return (
      <Table.Row key={env.id} id={env.id} textValue={env.name}>
        {td("primary", <span className="kulo-item-title">{env.name}</span>)}
        {td("meta", <span className="text-sm">{PLATFORMS[env.platform] ?? env.platform}</span>)}
        {td("meta", caps.length
          ? <div className="flex flex-wrap gap-1">{caps.map(([, l]) => <Chip key={l} size="sm" variant="tertiary">{l}</Chip>)}</div>
          : <span className="text-sm text-muted">—</span>)}
        {td("meta", statusChip(env.online ? t("在线", "Online") : t("离线", "Offline"), env.online ? "success" : "default"))}
      </Table.Row>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-6" aria-busy={Boolean(act.busy) || undefined}>
      <SettingsSection title={t("电脑操控", "Computer Use")}>
        {act.error && (
          <StatusAlert status="danger" action={actionBtn(t("刷新", "Refresh"), onRefresh, { isDisabled: !connected || disabled || Boolean(act.busy) })}>
            {act.error}
          </StatusAlert>
        )}
        {!state ? emptyTableState({ hasData: false, connected: true, emptyLabel: "", loadLabel: t("加载电脑操控设置", "Loading Computer Use settings") }) : (
          <SettingsList label={t("电脑操控开关", "Computer Use controls")}>
            {controls.map(([id, selected, cap, zh, en]) => (
              <div key={id} ref={bindMapRef(switches, id)}>
                <SwitchRow
                  label={t(zh, en)} ariaLabel={t(`启用${zh}`, `Enable ${en.toLowerCase()}`)} labelAction={statusChip(...statusOf(selected, cap))}
                  isSelected={selected} isDisabled={blocked} isPending={act.busy === id} onChange={(on) => toggle(id, on)}
                />
              </div>
            ))}
          </SettingsList>
        )}
      </SettingsSection>
      <SettingsSection title={t("执行设备", "Execution devices")}>
        <SettingsTable
          ariaLabel={t("电脑操控设备列表", "Computer Use devices")} className="kulo-capabilities-table"
          emptyState={<div className="kulo-table-empty-state">{t("暂无电脑设备", "No computer devices")}</div>} columns={<TableCols cols={cols} />}
        >
          {computers.map(renderDevice)}
        </SettingsTable>
      </SettingsSection>
    </div>
  );
}
