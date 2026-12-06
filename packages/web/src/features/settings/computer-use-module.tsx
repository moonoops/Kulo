import { useRef, useState } from "react";
import { Chip, Table } from "@heroui/react";
import type { ComputerUseSettings, EnvNodeDescriptor } from "@kulo/protocol";
import { SettingsTable, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId, useMonotonicSnapshot, useSettingsBlockDraft } from "../../lib/async-hooks";
import { SettingsList, SettingsSection } from "./settings-layout";
import { actionBtn, bindMapRef, emptyTableState, focusLater, statusChip, TableCols, td } from "./settings-shared-utils";

export interface ComputerUseSnapshotState { revision: number; computerUse: ComputerUseSettings }
const PLATFORMS: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };
const DEFAULT_CU: ComputerUseSettings = { browserEnabled: true, desktopEnabled: true };

export const acceptComputerUseState = (prev: ComputerUseSnapshotState | null, next: ComputerUseSnapshotState): ComputerUseSnapshotState =>
  !prev || next.revision > prev.revision ? next : prev;

type Props = { state: ComputerUseSnapshotState | null; envs: EnvNodeDescriptor[]; connected: boolean; disabled?: boolean; onRefresh: () => void };
export const ComputerUseModule = (props: Props) => <ComputerUseWorkspace key={props.state === null ? "unloaded" : "loaded"} {...props} />;

function ComputerUseWorkspace({ state: incoming, envs, connected, disabled = false, onRefresh }: Props) {
  useI18n();
  const [state, accept] = useMonotonicSnapshot(incoming, (prev, next) => (next ? acceptComputerUseState(prev, next) : prev));
  const [pendingTarget, setPendingTarget] = useState<"browser" | "desktop" | null>(null);
  const switches = useRef(new Map<"browser" | "desktop", HTMLElement>());
  const block = useSettingsBlockDraft<ComputerUseSettings, ComputerUseSnapshotState>({
    serverRevision: state?.revision ?? 0,
    serverValue: state?.computerUse ?? DEFAULT_CU,
    extract: (s) => ({ revision: s.revision, value: s.computerUse }),
    save: async (expectedRevision, next) => ({
      settings: await kuloRest.updateComputerUse({ ...next, expectedRevision, commandId: generateClientId("computer-use") }),
    }),
    onSettingsUpdated: (next) => {
      accept(next);
      onRefresh();
    },
    fallbackError: t("电脑操控设置保存失败，请重试。", "Failed to save Computer Use settings."),
  });

  const current = state?.computerUse ?? DEFAULT_CU;
  const blocked = !connected || disabled || !state || block.busy;
  const computers = envs.filter((env) => env.executionKind !== "native-device");

  const toggle = async (target: "browser" | "desktop", enabled: boolean) => {
    if (!state || !connected || disabled || block.busy) return;
    setPendingTarget(target);
    const next = { ...current, [target === "browser" ? "browserEnabled" : "desktopEnabled"]: enabled };
    const saved = await block.saveDraft(next, state.revision);
    if (!saved) onRefresh();
    setPendingTarget(null);
    focusLater(() => switches.current.get(target)?.querySelector<HTMLInputElement>("input")?.focus());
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
    <div className="flex min-w-0 flex-col gap-6" aria-busy={block.busy || undefined}>
      <SettingsSection title={t("电脑操控", "Computer Use")}>
        {block.error && (
          <StatusAlert status="danger" action={actionBtn(t("刷新", "Refresh"), onRefresh, { isDisabled: !connected || disabled || block.busy })}>
            {block.error}
          </StatusAlert>
        )}
        {!state ? emptyTableState({ hasData: false, connected: true, emptyLabel: "", loadLabel: t("加载电脑操控设置", "Loading Computer Use settings") }) : (
          <SettingsList label={t("电脑操控开关", "Computer Use controls")}>
            {controls.map(([id, selected, cap, zh, en]) => (
              <div key={id} ref={bindMapRef(switches, id)}>
                <SwitchRow
                  label={t(zh, en)} ariaLabel={t(`启用${zh}`, `Enable ${en.toLowerCase()}`)} labelAction={statusChip(...statusOf(selected, cap))}
                  isSelected={selected} isDisabled={blocked} isPending={pendingTarget === id} onChange={(on) => void toggle(id, on)}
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
