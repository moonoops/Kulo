import { useMemo } from "react";
import { Button, Header, Label, ListBox, Select } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { SelectField, StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { specialistClients } from "../collaboration/workspace-agents";
import { chatModelPicker } from "./main-brain-provider-options";
import { distinctLabels } from "./option-labels";
import { buildProviderModelGroups, clampModelEffort, modelEffortOptions } from "./settings-helpers";
import { useProviderCatalog } from "./use-provider-catalog";

type Picker = ReturnType<typeof chatModelPicker>;
const inheritEffort = "~inherit";
const choiceId = (provider: string, model: string) => JSON.stringify([provider, model]);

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

export function AgentModelField({ settings, envs, value, onChange, disabled, initialChoice, specialist, following, override }: {
  settings: P.KuloSettingsView | null;
  envs: P.EnvNodeDescriptor[];
  value?: P.TopicAssistant | null;
  onChange: (value: P.TopicAssistant | null, override?: P.ThinkingEffort) => void;
  disabled: boolean;
  initialChoice?: boolean;
  specialist?: boolean;
  following?: boolean;
  override?: P.ThinkingEffort | null;
}) {
  const { t, language } = useI18n();
  const { providers, loading, error, refresh } = useProviderCatalog(settings);
  const picker = useMemo(() => {
    if (!settings) return;
    const base = settings.blocks.model.value;
    const model = { ...base, ...value, defaultModel: value?.defaultModel ?? "", mainBrain: value?.mainBrain, defaultProvider: value?.defaultProvider };
    return chatModelPicker(model, buildProviderModelGroups(model, providers), specialist ? specialistClients(settings) : settings.externalClients, envs);
  }, [settings, value, providers, envs, language, specialist]);
  const currentModel = picker?.active.modelId ?? value?.mainBrain?.modelId ?? value?.defaultModel;
  const model = picker?.selected?.models.find((m) => m.id === currentModel);
  const unselected = !value || (initialChoice && settings && !loading && !error && !model);
  const selectedKey = following ? "follow" : unselected ? null : model && picker ? choiceId(picker.providerId, picker.active.modelId) : "missing";
  const unavailable = [picker?.missing ?? (value?.mainBrain && settings ? t("型号已失效", "Model unavailable")
    : loading ? t("正在加载", "Loading") : t("不可用", "Unavailable")), currentModel].filter(Boolean).join(" · ");
  const groups = picker?.groups.filter((group) => group.models.length).map((group) => {
    const labels = distinctLabels(group.models, (m) => m.name || m.id, (m) => m.id);
    return {
      ...group,
      options: group.models.map((model) => ({
        key: choiceId(group.providerId, model.id), label: labels.get(model.id)!,
        fullLabel: [group.label, labels.get(model.id)!].join(" · "),
      })),
    };
  }) ?? [];
  const currentLabel = groups.flatMap((g) => g.options).find((m) => m.key === selectedKey)?.fullLabel;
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
      <Select variant="secondary" className="kulo-form-field" fullWidth value={selectedKey} placeholder={empty}
        isDisabled={disabled || (!groups.length && !(specialist && !following))} onChange={(key) => {
          if (key === selectedKey) return;
          if (specialist && key === "follow") return onChange(null);
          if (!picker || !key) return;
          const next = agentModelSelection(picker, String(key), override ?? picker.active.thinkingLevel);
          if (next) onChange(next);
        }}>
        <Label>{t("模型", "Model")}</Label>
        <Select.Trigger>
          <Select.Value className="min-w-0 truncate text-start">{label}</Select.Value>
          <Select.Indicator />
        </Select.Trigger>
        <Select.Popover>
          <ListBox className="max-h-[min(46dvh,380px)] overflow-y-auto overscroll-contain scrollbar" aria-label={t("模型", "Model")}>
            {specialist && <ListBox.Item id="follow" textValue={follow}>{follow}<ListBox.ItemIndicator /></ListBox.Item>}
            {selectedKey === "missing" && (
              <ListBox.Item id="missing" textValue={unavailable} isDisabled>{unavailable}<ListBox.ItemIndicator /></ListBox.Item>
            )}
            {groups.map((group) => (
              <ListBox.Section key={group.providerId}>
                <Header>{group.label}</Header>
                {group.options.map((option) => (
                  <ListBox.Item key={option.key} id={option.key} textValue={option.fullLabel}>
                    <span className="min-w-0 break-words">{option.label}</span><ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox.Section>
            ))}
          </ListBox>
        </Select.Popover>
      </Select>
      {model && (
        <SelectField label={t("默认思考强度", "Default thinking effort")} options={options} value={selectedLevel}
          placeholder={t("不可用", "Unavailable")} isDisabled={disabled || !options.some(o => o.value !== selectedLevel)}
          onChange={changeEffort} />
      )}
      {specialist && !groups.length && !error && (
        <span role="status" className="kulo-item-description">
          {loading ? t("加载中…", "Loading…") : t("请在「模型 & 订阅」中连接直连模型或 Pi。", "Connect a direct model or Pi in Models & subscriptions.")}
        </span>
      )}
      {error && (
        <StatusAlert status="danger" action={<Button variant="ghost" size="sm" onPress={() => void refresh()}>{t("重试", "Retry")}</Button>}>
          {t("加载模型连接失败。", "Could not load model connections.")}
        </StatusAlert>
      )}
    </>
  );
}
