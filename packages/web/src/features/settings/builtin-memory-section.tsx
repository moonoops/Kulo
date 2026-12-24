import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BuiltinMemoryClearRequest as ClearReq, BuiltinMemoryEnabledRequest as EnabledReq,
  BuiltinMemoryStateView as State, KuloSettingsView, RawRagStateView,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, rest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { createMiniEventBus, formatRedactedError, generateClientId, useDirtyEffect, useKeyedAction, useSettingsBlockDraft } from "../../lib/async-hooks";
import { useCollaboration } from "../collaboration/context";
import { useSettingsPending } from "./settings-save-activity";
import { MemoryHistoryRow } from "./memory-history-row";
import { MemoryRawRagRow } from "./memory-rawrag-row";
import { SettingsList, SettingsSection } from "./settings-layout";
import { actionBtn, is409, statusChip } from "./settings-shared-utils";

export const BUILTIN_MEMORY_CHANGED_EVENT = "kulo:builtin-memory-changed";
const bmBus = createMiniEventBus<{ changed: State }>();
export const publishBuiltinMemoryState = (s: State) => bmBus.emit("changed", s);
export function subscribeBuiltinMemoryState(fn: (s: State) => void): () => void {
  const off = bmBus.on("changed", fn);
  if (typeof window === "undefined") return off;
  const onWin = ({ detail }: CustomEvent<State>) => {
    if (detail && typeof detail.revision === "number") fn(detail);
  };
  window.addEventListener(BUILTIN_MEMORY_CHANGED_EVENT, onWin as EventListener);
  return () => {
    off();
    window.removeEventListener(BUILTIN_MEMORY_CHANGED_EVENT, onWin as EventListener);
  };
}
const BM_BASE = "/api/builtin-memory";
export const builtinMemoryApi = {
  getState: (signal?: AbortSignal) => rest.get<State>(BM_BASE, signal ? { signal } : undefined),
  setEnabled: (b: EnabledReq) => rest.post<State>(`${BM_BASE}/enabled`, b),
  clear: (b: ClearReq) => rest.post<State>(`${BM_BASE}/clear`, b),
};

const DEF: State = {
  enabled: true, revision: 1, clearTargetEpoch: 0, appliedClearEpoch: 0, engineEpoch: 1, clearedAt: null,
};
type LoadStatus = "ready" | "loading" | "error" | "forbidden";

