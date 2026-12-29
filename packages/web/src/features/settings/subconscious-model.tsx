import { useEffect, useState } from "react";
import { AlertDialog, Button, Chip, Spinner } from "@heroui/react";
import {
  EXTERNAL_AGENT_COMPLETION_CAPABILITY, isHubRemoteAgentBinding, redactSensitiveText, resolveSubconsciousModel, verifiedChatModel,
  type AssistantBackgroundModelStatus, type EnvNodeDescriptor, type KuloSettingsView,
  type SubconsciousModelInput, type SubconsciousModelView, type ThinkingEffort, type TopicAssistant,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useKeyedAction, useWorkspaceSnapshot } from "../../lib/async-hooks";
import { AgentModelField, agentModelOptions } from "./agent-model-field";
import { modelEffortOptions } from "./settings-helpers";
import { useProviderCatalog } from "./use-provider-catalog";

interface BackgroundModelView {
  backgroundModel: AssistantBackgroundModelStatus;
  subconsciousModel?: SubconsciousModelView;
  localHost?: boolean;
  canManageHub?: boolean;
}
type LegacyConfig =
  | { mode: "off"; onlyIfProviderId?: string; expectedRevision: number }
  | { mode: "local-managed"; engine: "omlx" | "ollama"; modelId: string; confirmed: true; expectedRevision: number };
const path = "/api/assistant/background-model";
export const backgroundModelApi = {
  get: (signal?: AbortSignal) => rest.get<BackgroundModelView>(path, { signal }),
  configure: (body: LegacyConfig) => rest.post<BackgroundModelView>(path, body),
};

const pending = (bg?: AssistantBackgroundModelStatus) => bg?.job?.status === "running" || bg?.job?.status === "queued";
type Selection = Pick<SubconsciousModelView, "assistant" | "thinkingLevelOverride" | "managed">;
type Decision = "model" | "grant" | "pause";
type Edit = { initial: SubconsciousModelView; choice: Selection };
type Props = {
  enabled: boolean; connected: boolean; revision?: number; settings: KuloSettingsView | null; envs: EnvNodeDescriptor[];
  primary?: TopicAssistant | null; original?: TopicAssistant | null;
};

function destination(model?: TopicAssistant) {
  return model?.mainBrain ? JSON.stringify([model.mainBrain.provider, model.mainBrain.clientId, model.mainBrain.modelId])
    : model && JSON.stringify([model.defaultProvider || "kulo-gateway", model.defaultModel]);
}
function changed(base: Selection, choice: Selection) {
  return !!base.managed !== !!choice.managed || destination(base.assistant ?? undefined) !== destination(choice.assistant ?? undefined)
    || base.assistant?.thinkingLevel !== choice.assistant?.thinkingLevel || base.thinkingLevelOverride !== choice.thinkingLevelOverride;
}
function useManagedModel({ enabled, connected, revision, settings }: Props) {
  const { t } = useI18n();
  const [poll, setPoll] = useState(false);
  // The Hub keeps the deployment POST open until the runtime is ready. Keep
  // reading its job while it runs so the same window can still cancel it.
  const start = useKeyedAction(t("启动托管模型失败。", "Could not start the managed model."));
  const stop = useKeyedAction(t("停止托管模型失败。", "Could not stop the managed model."));
  const snap = useWorkspaceSnapshot<BackgroundModelView>({
    enabled: enabled && !!settings, connected, load: backgroundModelApi.get, pollMs: 2000, poll: (poll || !!start.busy) && !stop.busy,
    deps: [revision, settings?.blocks.model.revision, settings?.blocks.roles.revision],
    fallbackError: t("读取潜意识模型失败。", "Could not load the subconscious model."),
  });
  const bg = snap.snapshot?.backgroundModel;
  const deploying = pending(bg);
  useEffect(() => { setPoll(deploying); }, [deploying]);
  const busy = !!stop.busy;
  const change = (restart: boolean) => {
    if (!bg || !connected || busy || (start.busy && !deploying) || snap.snapshot?.canManageHub === false) return;
    const { engine, modelId, revision: expectedRevision } = bg;
    if (restart && (!engine || !modelId)) return;
    const action = restart ? start : stop;
    (restart ? stop : start).setError(undefined);
    void action.run(restart ? "start" : "stop", () => backgroundModelApi.configure(restart
      ? { mode: "local-managed", engine: engine!, modelId: modelId!, confirmed: true, expectedRevision }
      : { mode: "off", expectedRevision }), {
      onSuccess: () => { void snap.refresh(); },
      onError: (message, cause) => {
        action.setError(cause instanceof KuloApiError && cause.status === 409
          ? t("模型已在其他窗口更新。请核对后再试。", "The model changed elsewhere. Review it before retrying.") : message);
        void snap.refresh();
      },
    });
  };
  return { ...snap, deploying, starting: !!start.busy, busy, change, manageError: stop.error || start.error };
}

