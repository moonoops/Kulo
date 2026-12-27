import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Label, Popover, Separator, Spinner, Switch, Tooltip } from "@heroui/react";
import {
  type EnvNodeDescriptor,
  type KuloSettingsView, type MainBrainConfig, type TopicAssistant, type TopicAssistantChange, type TopicSummary,
} from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, useAsyncAction } from "../../lib/async-hooks";
import { chatModelPicker } from "../settings/main-brain-provider-options";
import { ModelSelectionFields } from "../settings/model-selection-fields";
import { distinctLabels } from "../settings/option-labels";
import { buildProviderModelGroups, effortLabel } from "../settings/settings-helpers";
import { useProviderCatalog } from "../settings/use-provider-catalog";
import { ErrAlert, focusEl, icon } from "./topic-row";

type Patch = Omit<Partial<KuloSettingsView["blocks"]["model"]["value"]>, "mainBrain"> & { mainBrain?: MainBrainConfig | null };

export function ConversationModelSettings(p: {
  settings: KuloSettingsView | null; topic?: TopicSummary; envs?: readonly Pick<EnvNodeDescriptor, "id" | "name">[];
  onChangeAssistant?: (topicId: string, change: TopicAssistantChange) => Promise<void>; disabled?: boolean;
  showProcess: boolean; onShowProcessChange: (show: boolean) => void;
}) {
  const { t, language } = useI18n();
  const [open, setOpen] = useState(false);
  const { providers, loading, error: cErr, refresh } = useProviderCatalog(p.settings);
  const dlg = useRef<HTMLElement>(null);
  const base = p.settings?.blocks.model.value;
  const current = p.topic?.assistant;
  const model = useMemo(() => !base || !current ? base : {
    ...base, ...current, mainBrain: current.mainBrain, defaultProvider: current.defaultProvider,
  }, [base, current]);
  const clients = p.settings?.externalClients;
  const options = useMemo(() => model
    ? chatModelPicker(model, buildProviderModelGroups(model, providers), clients, p.envs)
    : undefined, [model, providers, clients, p.envs, language]);
  const act = options?.active ?? { modelId: "", thinkingLevel: "medium" as const };
  const group = options?.selected;
  const selectedLabel = group ? [group.label, group.accountLabel].filter(Boolean).join(" · ") : options?.missing;
  const mdl = group?.models.find(m => m.id === act.modelId);
  const nm = distinctLabels(group?.models ?? [], m => m.name || m.id, m => m.id).get(act.modelId) || act.modelId.trim();
  const lbl = t("本话题使用", "AI for this topic");
  const sum = nm ? [lbl, selectedLabel, nm, effortLabel(act.thinkingLevel, mdl)].filter(Boolean).join(" · ") : lbl;
  const save = useAsyncAction(async (patch: Patch) => {
    if (!p.onChangeAssistant || !p.topic || !model || p.disabled || p.topic.archived) return;
    const next = { ...model, ...patch };
    let assistant: TopicAssistant;
    if (next.mainBrain) {
      const clientId = next.mainBrain.clientId;
      if (!clientId) throw new Error(t("请重新选择设备上的 AI。", "Choose a connected AI again."));
      assistant = { defaultModel: "", thinkingLevel: next.mainBrain.thinkingLevel, mainBrain: { ...next.mainBrain, clientId } };
    } else {
      assistant = { defaultProvider: next.defaultProvider, defaultModel: next.defaultModel, thinkingLevel: next.thinkingLevel };
    }
    await p.onChangeAssistant(p.topic.id, { assistant, expectedConversationId: p.topic.conversationId, expectedAssistantRevision: p.topic.assistantRevision ?? 0 });
  }, { fallbackError: t("切换本话题的 AI 失败", "Failed to change the AI for this topic") });
  useEffect(() => { if (!save.busy && open) focusEl(dlg.current, true); }, [save.busy, open]);
  const lErr = cErr ? formatRedactedError(cErr, t("加载模型连接失败", "Failed to load model connections")) : undefined;
  const apply = (x: Patch | null) => { if (x) void save.run(x); };
  const onProv = (next: string) => {
    if (!model || !next) return;
    const patch = options?.changeProvider(next);
    if (patch) apply(patch as Patch);
    else save.setError(t("未找到可对话的型号，请重新连接。", "No chat model is available. Reconnect this AI."));
  };
  const body = (
    <Popover.Dialog ref={dlg} className="kulo-compact-fields outline-none">
      <div className="flex items-center justify-between gap-2">
        <Popover.Heading className="text-sm font-semibold text-foreground">{selectedLabel ? `${lbl} · ${selectedLabel}` : lbl}</Popover.Heading>
        {save.busy && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}
      </div>
      <ModelSelectionFields layout="compact" allowClear={false} groups={options?.groups ?? []} providerId={options?.providerId ?? ""}
        missingSource={options?.missing} modelId={act.modelId} thinkingLevel={act.thinkingLevel}
        isDisabled={!model || !p.topic || !p.onChangeAssistant || p.disabled || p.topic.archived || save.busy} isLoading={loading} onProviderChange={onProv}
        onModelChange={(id) => options && apply(options.changeModel(id) as Patch | null)}
        onThinkingChange={(lvl) => options && apply(options.changeThinking(lvl) as Patch | null)} />
      {(save.error || lErr) && <ErrAlert msg={save.error || lErr} retry={!save.error ? () => void refresh() : undefined} />}
      <Separator />
      <Switch className="w-full" isSelected={p.showProcess} onChange={p.onShowProcessChange}>
        <Switch.Content className="kulo-compact-row kulo-compact-row--toggle">
          <Label className="text-sm text-foreground">{t("显示执行过程", "Show execution process")}</Label><Switch.Control><Switch.Thumb /></Switch.Control>
        </Switch.Content>
      </Switch>
    </Popover.Dialog>
  );
  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Tooltip delay={350} isDisabled={open}>
        <Button isIconOnly variant="ghost" aria-label={sum}>{icon("token", 18)}</Button>
        <Tooltip.Content placement="top">{sum}</Tooltip.Content>
      </Tooltip>
      <Popover.Content placement="top start" className="w-[360px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">{body}</Popover.Content>
    </Popover>
  );
}
