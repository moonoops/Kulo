import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CompletedTaskDisplayHours, ExecutionTrustMode, ExecutorSlotsConfig, KuloSettingsView } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SelectField, StatusAlert, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, useDirtyEffect, useKeyedAction } from "../../lib/async-hooks";
import { HelpTip } from "./model-selection-fields";
import { SettingsList, SettingsNumberField, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn, focusLater, is409 } from "./settings-shared-utils";

export type ExecutorSetting = Exclude<keyof ExecutorSlotsConfig, "hostActionPermission" | "maxSubagentsPerTicket">;
const EXEC_DEFAULTS: Partial<ExecutorSlotsConfig> = {
  watchdogMinutes: 5, completedTaskDisplayHours: 3,
  autoArchiveEnabled: true, autoArchiveDays: 7, executionTrustMode: "sandboxed",
};
export const executorSettingValue = <K extends ExecutorSetting>(v: ExecutorSlotsConfig, k: K): ExecutorSlotsConfig[K] =>
  (v[k] === undefined ? EXEC_DEFAULTS[k] : v[k]) as ExecutorSlotsConfig[K];

export class ExecutorSettingConflict extends Error {
  constructor() {
    super("Runtime settings changed before this value could be saved.");
    this.name = "ExecutorSettingConflict";
  }
}

