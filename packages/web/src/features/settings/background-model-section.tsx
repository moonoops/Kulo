import { useEffect, useRef, useState, type RefObject } from "react";
import { Button, Chip, Spinner } from "@heroui/react";
import {
  BACKGROUND_DAILY_CALL_LIMIT, redactSensitiveText, type AmbientLocalEngine, type AssistantBackgroundModelAdvice,
  type AssistantBackgroundModelStatus, type BackgroundCloudChange, type BackgroundTextSource,
} from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, useWorkspaceSnapshot } from "../../lib/async-hooks";
import { HelpTip, ModelComboBox, ProviderSelect } from "./model-selection-fields";
import type { ProviderModelGroup } from "./settings-helpers";
import { SettingsList, SettingsNumberField, SettingsSection } from "./settings-layout";
import { checkItem, focusLater } from "./settings-shared-utils";

export interface BackgroundModelView {
  backgroundModel: AssistantBackgroundModelStatus; advice?: AssistantBackgroundModelAdvice; localHost?: boolean; canManageHub?: boolean;
}
type BackgroundModelConfigBody = {
  mode: "auto" | "local-managed" | "kulo-provider"; engine?: AmbientLocalEngine; modelId?: string; providerId?: string; confirmed?: boolean;
} | BackgroundCloudChange;
const BG_PATH = "/api/assistant/background-model";
export const backgroundModelApi = {
  get: (options?: { includeAdvice?: boolean; signal?: AbortSignal }) =>
    rest.get<BackgroundModelView>(`${BG_PATH}${options?.includeAdvice ? "?includeAdvice=1" : ""}`, { signal: options?.signal }),
  configure: (body: BackgroundModelConfigBody) =>
    rest.post<BackgroundModelView & { requiresConfirmation?: boolean; proposal?: Record<string, unknown> }>(BG_PATH, body),
};

const AUTO_KEY = "__auto__", LOCAL_MANAGED_KEY = "__local_managed__";

