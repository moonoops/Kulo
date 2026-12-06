import { useCallback, useEffect, useRef, useState } from "react";
import type { BuiltinMemoryStateView as State } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId } from "../../lib/async-hooks";
import { builtinMemoryApi, publishBuiltinMemoryState, subscribeBuiltinMemoryState } from "./builtin-memory-api";
import { SettingsList, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn, statusChip, useDirtyEffect, useKeyedAction } from "./settings-shared-utils";

const DEF: State = {
  enabled: true, revision: 1, clearTargetEpoch: 0, appliedClearEpoch: 0, engineEpoch: 1, clearedAt: null, supersededByHindsight: false,
};
type LoadStatus = "ready" | "loading" | "error" | "forbidden";

export function BuiltinMemorySection({ connected = true, hindsightEnabled = false, initialState, onBusyChange }: {
  connected?: boolean; hindsightEnabled?: boolean; initialState?: State; onBusyChange?: (busy: boolean) => void;
}) {
  useI18n();
  const [ui, setUi] = useState<{ state: State; status: LoadStatus; cleared: boolean; confirmOp: string | null }>(() => ({
    state: initialState ?? { ...DEF, supersededByHindsight: hindsightEnabled },
    status: initialState ? "ready" : "loading", cleared: false, confirmOp: null,
  }));
  const patchUi = (p: Partial<typeof ui>) => setUi((u) => ({ ...u, ...p }));
  const act = useKeyedAction();
  const focusRef = useRef<HTMLElement | null>(null);
  const busy = Boolean(act.busy);
  useSettingsPending(busy);
  useDirtyEffect(busy, onBusyChange);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const state = await builtinMemoryApi.getState(signal);
      setUi((u) => ({ ...u, state, status: "ready" }));
      act.setError(undefined);
    } catch (c) {
      if (signal?.aborted) return;
      setUi((u) => ({ ...u, status: c instanceof KuloApiError && c.status === 403 ? "forbidden" : "error" }));
      act.setError(formatRedactedError(c, t("读取内置记忆状态失败", "Failed to load built-in memory state")));
    }
  }, [act.setError]);
  useEffect(() => {
    if (!connected || initialState) return;
    const ctrl = new AbortController();
    void refresh(ctrl.signal);
    return () => ctrl.abort();
  }, [connected, hindsightEnabled, initialState, refresh]);
  useEffect(() => subscribeBuiltinMemoryState((next) => setUi((u) => ({
    ...u, status: "ready",
    state: next.revision >= u.state.revision || next.supersededByHindsight !== u.state.supersededByHindsight ? next : u.state,
  }))), []);
  useEffect(() => {
    if (busy || !focusRef.current || document.activeElement !== document.body) return;
    focusRef.current.focus();
    focusRef.current = null;
  }, [busy]);

  const { state, status, cleared, confirmOp } = ui;
  const ready = status === "ready";
  const superseded = ready ? state.supersededByHindsight : hindsightEnabled;
  const active = ready && state.enabled && !superseded && !state.blocked;
  const locked = !connected || !ready || busy;
  const mutate = (kind: "enabled" | "clear", task: () => Promise<State>, fb: string, done?: () => void) =>
    void act.run(kind, async () => {
      const updated = await task();
      patchUi({ state: updated });
      publishBuiltinMemoryState(updated);
      done?.();
    }, {
      onError: (_, c) => {
        if (c instanceof KuloApiError && c.status === 409) {
          void refresh();
          if (kind === "clear") patchUi({ confirmOp: null });
        }
        act.setError(formatRedactedError(c, fb));
      },
    });
  const badge = superseded ? statusChip(t("由 Hindsight 接管", "Managed by Hindsight"))
    : status === "loading" ? undefined
      : !ready || state.blocked ? statusChip(t("暂不可用", "Unavailable"), "warning")
        : statusChip(active ? t("已启用", "Enabled") : t("未启用", "Disabled"), active ? "success" : "default");
  const captureFocus = () => { focusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; };
  const clearLabel = t("清空内置记忆", "Clear built-in memory");
  const clearDesc = t(
    "将永久清空个人及项目共享的内置长期记忆。聊天记录、近期工作、身份约定、协作关系及外部 Hindsight 服务会保留。",
    "Permanently clears personal and shared project built-in long-term memory. "
      + "Chat history, recent work, identity agreement, working relationship, and external Hindsight services will be kept.",
  );
  return (
    <div className="kulo-settings-form gap-4" aria-busy={busy || undefined}>
      <SettingsSection title={t("内置记忆", "Built-in memory")} status={badge}>
        <SettingsList label={t("内置记忆选项", "Built-in memory options")}>
          <SwitchRow
            label={t("启用内置记忆", "Enable built-in memory")} ariaLabel={t("启用内置记忆", "Enable built-in memory")}
            isSelected={ready && state.enabled} isDisabled={locked || superseded} isPending={act.busy === "enabled"}
            onChange={(enabled) => {
              if (locked || superseded) return;
              captureFocus();
              patchUi({ cleared: false });
              mutate("enabled", () => builtinMemoryApi.setEnabled({ enabled, expectedRevision: state.revision }),
                t("更新内置记忆开关失败", "Failed to update built-in memory setting"));
            }}
          />
          <div className="kulo-settings-row kulo-settings-row--toggle">
            <span className="kulo-field-label text-sm font-normal text-foreground">{t("本地长期记忆", "Local long-term memory")}</span>
            <div className="justify-self-end">
              {actionBtn(clearLabel, () => {
                if (locked) return;
                captureFocus();
                act.setError(undefined);
                patchUi({ cleared: false, confirmOp: generateClientId("bm-clear") });
              }, { variant: "secondary", isDisabled: locked, isPending: act.busy === "clear" })}
            </div>
          </div>
        </SettingsList>
      </SettingsSection>
      {!confirmOp && act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
      {!act.error && cleared && <StatusAlert status="success" role="status">{t("内置记忆已清空", "Built-in memory cleared")}</StatusAlert>}
      <ConfirmDialog
        open={confirmOp !== null} status="danger" isPending={act.busy === "clear"}
        title={t("清空内置记忆？", "Clear built-in memory?")} confirmLabel={clearLabel}
        description={<div className="flex flex-col gap-3"><p className="m-0">{clearDesc}</p>{act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}</div>}
        onCancel={() => {
          if (act.busy === "clear") return;
          act.setError(undefined);
          patchUi({ confirmOp: null });
        }}
        onConfirm={() => {
          if (locked || !confirmOp) return;
          mutate("clear", () => builtinMemoryApi.clear({ confirm: true, expectedEpoch: state.clearTargetEpoch, operationId: confirmOp }),
            t("清空内置记忆失败", "Failed to clear built-in memory"), () => patchUi({ confirmOp: null, cleared: true }));
        }}
      />
    </div>
  );
}
