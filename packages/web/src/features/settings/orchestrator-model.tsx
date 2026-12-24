import { useEffect, useMemo, useState } from "react";
import { Button, Chip, Spinner } from "@heroui/react";
import { redactSensitiveText, type AssistantBackgroundModelStatus, type EnvNodeDescriptor, type KuloSettingsView, type TopicAssistant } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useKeyedAction, useWorkspaceSnapshot } from "../../lib/async-hooks";
import { specialistClients } from "../collaboration/workspace-agents";
import { chatModelPicker } from "./main-brain-provider-options";
import { useProviderCatalog } from "./use-provider-catalog";
import { checkItem } from "./settings-shared-utils";
import { buildProviderModelGroups } from "./settings-helpers";

interface BackgroundModelView {
  backgroundModel: AssistantBackgroundModelStatus; localHost?: boolean; canManageHub?: boolean;
}
type LegacyConfig =
  | { mode: "off"; onlyIfProviderId: string }
  | { mode: "off"; expectedRevision: number }
  | { mode: "local-managed"; engine: "omlx" | "ollama"; modelId: string; confirmed: true; expectedRevision: number };
const path = "/api/assistant/background-model";
export const backgroundModelApi = {
  get: (signal?: AbortSignal) => rest.get<BackgroundModelView>(path, { signal }),
  configure: (body: LegacyConfig) => rest.post<BackgroundModelView>(path, body),
};

const pending = (bg?: AssistantBackgroundModelStatus) => bg?.job?.status === "running" || bg?.job?.status === "queued";

export function useOrchestratorModel({ enabled, connected, revision, settings, selected, envs }: {
  enabled: boolean; connected: boolean; revision?: number; settings: KuloSettingsView | null; selected?: TopicAssistant; envs: EnvNodeDescriptor[];
}) {
  const { t, language } = useI18n();
  const catalog = useProviderCatalog(enabled ? settings : null);
  const source = useMemo(() => {
    if (!enabled || !settings || !selected) return;
    const { mainBrain, defaultModel, defaultProvider } = selected;
    if (mainBrain) {
      if (!mainBrain.clientId) return;
      const { selected: group } = chatModelPicker(selected, [], specialistClients(settings), envs);
      return group?.models.some(m => m.id === mainBrain.modelId) ? group.label : undefined;
    }
    if (!defaultModel || catalog.loading || catalog.error) return;
    return buildProviderModelGroups(settings.blocks.model.value, catalog.providers)
      .find(group => group.providerId === (defaultProvider || "kulo-gateway") && group.models.some(m => m.id === defaultModel))?.label;
  }, [enabled, settings, selected, envs, catalog.providers, catalog.loading, catalog.error, language]);
  const [poll, setPoll] = useState(false);
  const action = useKeyedAction(t("操作托管模型失败。", "Failed to update the managed model."));
  const snap = useWorkspaceSnapshot<BackgroundModelView>({
    enabled, connected, load: backgroundModelApi.get, pollMs: 2000, poll: poll && !action.busy, deps: [revision, settings?.blocks.roles.revision],
    fallbackError: t("加载托管模型失败。", "Failed to load the managed model."),
  });
  const bg = snap.snapshot?.backgroundModel;
  const deploying = pending(bg);
  useEffect(() => { setPoll(deploying); }, [deploying]);
  const busy = !!action.busy;
  const change = (restart: boolean) => {
    if (!bg || !connected || busy || snap.snapshot?.canManageHub === false) return;
    const { engine, modelId, revision: expectedRevision } = bg;
    if (restart && (!engine || !modelId)) return;
    void action.run(restart ? "start" : "stop", () => backgroundModelApi.configure(restart
      ? { mode: "local-managed", engine: engine!, modelId: modelId!, confirmed: true, expectedRevision }
      : { mode: "off", expectedRevision }), {
      onSuccess: snap.setSnapshot,
      onError: (message, cause) => {
        action.setError(cause instanceof KuloApiError && cause.status === 409
          ? t("模型已在其他窗口更新。请核对后再试。", "The model changed elsewhere. Review it before retrying.") : message);
        void snap.refresh();
      },
    });
  };
  const status = enabled && <>
    {snap.loading && !bg && <Spinner size="sm" aria-label={t("读取托管模型", "Loading managed model")} />}
    {snap.snapshot && <ManagedModelControls view={snap.snapshot} onChange={change}
      disabled={!connected || busy || snap.loading || !!snap.error} />}
    {(snap.error || action.error) && <StatusAlert status="danger" action={snap.error && (
      <Button variant="ghost" size="sm" isDisabled={!connected || snap.loading} onPress={() => void snap.refresh()}>{t("重试", "Retry")}</Button>
    )}>{snap.error || action.error}</StatusAlert>}
  </>;
  const ready = enabled && !!bg && !snap.loading && !snap.error && snap.snapshot?.canManageHub !== false;
  const permission: "grant" | "revoke" | undefined = ready && !deploying && bg.mode !== "local-managed"
    ? bg.mode === "kulo-provider" ? "revoke" : source ? "grant" : undefined : undefined;
  const legacy = bg?.mode === "local-managed" || deploying ? "active" : bg?.engine && bg.modelId ? "stopped" : undefined;
  return { busy, status, permission, ready, legacy, source } as const;
}