export function BackgroundModelSection({
  groups, connected = true, loadingProviders = false, assistantBusy = false,
  modelRevision, providersSignature, refreshToken = 0, initialView, onStatusChange,
}: {
  groups: ProviderModelGroup[]; connected?: boolean; loadingProviders?: boolean; assistantBusy?: boolean;
  modelRevision: number; providersSignature: string; refreshToken?: number;
  initialView?: BackgroundModelView | null; onStatusChange?: (status: AssistantBackgroundModelStatus | null) => void;
}) {
  const { t } = useI18n();
  const [busyMode, setBusyMode] = useState<"save" | "restart" | null>(null);
  const [draftProviderId, setDraftProviderId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pollActive, setPollActive] = useState(false);
  const cloudTrigger = useRef<HTMLButtonElement>(null);
  const onStatusRef = useRef(onStatusChange);
  onStatusRef.current = onStatusChange;

  const snap = useWorkspaceSnapshot<BackgroundModelView>({
    enabled: !initialView, connected, load: (signal) => backgroundModelApi.get({ signal }),
    pollMs: 2_000, poll: assistantBusy || pollActive || busyMode === "restart", assistantBusy,
    deps: [modelRevision, providersSignature, refreshToken],
    fallbackError: t("加载后台处理模型失败", "Failed to load background processing model"),
  });

  const view = initialView ?? snap.snapshot;
  const bg = view?.backgroundModel;
  const jobRunning = bg?.job?.status === "queued" || bg?.job?.status === "running";
  const saving = busyMode === "save";
  const restarting = busyMode === "restart";
  const busy = saving || jobRunning || restarting;
  useEffect(() => { setPollActive(Boolean(jobRunning)); }, [jobRunning]);
  useEffect(() => { if (view) onStatusRef.current?.(view.backgroundModel); }, [view]);
  useEffect(() => { if (draftProviderId !== null && !groups.some((g) => g.providerId === draftProviderId)) setDraftProviderId(null); }, [draftProviderId, groups]);

  const isLocal = bg?.mode === "local-managed" || jobRunning;
  const effectiveProv = draftProviderId ?? (bg?.mode === "kulo-provider" ? (bg.providerId ?? "") : "");
  const selectedGroup = effectiveProv ? groups.find((g) => g.providerId === effectiveProv) : undefined;
  const models = selectedGroup?.models ?? [];
  const activeModelId = draftProviderId !== null ? "" : bg?.mode === "kulo-provider" ? (bg.modelId ?? "") : "";
  const matchedModel = models.find((i) => i.id === activeModelId);
  const engineLabel = bg?.engine === "ollama" ? "Ollama" : "oMLX";
  const managedLabel = view?.localHost === false
    ? t(`主机托管（${engineLabel}）`, `Host managed (${engineLabel})`)
    : t(`本机托管（${engineLabel}）`, `Local managed (${engineLabel})`);
  const selectValue: string | null = draftProviderId !== null ? (selectedGroup ? draftProviderId : null)
    : isLocal ? LOCAL_MANAGED_KEY : bg?.mode === "kulo-provider" ? (selectedGroup ? effectiveProv : null) : AUTO_KEY;
  const unavailableLabel = effectiveProv === "kulo-gateway"
    ? t("兼容网关（不可用）", "Compatible gateway (unavailable)") : t(`${effectiveProv}（不可用）`, `${effectiveProv} (unavailable)`);
  const managedChip: { color: "success" | "warning" | "default"; label: string } = jobRunning || restarting
    ? { color: "default", label: bg?.job?.progress || t("正在启动…", "Starting…") }
    : bg?.running ? { color: "success", label: t("运行中", "Running") } : { color: "warning", label: t("未运行", "Stopped") };

  const persistConfig = async (payload: BackgroundModelConfigBody, restart = false) => {
    if (!connected || saving || (restart && restarting)) return;
    setBusyMode(restart ? "restart" : "save");
    setActionError(null);
    try {
      const next = await backgroundModelApi.configure(payload);
      if (!restart) setDraftProviderId(null);
      snap.setSnapshot(next);
      onStatusRef.current?.(next.backgroundModel);
      if ("action" in payload) focusLater(() => cloudTrigger.current?.focus());
    } catch (cause) {
      const fb = restart
        ? t("启动托管模型失败", "Failed to start managed model")
        : t("保存后台处理模型失败", "Failed to save background processing model");
      setActionError(formatRedactedError(cause, fb));
      if (restart || "action" in payload) void snap.refresh();
    } finally { setBusyMode(null); }
  };

  const resetToAuto = () => { setDraftProviderId(null); return persistConfig({ mode: "auto" }); };
  const comboPlaceholder = activeModelId && !matchedModel ? t(`${activeModelId}（未添加）`, `${activeModelId} (not added)`)
    : selectedGroup && !models.length ? t("暂无已添加模型", "No models added") : t("未选择", "Not selected");

  return (
    <SettingsSection
      title={t("后台处理模型", "Background processing model")}
      status={
        <>
          <HelpTip label={t("后台处理模型说明", "About background processing model")} text={t(
            "默认只在本机分拣消息。模型不可用时继续按规则检查。选择云端模型后，还需单独授权来源与每日上限。",
            "Messages are sorted locally by default. Rules still run when the model is unavailable. Cloud processing requires separate approval of sources and a daily limit.",
          )} />
          {((snap.loading && !view) || busy) && <Spinner size="sm" aria-label={t("正在同步后台处理模型", "Syncing background processing model")} />}
        </>
      }
    >
      <SettingsList label={t("后台处理模型", "Background processing model")}>
        <ProviderSelect
          ariaLabel={t("后台处理供应商", "Background processing provider")}
          placeholder={snap.loading && !view ? t("加载中…", "Loading…") : t("跟随默认模型（仅本机）", "Follow default model (local only)")}
          value={selectValue} fallbackText={effectiveProv ? unavailableLabel : undefined}
          isDisabled={!connected || !view || loadingProviders || busy}
          options={[
            { value: AUTO_KEY, label: t("跟随默认模型（仅本机）", "Follow default model (local only)") },
            ...(isLocal ? [{ value: LOCAL_MANAGED_KEY, label: managedLabel }] : []),
            ...groups.map((i) => ({ value: i.providerId, label: i.label })),
          ]}
          onChange={(key) => {
            if (key === null || key === LOCAL_MANAGED_KEY) return;
            if (key === AUTO_KEY) { void resetToAuto(); return; }
            const g = groups.find((i) => i.providerId === key);
            if (!g) return;
            if (!g.models[0]) { setActionError(null); setDraftProviderId(g.providerId); return; }
            void persistConfig({ mode: "kulo-provider", providerId: g.providerId, modelId: g.models[0].id });
          }}
        />
        {isLocal && (
          <div className="kulo-settings-list-row justify-between">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-sm font-normal text-foreground">{t("模型", "Model")}</span>
              {bg?.modelId && <span className="min-w-0 break-all text-sm text-muted">{bg.modelId}</span>}
              <Chip size="sm" variant="soft" color={managedChip.color}>{managedChip.label}</Chip>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {!jobRunning && !restarting && !bg?.running && bg?.engine && bg?.modelId && (
                <Button size="sm" variant="secondary" isDisabled={!connected || saving}
                  onPress={() => void persistConfig({ mode: "local-managed", engine: bg.engine, modelId: bg.modelId, confirmed: true }, true)}>{t("重新启动", "Restart")}</Button>
              )}
              <Button size="sm" variant="ghost" isDisabled={!connected || saving} onPress={() => void resetToAuto()}>
                {jobRunning || restarting ? t("取消并切回默认", "Cancel & use default") : t("切回默认", "Use default")}
              </Button>
            </div>
          </div>
        )}
        {!isLocal && (draftProviderId !== null || bg?.mode === "kulo-provider") && (
          <ModelComboBox
            providerKey={effectiveProv} ariaLabel={t("后台处理模型", "Background processing model")}
            triggerLabel={t("展开后台处理模型列表", "Open background processing model list")}
            models={models} selectedId={matchedModel?.id ?? null} activeId={activeModelId}
            placeholder={comboPlaceholder} layout="settings" isDisabled={!connected || saving || !selectedGroup || !models.length}
            onSelect={(id) => {
              if (!selectedGroup) return;
              if (bg?.mode === "kulo-provider" && bg.providerId === selectedGroup.providerId && bg.modelId === id && draftProviderId === null) return;
              void persistConfig({ mode: "kulo-provider", providerId: selectedGroup.providerId, modelId: id });
            }}
          />
        )}
        {!isLocal && draftProviderId === null && bg?.mode === "kulo-provider" && bg.cloud && (
          <CloudAccess key={`${bg.revision}:${bg.cloud.target?.id}`} cloud={bg.cloud} model={bg.modelId}
            provider={bg.providerId} revision={bg.revision} disabled={!connected || busy || snap.loading}
            triggerRef={cloudTrigger} save={persistConfig} />
        )}
      </SettingsList>
      {(actionError || snap.error) && (
        <StatusAlert
          status="danger"
          action={!actionError && !view ? (
            <Button className="shrink-0" size="sm" variant="ghost" isDisabled={!connected || snap.loading} onPress={() => void snap.refresh()}>
              {t("重试", "Retry")}
            </Button>
          ) : undefined}
        >
          {actionError || snap.error}
        </StatusAlert>
      )}
      {bg?.error && !jobRunning && !restarting && (!bg.cloud?.target || bg.cloud.grant) && (
        <StatusAlert
          status="warning"
          action={bg.mode !== "auto" ? (
            <Button className="shrink-0" size="sm" variant="secondary" isDisabled={!connected || saving} onPress={() => void resetToAuto()}>
              {t("切回默认", "Use default")}
            </Button>
          ) : undefined}
        >
          {redactSensitiveText(bg.error)}
        </StatusAlert>
      )}
    </SettingsSection>
  );
}

