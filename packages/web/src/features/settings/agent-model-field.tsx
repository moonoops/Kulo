import { useId, useMemo, useState } from "react";
import { Button, Label } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { SelectField, StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { AgentModelPicker, choiceId } from "./agent-model-picker";
import { specialistClients } from "../collaboration/workspace-agents";
import { chatModelPicker } from "./main-brain-provider-options";
import { distinctLabels } from "./option-labels";
import { buildProviderModelGroups, clampModelEffort, modelEffortOptions } from "./settings-helpers";
import { useProviderCatalog } from "./use-provider-catalog";

type Picker = ReturnType<typeof chatModelPicker>;
const inheritEffort = "~inherit";

// Each ACP device is a separate source, even if two clients advertise the same
// model. Only use the provider/client binding validated by the chat picker.
export function agentModelSelection(
  picker: Picker, key: string, effort: P.ThinkingEffort,
): P.TopicAssistant | undefined {
  for (const group of picker.groups) {
    const model = group.models.find((m) => choiceId(group.providerId, m.id) === key);
    if (!model) continue;
    const next = picker.changeProvider(group.providerId);
    if (!next) return undefined;
    const thinkingLevel = clampModelEffort(effort, model);
    if (next.mainBrain) {
      const brain = next.mainBrain as P.MainBrainConfig;
      if (!brain.clientId) return undefined;
      return { defaultModel: "", thinkingLevel, mainBrain: { ...brain, modelId: model.id, thinkingLevel } };
    }
    return { defaultProvider: group.providerId, defaultModel: model.id, thinkingLevel };
  }
}

export function AgentModelField({ settings, envs, value, onChange, onSettingsUpdated, disabled, initialChoice, primary, specialist, following, override }: {
  settings: P.KuloSettingsView | null;
  envs: P.EnvNodeDescriptor[];
  value?: P.TopicAssistant | null;
  onChange: (value: P.TopicAssistant | null, override?: P.ThinkingEffort) => void;
  onSettingsUpdated: (settings: P.KuloSettingsView) => void;
  disabled: boolean;
  initialChoice?: boolean;
  primary?: boolean;
  specialist?: boolean;
  following?: boolean;
  override?: P.ThinkingEffort | null;
}) {
  const [open, setOpen] = useState(false);
  const triggerId = useId();
  const { t, language } = useI18n();
  const { providers, loading, error, refresh } = useProviderCatalog(settings);
  const picker = useMemo(() => {
    if (!settings) return;
    const base = settings.blocks.model.value;
    const model = { ...base, ...value, defaultModel: value?.defaultModel ?? "", mainBrain: value?.mainBrain, defaultProvider: value?.defaultProvider };
    return chatModelPicker(model, buildProviderModelGroups(model, providers), specialist ? specialistClients(settings) : settings.externalClients, envs, primary ? "kulo" : "member");
  }, [settings, value, providers, envs, language, specialist, primary]);
  const currentModel = picker?.active.modelId ?? value?.mainBrain?.modelId ?? value?.defaultModel;
  const model = picker?.selected?.models.find((m) => m.id === currentModel);
  const unselected = !value || (initialChoice && settings && !loading && !error && !model);
  const selectedKey = following ? "follow" : unselected ? null : model && picker ? choiceId(picker.providerId, picker.active.modelId) : "missing";
  const unavailable = [picker?.missing ?? (value?.mainBrain && settings ? t("型号已失效", "Model unavailable")
    : loading ? t("正在加载", "Loading") : t("不可用", "Unavailable")), currentModel].filter(Boolean).join(" · ");
  const source = picker?.selected;
  const currentLabel = model && source && [source.label, source.accountLabel,
    distinctLabels(source.models, m => m.name || m.id, m => m.id).get(model.id)].filter(Boolean).join(" · ");
  const empty = t("未选择", "Not selected");
  const follow = t("跟随 Kulo", "Follow Kulo");
  const label = selectedKey === "follow" ? follow : selectedKey === null ? empty : currentLabel ?? unavailable;
  const efforts = model ? modelEffortOptions(model) : [];
  const level = following ? override ?? inheritEffort : picker?.active.thinkingLevel;
  const inherited = following && model && value ? clampModelEffort(value.thinkingLevel, model) : undefined;
  const inheritedLabel = efforts.find(o => o.value === inherited)?.label;
  const options = following
    ? [{ value: inheritEffort, label: inheritedLabel ? `${follow} · ${inheritedLabel}` : follow }, ...efforts]
    : efforts;
  const selectedLevel = level && options.some(o => o.value === level) ? level : null;
  const changeEffort = (next: P.ThinkingEffort) => {
    if (next === level) return;
    if (following) return onChange(null, next === inheritEffort ? undefined : next);
    const patch = picker?.changeThinking(next);
    if (value && patch) onChange({ ...value, ...patch, thinkingLevel: next });
  };

  return (
    <>
      <div className="kulo-form-field">
        <Label htmlFor={triggerId}>{t("模型", "Model")}</Label>
        <Button id={triggerId} variant="secondary" className="min-w-0 justify-between px-3 font-normal" fullWidth
          aria-label={t("选择模型", "Choose model")} aria-description={label} aria-haspopup="dialog" aria-expanded={open}
          isDisabled={disabled || !settings} onPress={() => setOpen(true)}>
          <span className="min-w-0 truncate text-start">{label}</span><KuloIcon name="chevron-down" size={16} />
        </Button>
        {open && settings && picker && <AgentModelPicker settings={settings} envs={envs} picker={picker} selectedKey={selectedKey}
          onSettingsUpdated={onSettingsUpdated} specialist={specialist} disabled={disabled} onClose={() => setOpen(false)}
          loading={loading} catalogError={!!error} refresh={refresh} onSelect={key => {
            setOpen(false);
            if (key === selectedKey) return;
            if (specialist && key === "follow") return onChange(null);
            const next = agentModelSelection(picker, key, override ?? picker.active.thinkingLevel);
            if (next) onChange(next);
          }} />}
      </div>
      {model && (
        <SelectField label={t("默认思考强度", "Default thinking effort")} options={options} value={selectedLevel}
          placeholder={t("不可用", "Unavailable")} isDisabled={disabled || !options.some(o => o.value !== selectedLevel)}
          onChange={changeEffort} />
      )}
      {error && !open && (
        <StatusAlert status="danger" action={<Button variant="ghost" size="sm" onPress={() => void refresh()}>{t("重试", "Retry")}</Button>}>
          {t("加载模型连接失败。", "Could not load model connections.")}
        </StatusAlert>
      )}
    </>
  );
}