export class ExecutorSettingWriter {
  #cur: KuloSettingsView;
  #tail: Promise<unknown> = Promise.resolve();
  #blocked = false;
  constructor(settings: KuloSettingsView, private readonly save: (rev: number, val: ExecutorSlotsConfig) => Promise<{ settings: KuloSettingsView }>) {
    this.#cur = settings;
  }
  get snapshot() { return this.#cur; }
  get blocked() { return this.#blocked; }
  #fail(): never {
    this.#blocked = true;
    throw new ExecutorSettingConflict();
  }
  accept(next: KuloSettingsView): void {
    const rev = next.blocks.executor.revision, cur = this.#cur.blocks.executor.revision;
    if (rev > cur || (rev === cur && next.globalRevision > this.#cur.globalRevision)) this.#cur = next;
  }
  reload(next: KuloSettingsView): void {
    this.accept(next);
    this.#blocked = false;
  }
  commit<K extends ExecutorSetting>(key: K, value: ExecutorSlotsConfig[K], expected = executorSettingValue(this.#cur.blocks.executor.value, key)): Promise<KuloSettingsView> {
    const run = async () => {
      if (this.#blocked) throw new ExecutorSettingConflict();
      const { revision, value: cur } = this.#cur.blocks.executor, saved = executorSettingValue(cur, key);
      if (Object.is(saved, value)) return this.#cur;
      if (!Object.is(saved, expected)) this.#fail();
      try {
        this.accept((await this.save(revision, { ...cur, [key]: value })).settings);
        if (!Object.is(executorSettingValue(this.#cur.blocks.executor.value, key), value)) this.#fail();
        return this.#cur;
      } catch (err) {
        if (is409(err)) this.#blocked = true;
        throw err;
      }
    };
    return (this.#tail = this.#tail.then(run, run));
  }
}

type Preference = "executionTrustMode" | "completedTaskDisplayHours" | "autoArchiveEnabled" | "autoArchiveDays" | "paused";
type Failure = { value: ExecutorSlotsConfig[Preference]; message: string; conflict: boolean };
type DaysDraft = { value: number; base: number };
const validDays = (n: number) => Number.isInteger(n) && n >= 1 && n <= 3650;
const LABELS = {
  paused: ["恢复接收新任务", "Resume accepting new tasks"], executionTrustMode: ["执行权限", "Execution permission"],
  completedTaskDisplayHours: ["已完成任务显示时长", "Show completed tasks for"],
  autoArchiveEnabled: ["自动归档非活跃话题", "Auto-archive inactive topics"], autoArchiveDays: ["未活动超过", "Inactive for more than"],
} as const;
const TRUST_SPECS: ReadonlyArray<readonly [ExecutionTrustMode, string, string]> = [["trusted", "本机信任", "Trusted host"], ["sandboxed", "隔离沙箱", "Sandboxed"]];
const DISPLAY_SPECS: ReadonlyArray<readonly [string, CompletedTaskDisplayHours, string, string]> = [
  ["1", 1, "1 小时", "1 hour"], ["3", 3, "3 小时", "3 hours"], ["6", 6, "6 小时", "6 hours"], ["always", null, "一直显示", "Always show"],
];
const omit = <T extends object, K extends keyof T>(o: T, k: K): T => {
  const { [k]: _, ...rest } = o;
  return rest as T;
};
function useSelectFocus(ready: boolean) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const armed = useRef(false);
  useEffect(() => {
    if (!ready || !armed.current) return;
    armed.current = false;
    if (typeof document !== "undefined" && document.activeElement === document.body && !triggerRef.current?.disabled) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [ready]);
  const capture = () => {
    const el = typeof document === "undefined" ? null : document.activeElement;
    armed.current = Boolean(el && (el === triggerRef.current || popoverRef.current?.contains(el)));
  };
  return { triggerRef, popoverRef, capture };
}

// Each page edits its part of the same revisioned Hub block. Hidden scheduler values stay intact.
export function ExecutorPreferences({ page, settings, connected = true, onSettingsUpdated, onDirtyChange }: {
  page: "appearance" | "memory" | "permissions"; settings: KuloSettingsView; connected?: boolean;
  onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const title = page === "appearance" ? t("任务消息", "Task messages") : page === "memory" ? t("话题归档", "Topic archive") : t("任务执行", "Task execution");
  const lbl = (k: Preference) => t(LABELS[k][0], LABELS[k][1]);
  const [writer] = useState(() => new ExecutorSettingWriter(settings, (rev, val) => kuloRest.saveSettingsBlock("executor", rev, val)));
  writer.accept(settings);
  const saved = <K extends Preference>(key: K) => executorSettingValue(writer.snapshot.blocks.executor.value, key);
  const reload = useKeyedAction(t("重新加载失败", "Failed to reload settings"));
  const [failures, setFailures] = useState<Partial<Record<Preference, Failure>>>({});
  const [pending, setPendingState] = useState<Partial<ExecutorSlotsConfig>>({});
  const pendingRef = useRef(pending);
  const setPending = (next: Partial<ExecutorSlotsConfig>) => {
    pendingRef.current = next;
    setPendingState(next);
  };
  const [confirmTrusted, setConfirmTrusted] = useState(false);
  const busy = Boolean(reload.busy) || Object.keys(pending).length > 0;
  const disabled = !connected || writer.blocked;
  useSettingsPending(busy);
  const focus = useSelectFocus(!pending.executionTrustMode && pending.completedTaskDisplayHours === undefined && !confirmTrusted);
  const trustMode = pending.executionTrustMode ?? saved("executionTrustMode") ?? "sandboxed";
  const hours = pending.completedTaskDisplayHours === undefined ? saved("completedTaskDisplayHours") : pending.completedTaskDisplayHours;
  const archive = saved("autoArchiveEnabled") !== false;
  const [days, setDaysState] = useState<DaysDraft>();
  const daysRef = useRef(days);
  const setDays = (next?: DaysDraft) => {
    daysRef.current = next;
    setDaysState(next);
    setFailures(cur => omit(cur, "autoArchiveDays"));
  };
  useDirtyEffect(!!days && days.value !== saved("autoArchiveDays"), page === "memory" ? onDirtyChange : undefined);
  useEffect(() => { if (!archive) setDays(); }, [archive]);

  function reloadLatest() {
    if (busy || !connected) return;
    void reload.run("reload", () => kuloRest.getSettings(), { onSuccess: latest => {
      writer.reload(latest);
      if (daysRef.current) {
        daysRef.current = { ...daysRef.current, base: saved("autoArchiveDays")! };
        setDaysState(daysRef.current);
      }
      const message = t("已加载最新配置，请确认后重试。", "Latest settings loaded. Review before retrying.");
      setFailures(cur => Object.fromEntries(Object.entries(cur)
        .filter(([key]) => key !== "autoArchiveDays" || saved("autoArchiveEnabled"))
        .map(([key, f]) => [key, { ...f, conflict: false, message }])));
      onSettingsUpdated(writer.snapshot);
    } });
  }

  async function saveSetting<K extends Preference>(key: K, value: ExecutorSlotsConfig[K], expected?: ExecutorSlotsConfig[K]) {
    if (disabled || Object.hasOwn(pendingRef.current, key)) return;
    setPending({ ...pendingRef.current, [key]: value });
    setFailures(cur => omit(cur, key));
    try {
      const latest = await writer.commit(key, value, expected);
      if (key === "autoArchiveDays" && daysRef.current) {
        setDays(daysRef.current.value === value ? undefined : { ...daysRef.current, base: saved("autoArchiveDays")! });
      }
      if (key === "autoArchiveEnabled" && !value) setDays();
      onSettingsUpdated(latest);
    } catch (err) {
      const conflict = err instanceof ExecutorSettingConflict || is409(err);
      const message = conflict ? t("配置已被其他会话修改，本地输入已保留。", "Settings changed elsewhere. Input kept.")
        : formatRedactedError(err, t("保存失败", "Failed to save"));
      setFailures(cur => ({ ...cur, [key]: { value, conflict, message } }));
    } finally {
      setPending(omit(pendingRef.current, key));
    }
  }

  function commitDays(value: number, retry = false) {
    const draft = daysRef.current;
    if (!draft || !validDays(value) || !archive || (!retry && failures.autoArchiveDays)) return;
    return saveSetting("autoArchiveDays", value, draft.base);
  }
  const select = <T extends string>(key: "executionTrustMode" | "completedTaskDisplayHours", value: T,
    options: readonly SelectOption<T>[], change: (next: T) => void, labelAction?: ReactNode) => (
    <SelectField layout="settings" choice label={lbl(key)} value={value} options={options} labelAction={labelAction}
      isPending={pending[key] !== undefined} isDisabled={disabled || pending[key] !== undefined}
      triggerRef={focus.triggerRef} popoverRef={focus.popoverRef} onChange={next => {
        if (next === value) return;
        focus.capture();
        change(next);
      }} />
  );
  return (
    <SettingsSection title={title}>
      <SettingsList label={title}>
        {page === "appearance" && <>
          {select("completedTaskDisplayHours", hours === null ? "always" : String(hours),
            DISPLAY_SPECS.map(([value, , zh, en]) => ({ value, label: t(zh, en) })), next => {
              const spec = DISPLAY_SPECS.find(([key]) => key === next);
              if (spec) void saveSetting("completedTaskDisplayHours", spec[1]);
            })}
          {saved("paused") && <div className="kulo-settings-list-row justify-between gap-2">
            <span>{t("已暂停接收新任务", "New tasks paused")}</span>
            {actionBtn(lbl("paused"), () => void saveSetting("paused", false), {
              variant: "secondary", isDisabled: disabled, isPending: pending.paused !== undefined,
            })}
          </div>}
        </>}
        {page === "memory" && <>
          <SwitchRow label={lbl("autoArchiveEnabled")} isSelected={pending.autoArchiveEnabled ?? archive}
            isDisabled={disabled} isReadOnly={pending.autoArchiveEnabled !== undefined} isPending={pending.autoArchiveEnabled !== undefined}
            onChange={v => void saveSetting("autoArchiveEnabled", v)} />
          {archive && <SettingsNumberField label={lbl("autoArchiveDays")} value={days?.value ?? saved("autoArchiveDays")!}
            minValue={1} maxValue={3650} unit={t("天", "days")} isDisabled={!connected || pending.autoArchiveEnabled !== undefined}
            isPending={pending.autoArchiveDays !== undefined} isInvalid={!!days && !validDays(days.value)}
            onChange={value => setDays(value === saved("autoArchiveDays") ? undefined : { value, base: daysRef.current?.base ?? saved("autoArchiveDays")! })}
            onCommit={value => commitDays(value)} />}
        </>}
        {page === "permissions" && select<ExecutionTrustMode>("executionTrustMode", trustMode,
          TRUST_SPECS.map(([value, zh, en]) => ({ value, label: t(zh, en) })), next => {
            if (next === "trusted") setConfirmTrusted(true);
            else void saveSetting("executionTrustMode", next);
          }, <HelpTip inSwitch label={t("执行权限说明", "About execution permissions")} text={t(
            "隔离沙箱在暂存副本中执行并隔离敏感凭据与受保护路径；本机信任直接在原目录读写并使用本地工具与钥匙串。",
            "Sandboxed runs in a staged copy and isolates sensitive credentials and protected paths; Trusted host edits in place with local CLIs and keychain.",
          )} />)}
      </SettingsList>
      {writer.blocked && <StatusAlert status="warning" action={actionBtn(t("加载最新版本", "Load latest version"), reloadLatest,
        { variant: "secondary", isPending: !!reload.busy, isDisabled: !connected || (busy && !reload.busy) })}>
        {reload.error ?? t("设置已更新，请加载最新版本后重试。", "Settings changed. Load the latest version first.")}
      </StatusAlert>}
      {(Object.entries(failures) as [Preference, Failure][]).map(([key, f]) => (
        <StatusAlert key={key} status={f.conflict ? "warning" : "danger"} action={
          <div className="flex items-center gap-2">
            {!writer.blocked && actionBtn(t("重试", "Retry"), () => {
              if (key === "autoArchiveDays") void commitDays(daysRef.current?.value ?? Number.NaN, true);
              else if (key === "executionTrustMode" && f.value === "trusted") setConfirmTrusted(true);
              else void saveSetting<Preference>(key, f.value);
            }, { variant: "secondary", isDisabled: !connected || pending[key] !== undefined })}
            {key === "autoArchiveDays" && actionBtn(t("放弃", "Discard"), () => setDays(), { isDisabled: pending[key] !== undefined })}
          </div>
        }>{lbl(key)} · {f.message}</StatusAlert>
      ))}
      {page === "permissions" && <ConfirmDialog
        open={confirmTrusted} status="warning" isKeyboardDismissDisabled={false} title={t("切换为本机信任模式？", "Switch to Trusted host mode?")}
        description={t(
          "开启后任务可直接使用用户环境、本地工具与系统钥匙串，仅保护 Kulo 核心状态与凭据库，随时可切回隔离沙箱。",
          "Tasks use your user environment, local CLIs, and keychain while Kulo's vault stays protected. Switch back anytime.",
        )}
        confirmLabel={t("切换为本机信任", "Switch to Trusted host")} isPending={Boolean(pending.executionTrustMode)} isConfirmDisabled={disabled}
        onCancel={() => {
          setConfirmTrusted(false);
          focusLater(() => { if (!focus.triggerRef.current?.disabled) focus.triggerRef.current?.focus({ preventScroll: true }); });
        }}
        onConfirm={() => {
          setConfirmTrusted(false);
          void saveSetting("executionTrustMode", "trusted");
        }}
      />}
    </SettingsSection>
  );
}