function CloudAccess({ cloud, model, provider, revision, disabled, triggerRef, save }: {
  cloud: NonNullable<AssistantBackgroundModelStatus["cloud"]>; model?: string; provider?: string; revision: number;
  triggerRef: RefObject<HTMLButtonElement | null>;
  disabled: boolean; save: (change: BackgroundCloudChange) => Promise<void>;
}) {
  const { t } = useI18n();
  const { target, grant, available, usedToday } = cloud;
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<BackgroundTextSource[]>([]);
  const [dailyLimit, setDailyLimit] = useState(10);
  const label = (source: BackgroundTextSource) => source === "macos-notifications" ? t("macOS 通知", "macOS notifications")
    : source === "home-assistant" ? t("智能家居告警", "Home Assistant alerts")
    : t(`飞书 · ${source.slice(5)}`, `Lark · ${source.slice(5)}`);
  const ready = sources.length > 0 && sources.every((s) => available.includes(s)) && Number.isSafeInteger(dailyLimit)
    && dailyLimit > 0 && dailyLimit <= BACKGROUND_DAILY_CALL_LIMIT;
  return <>
    <div className="kulo-settings-list-row flex-wrap justify-between">
      <span className="min-w-0 break-words text-sm text-muted">
        {grant
          ? t(`${grant.active ? "云端分拣" : "已暂停"} · 今日 ${usedToday}/${grant.dailyLimit} 次`, `${grant.active ? "Cloud triage" : "Paused"} · ${usedToday}/${grant.dailyLimit} today`)
          : t("仅在本机检查", "Local checks only")}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        {grant && <Button size="sm" variant="secondary" isDisabled={disabled}
          onPress={() => void save({ action: "revoke_cloud", expectedRevision: revision })}>{t("撤销授权", "Revoke")}</Button>}
        {target && <Button ref={triggerRef} size="sm" variant="ghost" isDisabled={disabled} aria-expanded={open}
          onPress={() => setOpen(!open)}>{open ? t("收起", "Collapse") : t("云端授权", "Cloud access")}</Button>}
      </div>
    </div>
    {open && target && <>
      <div className="kulo-settings-list-row">
        <div className="min-w-0 break-words text-sm">
          <p className="break-all">{provider} · {model} · {target.origin}</p>
          <p className="text-muted">{t("发送所选来源的新消息文字、应用、发件人、时间和提及信息，可能产生费用。图片和跨来源摘要留在本机。", "New message text, app, sender, time and mention details from selected sources may be sent. Charges may apply. Images and cross-source summaries stay local.")}</p>
          {grant && <p>{t("已授权", "Approved")} · {grant.sources.map(label).join("、")}</p>}
        </div>
      </div>
      {available.length ? <>
        <div className="kulo-settings-list-row flex-wrap">
          {available.map((s) => checkItem({
            key: s, value: s, ariaLabel: label(s), isSelected: sources.includes(s), isDisabled: disabled, children: label(s),
            onChange: (checked) => setSources((prev) => checked ? [...prev, s] : prev.filter((it) => it !== s)),
          }))}
        </div>
        <SettingsNumberField label={t("每日调用上限（UTC）", "Daily call limit (UTC)")} value={dailyLimit}
          onChange={setDailyLimit} onCommit={setDailyLimit} minValue={1} maxValue={BACKGROUND_DAILY_CALL_LIMIT} isDisabled={disabled} />
        <div className="kulo-settings-list-row justify-end">
          <Button size="sm" variant="primary" isDisabled={!ready || disabled}
            onPress={() => void save({ action: "authorize_cloud", confirmed: true, expectedRevision: revision, targetId: target.id, sources, dailyLimit })}>
            {grant ? t("确认替换授权", "Replace access") : t("确认允许云端分拣", "Allow cloud triage")}
          </Button>
        </div>
      </> : <div className="kulo-settings-list-row text-sm text-muted">{t("请先启用通知、飞书或智能家居。", "Enable notifications, Lark or Home Assistant first.")}</div>}
    </>}
  </>;
}