// Pin the exact grant and model versions the user edited. Refreshing while a draft
// or a confirmation is open may invalidate that draft, never rebase it silently.
export function useSubconsciousModel(p: Props) {
  const { t } = useI18n();
  const { settings, primary, original, envs, enabled, connected, revision } = p;
  const snap = useManagedModel(p);
  const catalog = useProviderCatalog(enabled ? settings : null);
  const [edit, setEdit] = useState<Edit>();
  const incoming = snap.snapshot?.subconsciousModel;
  const bg = snap.snapshot?.backgroundModel;
  const initial = edit?.initial ?? incoming;
  const choice = edit?.choice ?? initial;
  const dirty = !!edit && changed(edit.initial, edit.choice);
  const following = !!choice && !choice.assistant && !choice.managed;
  const follow = resolveSubconsciousModel(primary ?? undefined, {});
  const selected = choice && !choice.managed ? resolveSubconsciousModel(primary ?? undefined, choice) : undefined;
  const previous = initial && !initial.managed ? resolveSubconsciousModel(original ?? undefined, initial) : undefined;
  const targetChanged = destination(previous) !== destination(selected);
  const conflict = !!initial && (initial.primaryRevision !== revision || initial.primaryRevision !== incoming?.primaryRevision ||
    initial.memberRevision !== incoming?.memberRevision || initial.modelRevision !== incoming?.modelRevision || initial.rolesRevision !== incoming?.rolesRevision ||
    initial.backgroundRevision !== bg?.revision || initial.backgroundRevision !== incoming?.backgroundRevision ||
    initial.modelRevision !== settings?.blocks.model.revision || initial.rolesRevision !== settings?.blocks.roles.revision);
  const denied = snap.snapshot?.canManageHub === false;
  const ready = connected && !!initial && !denied && !snap.loading && !snap.error && !conflict && !snap.deploying && !snap.starting && !snap.busy;

  const picker = settings && selected ? agentModelOptions(settings, envs, selected, catalog.providers, true) : undefined;
  const group = picker?.selected;
  const model = group?.models.find(m => m.id === picker?.active.modelId);
  const unsupportedEffort = !!model && !!selected && !modelEffortOptions(model).some(o => o.value === selected.thinkingLevel);
  const client = selected?.mainBrain?.clientId ? settings?.externalClients?.[selected.mainBrain.clientId] : undefined;
  const device = client && envs.find(e => e.id === client.envId);
  const unsupportedDevice = device && device.kind !== "local" && !device.capabilities.includes(EXTERNAL_AGENT_COMPLETION_CAPABILITY);
  const primaryClient = follow?.mainBrain?.clientId ? settings?.externalClients?.[follow.mainBrain.clientId] : undefined;
  const primaryDevice = primaryClient && envs.find(e => e.id === primaryClient.envId);
  const canFollow = !!follow && (!follow.mainBrain || !!(primaryClient && !isHubRemoteAgentBinding(primaryClient) &&
    verifiedChatModel(primaryClient, follow.mainBrain) && primaryDevice?.online &&
    (primaryDevice.kind === "local" || primaryDevice.capabilities.includes(EXTERNAL_AGENT_COMPLETION_CAPABILITY))));
  const reason = following && !follow ? primary?.mainBrain?.provider === "acp:antigravity"
    ? t("Antigravity 暂不支持潜意识模型。", "Antigravity cannot be used as a subconscious model.")
    : t("暂无可跟随的主模型。", "No eligible primary model to follow.")
    : selected?.mainBrain && client && !device?.online ? t("所选设备离线。", "The selected device is offline.")
    : unsupportedDevice ? t("请更新所选设备的 Kulo。", "Update Kulo on the selected device.")
    : unsupportedEffort ? t("原思考强度不适用于此模型，请重新选择。", "Choose a thinking effort supported by this model.")
    : !choice?.managed && choice && !model && !catalog.loading ? t("潜意识模型不可用，请检查连接。", "Subconscious model unavailable. Check its connection.") : undefined;
  const source = model && !reason && (selected?.mainBrain || (!catalog.loading && !catalog.error))
    ? [group?.label, group?.accountLabel].filter(Boolean).join(" · ") : undefined;
  // Changing an effort or toggling follow for the very same approved destination
  // is not a request for new consent. An explicit pause stays paused.
  const needsDecision = !!initial && !choice?.managed && (dirty || following && targetChanged) &&
    (initial.managed || (targetChanged && initial.consent !== "declined"));
  const blocked = (dirty && (!ready || !source)) ||
    (following && targetChanged && !!initial && (conflict || unsupportedEffort));
  const permission = !dirty && !targetChanged && !choice?.managed && initial
    ? initial.consent === "granted" ? "pause" : source ? "grant" : undefined : undefined;
  const choose = (assistant: TopicAssistant | null, thinkingLevelOverride?: ThinkingEffort) => {
    if (!ready || !initial) return;
    const next = { assistant, thinkingLevelOverride };
    setEdit(changed(initial, next) || targetChanged ? { initial, choice: next } : undefined);
  };
  const freeze = () => {
    if (initial && choice && !edit && !choice.managed) setEdit({ initial, choice });
  };
  function input(consent?: SubconsciousModelInput["consent"]): SubconsciousModelInput | undefined {
    if (!choice || !initial || choice.managed || (!dirty && !consent)) return;
    const { memberRevision, backgroundRevision, modelRevision, rolesRevision } = initial;
    return { memberRevision, backgroundRevision, modelRevision, rolesRevision,
      assistant: choice.assistant, ...(!choice.assistant && { thinkingLevelOverride: choice.thinkingLevelOverride ?? null }),
      ...(consent && { consent }) };
  }
  function reset() {
    setEdit(undefined);
    snap.setSnapshot(null);
    void snap.refresh();
  }
  return {
    busy: snap.busy, ready, dirty, blocked, conflict, freeze, reset, input,
    needsDecision: !!(needsDecision && ready && (source || initial?.managed)),
    confirmation: { model: selected, settings, source, managed: !!initial?.managed },
    fields({ disabled, otherDirty, onConfirm, onReload, onSettingsUpdated }: {
      disabled: boolean; otherDirty: boolean; onConfirm: (mode: Decision) => void; onReload: () => void;
      onSettingsUpdated: (view: KuloSettingsView) => void;
    }) {
      if (!enabled || !settings) return null;
      const locked = disabled || !ready;
      const action = permission && !otherDirty && <Button variant="ghost" className="shrink-0"
        aria-label={permission === "grant" ? t("允许使用潜意识模型", "Allow subconscious model") : t("暂停潜意识模型", "Pause subconscious model")}
        isDisabled={locked} onPress={() => { freeze(); onConfirm(permission); }}>
        {permission === "pause" ? t("暂停", "Pause") : initial?.consent === "declined" ? t("恢复", "Resume") : t("允许", "Allow")}
      </Button>;
      return <>
        {choice && <AgentModelField purpose="subconscious" settings={settings} envs={envs} specialist
          value={following ? follow : selected} following={following} override={choice.thinkingLevelOverride}
          action={action} canFollow={canFollow} managedLabel={choice.managed ? bg?.modelId ?? t("托管模型", "Managed model") : undefined}
          onChange={choose} disabled={locked} onSettingsUpdated={onSettingsUpdated} />}
        {snap.loading && !bg && <Spinner size="sm" aria-label={t("读取潜意识模型", "Loading subconscious model")} />}
        {snap.error ? <StatusAlert status="danger" action={<Button variant="ghost" size="sm" isDisabled={!connected || snap.loading || disabled}
          onPress={() => void snap.refresh()}>{t("重试", "Retry")}</Button>}>{snap.error}</StatusAlert>
          : denied ? <StatusAlert status="warning">{t("没有管理潜意识模型的权限。", "You cannot manage the subconscious model.")}</StatusAlert>
          : conflict ? <StatusAlert status="warning" action={<Button size="sm" variant="ghost" isDisabled={!connected || disabled}
            onPress={onReload}>{t("重新加载", "Reload")}</Button>}>{t("模型设置已变化，草稿已保留。", "Model settings changed. Your draft is preserved.")}</StatusAlert>
          : snap.snapshot && !initial ? <StatusAlert status="warning">{t("升级 Hub 后可设置潜意识模型。", "Update the Hub to configure the subconscious model.")}</StatusAlert>
          : reason ? <StatusAlert status="warning">{reason}</StatusAlert>
          : !dirty && !targetChanged && initial?.consent === "stale" &&
            <StatusAlert status="warning">{t("原授权已失效，请核对模型来源。", "Previous permission expired. Review the model source.")}</StatusAlert>}
        {snap.snapshot && bg && initial && (snap.deploying || (!dirty && !reason)) && <ManagedModelControls view={snap.snapshot} onChange={snap.change}
          starting={snap.starting}
          disabled={!connected || disabled || snap.busy || snap.loading || !!snap.error || conflict} />}
        {snap.manageError && <StatusAlert status="danger">{snap.manageError}</StatusAlert>}
      </>;
    },
  };
}

