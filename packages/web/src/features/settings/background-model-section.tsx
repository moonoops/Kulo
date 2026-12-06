import { useEffect, useRef, useState } from "react";
import { Button, Chip, Spinner } from "@heroui/react";
import { redactSensitiveText, type AmbientLocalEngine, type AssistantBackgroundModelAdvice, type AssistantBackgroundModelStatus } from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, useWorkspaceSnapshot } from "../../lib/async-hooks";
import { HelpTip, ModelComboBox, ProviderSelect } from "./model-selection-fields";
import type { ProviderModelGroup } from "./settings-helpers";
import { SettingsList, SettingsSection } from "./settings-layout";

export interface BackgroundModelView {
  backgroundModel: AssistantBackgroundModelStatus; advice?: AssistantBackgroundModelAdvice; localHost?: boolean; canManageHub?: boolean;
}
type BackgroundModelConfigBody = {
  mode: "auto" | "local-managed" | "kulo-provider"; engine?: AmbientLocalEngine; modelId?: string; providerId?: string; confirmed?: boolean;
};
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
    } catch (cause) {
      const fb = restart
        ? t("启动托管模型失败", "Failed to start managed model")
        : t("保存后台处理模型失败", "Failed to save background processing model");
      setActionError(formatRedactedError(cause, fb));
      if (restart) void snap.refresh();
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
            "用于静默处理实时通知、消息分拣与工作记忆整理，仅在需要判断或执行任务时唤起主智能体。未单独指定时跟随默认模型。",
            "Silently handles live notifications, message triage, and working-memory extraction, waking the main agent only when judgment or action is needed. Follows the default model unless specified.",
          )} />
          {((snap.loading && !view) || busy) && <Spinner size="sm" aria-label={t("正在同步后台处理模型", "Syncing background processing model")} />}
        </>
      }
    >
      <SettingsList label={t("后台处理模型", "Background processing model")}>
        <ProviderSelect
          ariaLabel={t("后台处理供应商", "Background processing provider")}
          placeholder={snap.loading && !view ? t("加载中…", "Loading…") : t("跟随默认模型", "Follow default model")}
          value={selectValue} fallbackText={effectiveProv ? unavailableLabel : undefined}
          isDisabled={!connected || !view || loadingProviders || busy}
          options={[
            { value: AUTO_KEY, label: t("跟随默认模型", "Follow default model") },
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
      {bg?.error && !jobRunning && !restarting && (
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