export function BuiltinMemorySection({ connected = true, settings, initialState, initialRawRag, onBusyChange, onOpenModels }: {
  connected?: boolean; settings?: KuloSettingsView | null; initialState?: State; initialRawRag?: RawRagStateView;
  onBusyChange?: (busy: boolean) => void; onOpenModels?: () => void;
}) {
  useI18n();
  const { reload: reloadAgents } = useCollaboration();
  const [state, setState] = useState<State>(() => initialState ?? DEF);
  const [ui, setUi] = useState<{ status: LoadStatus; cleared: boolean; confirmOp: string | null }>({
    status: initialState ? "ready" : "loading", cleared: false, confirmOp: null,
  });
  const patchUi = (p: Partial<typeof ui>) => setUi((u) => ({ ...u, ...p }));
  const focusRef = useRef<HTMLElement | null>(null);
  const clearAct = useKeyedAction(t("清空内置记忆失败", "Failed to clear built-in memory"));
  const block = useSettingsBlockDraft<boolean, State>({
    serverRevision: state.revision, serverValue: state.enabled,
    extract: (s) => ({ revision: s.revision, value: s.enabled }),
    reload: () => builtinMemoryApi.getState(),
    save: async (expectedRevision, enabled) => ({ settings: await builtinMemoryApi.setEnabled({ enabled, expectedRevision }) }),
    onSettingsUpdated: (next) => {
      setState(next);
      publishBuiltinMemoryState(next);
    },
    fallbackError: t("更新内置记忆开关失败", "Failed to update built-in memory setting"),
  });
  const clearing = clearAct.busy === "clear", busy = block.busy || clearing;
  const err = block.error ?? clearAct.error;
  useDirtyEffect(busy, onBusyChange);
  useSettingsPending(busy);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await builtinMemoryApi.getState(signal);
      if (signal?.aborted) return;
      setState((current) => next.revision >= current.revision ? next : current);
      setUi((u) => ({ ...u, status: "ready" }));
      block.setError(null);
    } catch (c) {
      if (signal?.aborted) return;
      setUi((u) => ({ ...u, status: c instanceof KuloApiError && c.status === 403 ? "forbidden" : "error" }));
      block.setError(formatRedactedError(c, t("读取内置记忆状态失败", "Failed to load built-in memory state")));
    }
  }, [block.setError]);

  useEffect(() => {
    if (!connected || initialState) return;
    const ctrl = new AbortController();
    void refresh(ctrl.signal);
    return () => ctrl.abort();
  }, [connected, initialState, refresh]);

  useEffect(() => subscribeBuiltinMemoryState((next) => {
    setState((cur) => (next.revision >= cur.revision ? next : cur));
    setUi((u) => ({ ...u, status: "ready" }));
  }), []);

  useEffect(() => {
    if (busy || !focusRef.current || document.activeElement !== document.body) return;
    focusRef.current.focus();
    focusRef.current = null;
  }, [busy]);

  useEffect(() => { if (block.conflict) void refresh(); }, [block.conflict, refresh]);

  const { status, cleared, confirmOp } = ui;
  const ready = status === "ready";
  const active = ready && state.enabled && !state.blocked, locked = !connected || !ready || busy;
  const badge = status !== "loading" && (!ready || state.blocked) ? statusChip(t("暂不可用", "Unavailable"), "warning") : undefined;
  const captureFocus = () => { focusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; };
  const clearLabel = t("清除记忆", "Clear memory");
  const clearDesc = t(
    "将永久清除个人、项目和所有 Agent 的记忆。原话引用会失效，依赖记忆的任务会暂停。保留聊天记录、身份约定、用户偏好和独立计划。已分享给第三方的副本不受影响。",
    "Permanently clears personal, project and Agent memories. References will expire and dependent tasks will pause. Chats, instructions, user preferences and independent schedules stay. Copies shared with third parties are unaffected.",
  );

  const runClear = () => {
    if (locked || !confirmOp) return;
    block.setError(null);
    void clearAct.run("clear", async () => {
      const updated = await builtinMemoryApi.clear({ confirm: true, expectedEpoch: state.clearTargetEpoch, operationId: confirmOp });
      setState(updated);
      publishBuiltinMemoryState(updated);
      void reloadAgents();
      patchUi({ confirmOp: null, cleared: true });
    }, {
      onError: (msg, c) => {
        if (is409(c)) {
          void refresh();
          patchUi({ confirmOp: null });
        }
        clearAct.setError(msg);
      },
    });
  };

  return (
    <div className="kulo-settings-stack gap-4" aria-busy={busy || undefined}>
      <SettingsSection title={t("记忆", "Memory")} status={badge}>
        <SettingsList label={t("记忆选项", "Memory options")}>
          <SwitchRow
            label={t("启用记忆", "Enable memory")} ariaLabel={t("启用记忆", "Enable memory")}
            isSelected={ready && state.enabled} isDisabled={locked || state.replicaPaused} isPending={block.saving}
            onChange={(enabled) => {
              if (locked) return;
              captureFocus();
              patchUi({ cleared: false });
              clearAct.setError(undefined);
              void block.saveDraft(enabled, state.revision);
            }}
          />
          {active && connected && <MemoryHistoryRow key={"history-" + state.engineEpoch} disabled={locked} />}
          {active && connected && (
            <MemoryRawRagRow
              key={"rawrag-" + state.engineEpoch}
              disabled={locked}
              settings={settings}
              initialData={initialRawRag}
              onOpenModels={onOpenModels}
            />
          )}
          <div className="kulo-settings-row kulo-settings-row--toggle">
            <span className="kulo-field-label text-sm font-normal text-foreground">{t("本地记忆", "Local memory")}</span>
            <div className="justify-self-end">
              {actionBtn(clearLabel, () => {
                if (locked) return;
                captureFocus();
                block.setError(null);
                clearAct.setError(undefined);
                patchUi({ cleared: false, confirmOp: generateClientId("bm-clear") });
              }, { variant: "secondary", isDisabled: locked, isPending: clearing })}
            </div>
          </div>
        </SettingsList>
      </SettingsSection>
      {state.replicaPaused && <StatusAlert status="warning">{t(
        "备机接管后无法核对最新授权，记忆和原话检索已暂停。清空内置记忆可重新开始，聊天记录保留。",
        "The standby could not verify recent permissions. Memory and chat search are paused. Clear built-in memory to start over and keep chat records.",
      )}</StatusAlert>}
      {!confirmOp && err && <StatusAlert status="danger" action={status === "error" && connected && actionBtn(
        t("重试", "Retry"), () => void refresh(), { variant: "secondary" },
      )}>{err}</StatusAlert>}
      {!err && cleared && <StatusAlert status="success" role="status" title={t("内置记忆已清空", "Built-in memory cleared")} />}
      <ConfirmDialog
        open={confirmOp !== null} status="danger" isPending={clearing}
        title={t("清除记忆？", "Clear memory?")} confirmLabel={clearLabel}
        description={<div className="flex flex-col gap-3"><p className="m-0">{clearDesc}</p>{err && <StatusAlert status="danger">{err}</StatusAlert>}</div>}
        isConfirmDisabled={locked}
        onCancel={() => {
          if (clearing) return;
          block.setError(null);
          clearAct.setError(undefined);
          patchUi({ confirmOp: null });
        }}
        onConfirm={runClear}
      />
    </div>
  );
}

export function MemorySettingsPanel({ connected = true, settings, initialState, initialRawRag, onBusyChange, onOpenModels }: {
  connected?: boolean; settings?: KuloSettingsView | null; initialState?: State; initialRawRag?: RawRagStateView;
  onBusyChange?: (busy: boolean) => void; onOpenModels?: () => void;
}) {
  return (
    <div className="kulo-settings-form gap-7">
      <BuiltinMemorySection
        connected={connected} settings={settings} initialState={initialState} initialRawRag={initialRawRag}
        onBusyChange={onBusyChange} onOpenModels={onOpenModels}
      />
    </div>
  );
}