export function ManagedModelControls({ view, disabled, starting, onChange }: {
  view: BackgroundModelView; disabled: boolean; starting?: boolean; onChange: (restart: boolean) => void;
}) {
  const { t } = useI18n();
  const bg = view.backgroundModel;
  const deploying = pending(bg);
  if (bg.mode === "kulo-provider" && !deploying) return bg.error ? <StatusAlert status="warning">{redactSensitiveText(bg.error)}</StatusAlert> : null;
  if (bg.mode !== "local-managed" && !deploying && !(bg.engine && bg.modelId)) return null;
  const engine = bg.engine === "ollama" ? "Ollama" : "oMLX";
  const label = !bg.engine ? t("托管模型", "Managed model") : view.localHost === false ? t(`主机托管（${engine}）`, `Host managed (${engine})`)
    : t(`本机托管（${engine}）`, `Local managed (${engine})`);
  return <>
    <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1 break-all text-sm">{label} {bg.engine && bg.modelId}</span>
      <Chip size="sm" variant="soft" color={deploying ? "default" : bg.running ? "success" : "warning"}>
        {deploying ? bg.job?.progress || t("正在启动…", "Starting…") : bg.running ? t("运行中", "Running") : t("未运行", "Stopped")}
      </Chip>
      {view.canManageHub !== false && (deploying || bg.running ?
        <Button size="sm" variant="ghost" isDisabled={disabled} onPress={() => onChange(false)}>
          {deploying ? t("取消并停止", "Cancel and stop") : t("停止", "Stop")}
        </Button> :
        bg.engine && bg.modelId && <Button size="sm" variant="secondary" isDisabled={disabled || starting} isPending={starting} onPress={() => onChange(true)}>
          {t("重新启动", "Restart")}
        </Button>)}
    </div>
    {bg.error && !deploying && <StatusAlert status="warning">{redactSensitiveText(bg.error)}</StatusAlert>}
  </>;
}