export function ManagedModelControls({ view, disabled, onChange }: {
  view: BackgroundModelView; disabled: boolean; onChange: (restart: boolean) => void;
}) {
  const { t } = useI18n();
  const bg = view.backgroundModel;
  const deploying = pending(bg);
  if (bg.mode === "kulo-provider") return bg.error ? <StatusAlert status="warning">{redactSensitiveText(bg.error)}</StatusAlert> : null;
  if (bg.mode !== "local-managed" && !deploying && !(bg.engine && bg.modelId)) return null;
  const engine = bg.engine === "ollama" ? "Ollama" : "oMLX";
  const label = view.localHost === false ? t(`主机托管（${engine}）`, `Host managed (${engine})`)
    : t(`本机托管（${engine}）`, `Local managed (${engine})`);
  return <>
    <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1 break-all text-sm">{label} {bg.modelId}</span>
      <Chip size="sm" variant="soft" color={deploying ? "default" : bg.running ? "success" : "warning"}>
        {deploying ? bg.job?.progress || t("正在启动…", "Starting…") : bg.running ? t("运行中", "Running") : t("未运行", "Stopped")}
      </Chip>
      {view.canManageHub !== false && (deploying || bg.running ?
        <Button size="sm" variant="ghost" isDisabled={disabled} onPress={() => onChange(false)}>
          {deploying ? t("取消并停止", "Cancel and stop") : t("停止", "Stop")}
        </Button> :
        bg.engine && bg.modelId && <Button size="sm" variant="secondary" isDisabled={disabled} onPress={() => onChange(true)}>
          {t("重新启动", "Restart")}
        </Button>)}
    </div>
    {bg.error && !deploying && <StatusAlert status="warning">{redactSensitiveText(bg.error)}</StatusAlert>}
  </>;
}

export function OrchestratorModelConfirmation({ model, source, settings, mode, legacy, disabled, onCancel, onSave }: {
  mode: "model" | "grant" | "revoke";
  legacy?: "active" | "stopped";
  model?: TopicAssistant; source?: string; settings: KuloSettingsView | null; disabled: boolean;
  onCancel: () => void; onSave: (allow: boolean, expectedModelRevision?: number, expectedRolesRevision?: number) => void;
}) {
  const { t } = useI18n();
  const [allow, setAllow] = useState(mode === "grant");
  const [expectedModelRevision] = useState(settings?.blocks.model.revision);
  const [expectedRolesRevision] = useState(settings?.blocks.roles.revision);
  const mv = settings?.blocks.model.value;
  const id = model?.defaultProvider || "kulo-gateway";
  const api = mv?.customProviders?.find(p => p.id === id);
  const gateway = id === "kulo-gateway";
  const url = gateway ? mv?.baseUrl : api?.baseUrl;
  const endpoint = url && URL.canParse(url) ? new URL(url) : undefined;
  const local = !model?.mainBrain && endpoint && /^https?:$/.test(endpoint.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  const target = model && source ? `${source} · ${model.mainBrain?.modelId ?? model.defaultModel}` : t("模型不可用", "Model unavailable");
  if (mode === "revoke") return <ConfirmDialog open status="warning" title={t("暂停后台推理？", "Pause background inference?")}
    isConfirmDisabled={disabled} isKeyboardDismissDisabled={false} onCancel={onCancel} onConfirm={() => onSave(false)}
    confirmLabel={t("暂停", "Pause")} description={t("将暂停后台生成标题、提取记忆和分拣消息。仍可直接对话。",
      "Pauses background titles, memory extraction and message triage. Direct chat stays available.")} />;
  if (!source && !model?.mainBrain && mode === "model") return <ConfirmDialog open status="warning" title={t("改为跟随 Kulo？", "Follow Kulo?")}
    isConfirmDisabled={disabled} isKeyboardDismissDisabled={false} onCancel={onCancel}
    onConfirm={() => onSave(false, expectedModelRevision)} confirmLabel={t("保存", "Save")}
    description={t("当前没有可跟随的直连模型。保存后将暂停后台推理，请在「模型 & 订阅」中连接直连模型或在此选择 Pi。",
      "There is no direct model to follow. Saving pauses background inference. Connect a direct model in Models & subscriptions or select Pi here.")} />;
  return <ConfirmDialog open status="warning" title={mode === "grant" ? t("允许后台推理？", "Allow background inference?")
    : t("更换 Orchestrator 的模型？", "Change the Orchestrator model?")}
    isConfirmDisabled={disabled || !source || (allow && expectedModelRevision === undefined) || (!!model?.mainBrain && expectedRolesRevision === undefined)}
    isKeyboardDismissDisabled={false} onCancel={onCancel} onConfirm={() => onSave(allow, expectedModelRevision, expectedRolesRevision)}
    confirmLabel={mode === "grant" ? t("允许", "Allow") : allow ? t("保存并允许", "Save and allow") : t("仅用于对话", "Chat only")}
    description={<div className="flex min-w-0 flex-col gap-3">
      <p className="break-words">{target}</p>
      <p>{local ? t("此模型连接到主机上的本地服务。", "This model connects to a local service on the Hub.")
        : t("此模型可能将内容发往云端并产生费用。仅限本地的内容不会外发。", "This model may send content to the cloud and incur charges. Local-only content stays local.")}</p>
      {legacy && <p>{legacy === "active" && t("保存后将停止原托管模型。", "Saving stops the existing managed model. ")}
        {t("允许新模型用于后台任务后，将替换原托管配置。", "Allowing background tasks replaces the existing managed configuration.")}</p>}
      <p>{t("后台推理会读取获准的对话或消息片段，用于生成标题、提取记忆和分拣消息。",
        "Background inference reads permitted excerpts for titles, memory and message triage.")}
        {mode === "model" && t("仅用于对话会暂停这些任务的推理。", " Chat only pauses inference for these tasks.")}</p>
      {mode === "model" && checkItem({ key: "allow", variant: "secondary", isSelected: allow, isDisabled: disabled, onChange: setAllow,
        children: t("允许用于已授权的后台任务", "Allow for authorized background tasks") })}
    </div>} />;
}
