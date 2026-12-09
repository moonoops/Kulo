import { useEffect, useRef, useState, type ReactNode } from "react";
import { ProgressBar } from "@heroui/react";
import type { CompletedTaskDisplayHours, ExecutionTrustMode, ExecutorSlotsConfig, KuloSettingsView, SlotSummary } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SelectField, StatusAlert, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useDirtyEffect, useSettingsBlockDraft } from "../../lib/async-hooks";
import { HelpTip } from "./model-selection-fields";
import { SettingsList, SettingsNumberField, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn, focusLater, is409 } from "./settings-shared-utils";

export type ExecutorSetting = Exclude<keyof ExecutorSlotsConfig, "hostActionPermission">;
const EXEC_DEFAULTS: Partial<ExecutorSlotsConfig> = {
  maxSubagentsPerTicket: 4, watchdogMinutes: 5, completedTaskDisplayHours: 3,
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

type NumKey = "maxConcurrentWorkers" | "maxSubagentsPerTicket" | "watchdogMinutes" | "autoArchiveDays";
type NumDraft = { value: number; base: number };
type Failure = { value: ExecutorSlotsConfig[ExecutorSetting]; message: string; conflict: boolean };

const RANGES: Record<NumKey, readonly [number, number]> = {
  maxConcurrentWorkers: [1, 16], maxSubagentsPerTicket: [1, 8], watchdogMinutes: [0, 60], autoArchiveDays: [1, 3650],
};
const LABELS: Record<ExecutorSetting, readonly [string, string]> = {
  paused: ["接收新任务", "Accept new tasks"], executionTrustMode: ["执行权限", "Execution permission"],
  maxConcurrentWorkers: ["并发智能体上限", "Concurrent agent limit"], maxSubagentsPerTicket: ["协作并发上限", "Collaboration concurrency limit"],
  watchdogMinutes: ["超时检查", "Inactivity check"], completedTaskDisplayHours: ["已完成任务显示时长", "Show completed tasks for"],
  autoArchiveEnabled: ["自动归档", "Auto-archive"], autoArchiveDays: ["未活动超过", "Inactive for more than"],
};
const TRUST_SPECS: ReadonlyArray<readonly [ExecutionTrustMode, string, string]> = [["trusted", "本机信任", "Trusted host"], ["sandboxed", "隔离沙箱", "Sandboxed"]];
const DISPLAY_SPECS: ReadonlyArray<readonly [string, CompletedTaskDisplayHours, string, string]> = [
  ["1", 1, "1 小时", "1 hour"], ["3", 3, "3 小时", "3 hours"], ["6", 6, "6 小时", "6 hours"], ["always", null, "一直显示", "Always show"],
];
const isNum = (k: ExecutorSetting): k is NumKey => k in RANGES;
const validNum = (k: NumKey, v: number) => Number.isInteger(v) && v >= RANGES[k][0] && v <= RANGES[k][1];
const omit = <T extends object, K extends keyof T>(o: T, k: K): T => {
  const { [k]: _, ...rest } = o;
  return rest as T;
};
const tip = (label: string, text: string) => <HelpTip inSwitch label={label} text={text} />;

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

export function ConcurrencyModule({ settings, slots, onSettingsUpdated, onDirtyChange }: {
  settings: KuloSettingsView; slots?: SlotSummary; onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const [writer] = useState(() => new ExecutorSettingWriter(settings, (rev, val) => kuloRest.saveSettingsBlock("executor", rev, val)));
  writer.accept(settings);
  const exec = writer.snapshot.blocks.executor;
  const block = useSettingsBlockDraft({
    block: "executor", serverRevision: exec.revision, serverValue: exec.value,
    onSettingsUpdated: (latest) => {
      writer.reload(latest);
      const keep = (k: string) => !(k === "autoArchiveDays" && savedOf("autoArchiveEnabled") === false);
      const remap = <V,>(o: Partial<Record<ExecutorSetting, V>>, fn: (k: ExecutorSetting, v: V) => V) =>
        Object.fromEntries((Object.entries(o) as [ExecutorSetting, V][]).filter(([k]) => keep(k)).map(([k, v]) => [k, fn(k, v)]));
      setDrafts(remap(draftsRef.current, (k, d) => ({ ...d, base: savedOf(k) as number })));
      const msg = t("已加载最新配置，请确认后重试。", "Latest settings loaded. Review before retrying.");
      setFailures((cur) => remap(cur, (_, f) => ({ ...f, conflict: false, message: msg })));
      onSettingsUpdated(latest);
    },
  });
  const savedOf = <K extends ExecutorSetting>(k: K) => executorSettingValue(writer.snapshot.blocks.executor.value, k);
  const lbl = (k: ExecutorSetting) => t(LABELS[k][0], LABELS[k][1]);
  const [drafts, setDraftsState] = useState<Partial<Record<NumKey, NumDraft>>>({});
  const draftsRef = useRef(drafts);
  const [pending, setPendingState] = useState<Partial<Record<ExecutorSetting, boolean>>>({});
  const pendingRef = useRef(pending);
  const [targets, setTargets] = useState<Partial<ExecutorSlotsConfig>>({});
  const [failures, setFailures] = useState<Partial<Record<ExecutorSetting, Failure>>>({});
  const [confirmTrusted, setConfirmTrusted] = useState(false);
  const displayFocus = useSelectFocus(!pending.completedTaskDisplayHours);
  const trustFocus = useSelectFocus(!pending.executionTrustMode && !confirmTrusted);

  const busy = block.busy || Object.keys(pending).length > 0;
  useSettingsPending(busy);
  const trustMode: ExecutionTrustMode = targets.executionTrustMode ?? (savedOf("executionTrustMode") ?? "sandboxed");
  const autoArchive = savedOf("autoArchiveEnabled") !== false;
  const displayHours = targets.completedTaskDisplayHours === undefined ? savedOf("completedTaskDisplayHours") : targets.completedTaskDisplayHours;
  useDirtyEffect((Object.entries(drafts) as [NumKey, NumDraft][]).some(([k, d]) => !Object.is(d.value, savedOf(k))), onDirtyChange);

  const setDrafts = (next: Partial<Record<NumKey, NumDraft>>) => {
    draftsRef.current = next;
    setDraftsState(next);
  };
  const setPending = (next: Partial<Record<ExecutorSetting, boolean>>) => {
    pendingRef.current = next;
    setPendingState(next);
  };
  const discardNum = (k: NumKey) => {
    setDrafts(omit(draftsRef.current, k));
    setFailures((cur) => omit(cur, k));
  };
  useEffect(() => { if (!autoArchive) discardNum("autoArchiveDays"); }, [autoArchive]);

  const changeNum = (k: NumKey, value: number) => {
    const saved = savedOf(k) as number;
    setDrafts(Object.is(value, saved) ? omit(draftsRef.current, k) : { ...draftsRef.current, [k]: { value, base: draftsRef.current[k]?.base ?? saved } });
    setFailures((cur) => omit(cur, k));
  };

  async function saveSetting<K extends ExecutorSetting>(key: K, value: ExecutorSlotsConfig[K], expected?: ExecutorSlotsConfig[K]) {
    if (pendingRef.current[key]) return;
    setPending({ ...pendingRef.current, [key]: true });
    if (!isNum(key)) setTargets((cur) => ({ ...cur, [key]: value }));
    setFailures((cur) => omit(cur, key));
    try {
      const latest = await writer.commit(key, value, expected);
      if (isNum(key)) {
        const cur = draftsRef.current[key];
        setDrafts(Object.is(cur?.value, value) ? omit(draftsRef.current, key)
          : cur ? { ...draftsRef.current, [key]: { ...cur, base: executorSettingValue(latest.blocks.executor.value, key) as number } } : draftsRef.current);
      }
      if (key === "autoArchiveEnabled" && value === false) discardNum("autoArchiveDays");
      onSettingsUpdated(latest);
    } catch (err) {
      const conflict = err instanceof ExecutorSettingConflict || is409(err);
      const message = conflict ? t("配置已被其他会话修改，本地输入已保留。", "Settings changed elsewhere. Input kept.")
        : err instanceof Error ? err.message : t("保存失败", "Failed to save");
      setFailures((cur) => ({ ...cur, [key]: { value, conflict, message } }));
    } finally {
      setPending(omit(pendingRef.current, key));
      setTargets((cur) => omit(cur, key));
    }
  }

  const commitNum = (k: NumKey, value: number, retry = false) => {
    if (writer.blocked || (!retry && failures[k]) || !validNum(k, value) || (k === "autoArchiveDays" && !autoArchive)) return;
    const draft = draftsRef.current[k];
    if (draft) return saveSetting(k, value, draft.base);
  };

  const reloadLatest = () => { if (!busy) void block.reloadLatest(); };

  const numField = (k: NumKey, unit: string, extra?: { labelAction?: ReactNode; isDisabled?: boolean }) => {
    const value = drafts[k]?.value ?? (savedOf(k) as number);
    const [min, max] = RANGES[k];
    const invalid = Boolean(drafts[k]) && !validNum(k, value);
    return (
      <SettingsNumberField
        key={k} label={lbl(k)} value={value} minValue={min} maxValue={max} step={1} unit={unit}
        isPending={Boolean(pending[k])} isInvalid={invalid} isDisabled={extra?.isDisabled} labelAction={extra?.labelAction}
        onChange={(n) => changeNum(k, n)} onCommit={(n) => commitNum(k, n)}
        errorMessage={invalid ? t(`请输入 ${min} 至 ${max} 的整数`, `Enter an integer from ${min} to ${max}`) : undefined}
      />
    );
  };
  const swRow = (k: "paused" | "autoArchiveEnabled", selected: boolean, onChange: (v: boolean) => void) => (
    <SwitchRow label={lbl(k)} isSelected={selected} onChange={onChange} isReadOnly={Boolean(pending[k])} isDisabled={writer.blocked} isPending={Boolean(pending[k])} />
  );
  const selRow = <T extends string>(
    k: "executionTrustMode" | "completedTaskDisplayHours", value: T, options: readonly SelectOption<T>[],
    focus: ReturnType<typeof useSelectFocus>, onChange: (v: T) => void, labelAction?: ReactNode,
  ) => (
    <SelectField
      layout="settings" choice label={lbl(k)} value={value} options={options} labelAction={labelAction}
      isPending={Boolean(pending[k])} isDisabled={Boolean(pending[k]) || writer.blocked}
      triggerRef={focus.triggerRef} popoverRef={focus.popoverRef} onChange={onChange}
    />
  );

  const used = slots?.used ?? 0;
  const max = slots?.max ?? exec.value.maxConcurrentWorkers;
  const queued = slots?.queuedCount ?? 0;
  const trustOpts = TRUST_SPECS.map(([value, zh, en]) => ({ value, label: t(zh, en) }));
  const displayOpts = DISPLAY_SPECS.map(([value, , zh, en]) => ({ value, label: t(zh, en) }));

  return (
    <div className="kulo-settings-form" aria-busy={busy}>
      <SettingsSection
        title={t("运行状态", "Runtime status")}
        action={
          <span className="text-sm tabular-nums text-muted" role="status">
            {slots ? `${used} / ${max}${t(" 运行中", " Running")}` : t("等待运行状态", "Waiting for status")}{queued > 0 ? ` · ${queued}${t(" 排队", " Queued")}` : ""}
          </span>
        }
      >
        {slots && (
          <ProgressBar aria-label={t("智能体并发占用", "Active agents")} value={max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0} size="sm" className="w-full">
            <ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track>
          </ProgressBar>
        )}
      </SettingsSection>
      <SettingsSection title={t("运行策略", "Runtime policy")}>
        <SettingsList label={t("运行策略", "Runtime policy")}>
          {swRow("paused", !(targets.paused ?? exec.value.paused), (a) => void saveSetting("paused", !a))}
          {selRow("executionTrustMode", trustMode, trustOpts, trustFocus, (next) => {
            if (next === trustMode) return;
            trustFocus.capture();
            if (next === "trusted" && trustMode === "sandboxed") setConfirmTrusted(true);
            else void saveSetting("executionTrustMode", next);
          }, tip(t("执行权限说明", "About execution permissions"),
            t("本机信任直接使用用户环境、本地命令行与系统钥匙串；隔离沙箱仅限授权目录并隔离凭据。", "Trusted host uses native environment and keychain; Sandboxed isolates credentials.")))}
          {numField("maxConcurrentWorkers", t("个", ""))}
          {numField("maxSubagentsPerTicket", t("个", ""))}
          {numField("watchdogMinutes", t("分钟", "minutes"), {
            labelAction: tip(t("超时检查说明", "About inactivity checks"), t("智能体持续无进展时主智能体主动检查状态，0 表示关闭。", "Main agent checks task status after inactivity. 0 disables.")),
          })}
          {selRow("completedTaskDisplayHours", displayHours === null ? "always" : String(displayHours), displayOpts, displayFocus, (v) => {
            const spec = DISPLAY_SPECS.find(([k]) => k === v);
            if (!spec) return;
            displayFocus.capture();
            void saveSetting("completedTaskDisplayHours", spec[1]);
          })}
          {swRow("autoArchiveEnabled", targets.autoArchiveEnabled ?? autoArchive, (e) => void saveSetting("autoArchiveEnabled", e))}
          {autoArchive && numField("autoArchiveDays", t("天", "days"), { isDisabled: Boolean(pending.autoArchiveEnabled) })}
        </SettingsList>
      </SettingsSection>
      {writer.blocked && (
        <StatusAlert
          status="warning"
          action={actionBtn(t("加载最新版本", "Load latest version"), () => void reloadLatest(), { variant: "secondary", isPending: block.reloading, isDisabled: busy && !block.reloading })}
        >
          {block.error ?? t("运行配置已更新，请加载最新版本后重试。", "Runtime settings changed. Load the latest version first.")}
        </StatusAlert>
      )}
      {(Object.entries(failures) as [ExecutorSetting, Failure][]).map(([k, f]) => (
        <StatusAlert key={k} status={f.conflict ? "warning" : "danger"} action={
          <div className="flex items-center gap-2">
            {!writer.blocked && actionBtn(t("重试", "Retry"), () => {
              if (isNum(k)) void commitNum(k, draftsRef.current[k]?.value ?? (f.value as number), true);
              else void saveSetting<ExecutorSetting>(k, f.value);
            }, { variant: "secondary", isDisabled: Boolean(pending[k]) })}
            {isNum(k) && actionBtn(t("放弃", "Discard"), () => discardNum(k), { isDisabled: Boolean(pending[k]) })}
          </div>
        }>
          {lbl(k)} · {f.message}
        </StatusAlert>
      ))}
      <ConfirmDialog
        open={confirmTrusted} status="warning" isKeyboardDismissDisabled={false} title={t("切换为本机信任模式？", "Switch to Trusted host mode?")}
        description={t(
          "开启后任务可直接使用用户环境、本地工具与系统钥匙串，仅保护 Kulo 核心状态与凭据库，随时可切回隔离沙箱。",
          "Tasks use your user environment, local CLIs, and keychain while Kulo's vault stays protected. Switch back anytime.",
        )}
        confirmLabel={t("切换为本机信任", "Switch to Trusted host")} isPending={Boolean(pending.executionTrustMode)}
        onCancel={() => {
          setConfirmTrusted(false);
          focusLater(() => { if (!trustFocus.triggerRef.current?.disabled) trustFocus.triggerRef.current?.focus({ preventScroll: true }); });
        }}
        onConfirm={() => {
          setConfirmTrusted(false);
          void saveSetting("executionTrustMode", "trusted");
        }}
      />
    </div>
  );
}