export function SubconsciousModelConfirmation({ model, source, settings, mode, managed, disabled, onCancel, onSave }: {
  mode: Decision; managed: boolean; model?: TopicAssistant; source?: string; settings: KuloSettingsView | null;
  disabled: boolean; onCancel: () => void; onSave: (consent: "grant" | "pause") => void;
}) {
  const { t } = useI18n();
  const mv = settings?.blocks.model.value;
  const id = model?.defaultProvider || "kulo-gateway";
  const url = model?.mainBrain ? undefined : id === "kulo-gateway" ? mv?.baseUrl : mv?.customProviders?.find(p => p.id === id)?.baseUrl;
  const endpoint = url && URL.canParse(url) ? new URL(url) : undefined;
  const origin = endpoint && /^https?:$/.test(endpoint.protocol) ? endpoint.origin : undefined;
  const local = origin && endpoint && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  const target = [source, model?.mainBrain?.modelId ?? model?.defaultModel, origin].filter(Boolean).join(" · ");
  if (mode === "pause") return <ConfirmDialog open status="warning" title={t("暂停潜意识模型？", "Pause the subconscious model?")}
    isConfirmDisabled={disabled} isKeyboardDismissDisabled={false} onCancel={onCancel} onConfirm={() => onSave("pause")}
    confirmLabel={t("暂停", "Pause")} description={t("将暂停记忆整理、分拣消息和群聊自动选人。仍可直接对话或点名。",
      "Pauses memory organization, message triage and automatic group routing. Direct chats and mentions stay available.")} />;
  return <AlertDialog isOpen onOpenChange={open => { if (!open) onCancel(); }}>
    <AlertDialog.Backdrop isOpen onOpenChange={open => { if (!open) onCancel(); }}>
      <AlertDialog.Container placement="center" size="md">
        <AlertDialog.Dialog>
          <AlertDialog.Header>
            <AlertDialog.Heading>{t("允许使用潜意识模型？", "Allow the subconscious model?")}</AlertDialog.Heading>
          </AlertDialog.Header>
          <AlertDialog.Body>
            <p className="wrap-anywhere">{target}</p>
            <p>{t("仅使用获准的对话和消息片段，用于整理记忆、生成标题、分拣消息和协调群聊。",
              "Uses permitted excerpts to organize memories, generate titles, triage messages and coordinate group chats.")}</p>
            <p>{local ? t("此模型连接到主机上的本地服务。", "This model connects to a local service on the Hub.")
              : t("内容可能发往云端并产生费用。仅限本地的内容不会外发。", "Content may go to the cloud and incur charges. Local-only content stays local.")}</p>
            {managed && <p>{t("保存后将停止并替换原托管模型。", "Saving will stop and replace the managed model.")}</p>}
            {disabled && <p role="alert">{t("设置或连接已更改，请取消后核对。", "Settings or connectivity changed. Cancel and review.")}</p>}
          </AlertDialog.Body>
          <AlertDialog.Footer className="flex-wrap">
            <Button variant="tertiary" onPress={onCancel}>{t("取消", "Cancel")}</Button>
            {mode === "model" && <Button variant="secondary" isDisabled={disabled} onPress={() => onSave("pause")}>
              {t("保存并暂停潜意识", "Save and pause subconscious model")}
            </Button>}
            <Button variant="primary" isDisabled={disabled || !source} onPress={() => onSave("grant")}>
              {t("允许并保存", "Allow and save")}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Dialog>
      </AlertDialog.Container>
    </AlertDialog.Backdrop>
  </AlertDialog>;
}
