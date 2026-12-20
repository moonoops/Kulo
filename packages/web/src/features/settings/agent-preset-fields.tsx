import type { ReactNode } from "react";
import { ComboBox, Description, Fieldset, Header, Input, Label, ListBox, Select, TextArea, TextField } from "@heroui/react";
import {
  resolveExternalModelEffortPolicy, type EnvNodeDescriptor, type ExternalAgentKind,
  type ExternalAgentModelInfo, type ExternalAgentServiceTierInfo, type ExternalClientConnection,
  type KuloSettingsView, type RolePreset,
} from "@kulo/protocol";
import { FormField, SelectField, SwitchRow } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { ROLE_EFFORT_OPTIONS, clampModelEffort, effortLabel, modelEffortOptions, selectedDefaultProvider, type ProviderModelGroup } from "./settings-helpers";
import { externalClientFlags, externalClientStatusLabel, externalClientTargets, findExternalModel, roleExternalClientId, switchRoleEngine } from "./worker-role-settings";

const DEFAULT_MODEL_KEY = "__default__";
const ESCALATION_DISABLED_KEY = "__disabled__";
const BUILTIN_ENGINE_KEY = "__builtin__";
const CLIENT_DEFAULT_KEY = "__client_default__";
const TIER_LABELS: Record<string, string> = {
  fast: "Fast", ultrafast: "Ultra Fast", ultra_fast: "Ultra Fast", "ultra-fast": "Ultra Fast", flex: "Flex", priority: "Priority",
};

function parseModelKey(key: string, groups: readonly ProviderModelGroup[]) {
  const sep = key.indexOf("::");
  if (sep <= 0) return null;
  const provider = key.slice(0, sep).trim(), modelId = key.slice(sep + 2).trim();
  if (!provider || !modelId) return null;
  return { provider, modelId, model: groups.find((g) => g.providerId === provider)?.models.find((m) => m.id === modelId) };
}

export function applyEscalationModelChange(value: RolePreset, key: string, groups: readonly ProviderModelGroup[]): RolePreset {
  if (!key || key === ESCALATION_DISABLED_KEY) {
    const { escalationModel: _e, ...rest } = value;
    return rest;
  }
  const parsed = parseModelKey(key, groups);
  if (!parsed) return value;
  const prev = value.escalationModel?.thinkingLevel;
  const thinkingLevel = prev && prev !== "auto" && parsed.model ? clampModelEffort(prev, parsed.model) : prev;
  return { ...value, escalationModel: { provider: parsed.provider, modelId: parsed.modelId, ...(thinkingLevel ? { thinkingLevel } : {}) } };
}

export function applyExternalModelChange(
  value: RolePreset, nextRaw: string, externalModels: readonly ExternalAgentModelInfo[], externalKind?: ExternalAgentKind | string,
): RolePreset {
  const nextModel = findExternalModel(externalModels, nextRaw);
  const policy = resolveExternalModelEffortPolicy(nextModel, externalKind, externalModels);
  const cur = value.thinkingLevel ?? "auto";
  const thinkingLevel = policy.capability === "unsupported"
    || (cur !== "auto" && policy.capability === "supported" && !policy.efforts.includes(cur)) ? "auto" : cur;
  const curTier = value.serviceTier?.trim() || "";
  const serviceTier = curTier && nextModel && !(nextModel.serviceTiers ?? []).some((t) => t.id === curTier) ? undefined : value.serviceTier;
  return { ...value, provider: undefined, modelId: nextRaw || undefined, thinkingLevel, serviceTier };
}

export function externalEffortLabel(effort: string, t: (zh: string, en: string) => string): string {
  if (!effort || effort === "auto") return t("自动", "Auto");
  if (effort === "adaptive") return t("自适应", "Adaptive");
  if (effort === "none" || effort === "disabled") return t("关闭", "Off");
  return effortLabel(effort);
}

export function externalServiceTierLabel(tier: string | ExternalAgentServiceTierInfo | undefined, t: (zh: string, en: string) => string): string {
  const id = typeof tier === "string" ? tier : tier?.id, name = typeof tier === "string" ? undefined : tier?.name?.trim();
  if (!id || id === "auto" || id === CLIENT_DEFAULT_KEY) return t("客户端默认", "Client default");
  if (name) return name;
  const lower = id.toLowerCase();
  return lower === "default" || lower === "standard" ? t("标准", "Standard") : (TIER_LABELS[lower] ?? id);
}

const GroupSection = ({ title, disabled, divider, children }: { title: string; disabled: boolean; divider?: boolean; children: ReactNode }) => (
  <Fieldset className={divider ? "gap-4 border-t border-separator pt-4" : "gap-4"} disabled={disabled}>
    <Fieldset.Legend className="kulo-group-title">{title}</Fieldset.Legend>
    <Fieldset.Group className="kulo-form-stack space-y-0">{children}</Fieldset.Group>
  </Fieldset>
);

function GroupedModelSelect({ label, value, noneKey, noneLabel, missingId, groups, onChange }: {
  label: string; value: string; noneKey: string; noneLabel: string; missingId?: string; groups: ProviderModelGroup[]; onChange: (key: string) => void;
}) {
  const { t } = useI18n();
  const selected = parseModelKey(value, groups);
  const source = groups.find((g) => g.providerId === selected?.provider)?.label ?? selected?.provider;
  const display = selected?.model && source ? `${selected.modelId} · ${source}` : undefined;
  return (
    <Select variant="primary" value={value} onChange={(k) => onChange(String(k ?? noneKey))} fullWidth className="kulo-form-field">
      <Label className="text-sm text-foreground">{label}</Label>
      <Select.Trigger><Select.Value className="truncate">{display}</Select.Value><Select.Indicator /></Select.Trigger>
      <Select.Popover>
        <ListBox>
          <ListBox.Item id={noneKey} textValue={noneLabel}>{noneLabel}<ListBox.ItemIndicator /></ListBox.Item>
          {missingId && (
            <ListBox.Item id={value} textValue={missingId}>
              <span className="min-w-0 whitespace-normal break-all">{groups.length > 0 ? t(`${missingId}（未添加）`, `${missingId} (not added)`) : missingId}</span>
              <ListBox.ItemIndicator />
            </ListBox.Item>
          )}
          {groups.map((g) => (
            <ListBox.Section key={g.providerId}>
              <Header>{g.label}</Header>
              {g.models.map((item) => (
                <ListBox.Item key={item.id} id={`${g.providerId}::${item.id}`} textValue={`${item.id} · ${g.label}`}>
                  <span className="min-w-0 whitespace-normal break-all">{item.id}</span><ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox.Section>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

export function AgentPresetFields({
  value, onChange, groups = [], defaultModel, externalClient, externalClients = [], envs = [], isDisabled = false, isCreating = false,
}: {
  value: RolePreset; onChange: (value: RolePreset) => void; groups?: ProviderModelGroup[];
  defaultModel?: KuloSettingsView["blocks"]["model"]["value"]; externalClient?: ExternalClientConnection;
  externalClients?: ExternalClientConnection[]; envs?: EnvNodeDescriptor[]; isDisabled?: boolean; isCreating?: boolean;
}) {
  const { t } = useI18n();
  const patch = (p: Partial<RolePreset>) => onChange({ ...value, ...p });
  const valueClientId = roleExternalClientId(value);
  const resolvedClient = externalClient ?? (valueClientId ? externalClients.find((i) => i.id === valueClientId) : undefined);
  const isExternal = Boolean(resolvedClient || value.external || value.externalClientId);
  const selectedEngineKey = isExternal ? (resolvedClient?.id ?? valueClientId ?? BUILTIN_ENGINE_KEY) : BUILTIN_ENGINE_KEY;
  const engineClients: ExternalClientConnection[] = [
    ...externalClients,
    ...(isExternal && valueClientId && !externalClients.some((i) => i.id === valueClientId) && value.external
      ? [{ id: valueClientId, ...value.external, models: [], updatedAt: 0 }] : []),
  ];

  const hasGroupModel = (prov: string, id: string) => Boolean(prov && id && groups.some((g) => g.providerId === prov && g.models.some((m) => m.id === id)));
  const providerId = value.provider?.trim() || (defaultModel ? selectedDefaultProvider(defaultModel) : "");
  const modelId = value.modelId?.trim() || "";
  const model = groups.find((g) => g.providerId === providerId)?.models.find((m) => m.id === (modelId || defaultModel?.defaultModel));
  const escProv = value.escalationModel?.provider?.trim() || "", escModelId = value.escalationModel?.modelId?.trim() || "";

  const extModels = resolvedClient?.models ?? [], extKind = resolvedClient?.kind ?? value.external?.kind;
  const matchedExt = findExternalModel(extModels, modelId);
  const extPolicy = isExternal ? resolveExternalModelEffortPolicy(matchedExt, extKind, extModels) : undefined;
  const showEffort = !isExternal || Boolean(extPolicy?.showSelector);

  const efforts = isExternal
    ? [
        { value: "auto", label: t("自动", "Auto") },
        ...(extPolicy?.efforts ?? []).filter((i) => i !== "auto").map((i) => ({ value: i, label: externalEffortLabel(i, t) })),
      ]
    : model
      ? [{ value: "auto", label: t("自动", "Auto") }, ...modelEffortOptions(model)]
      : ROLE_EFFORT_OPTIONS.map((o) => ({ ...o, label: effortLabel(o.value) }));
  if (showEffort && value.thinkingLevel && !efforts.some((o) => o.value === value.thinkingLevel)) {
    efforts.push({
      value: value.thinkingLevel,
      label: isExternal ? externalEffortLabel(value.thinkingLevel, t) : effortLabel(value.thinkingLevel, model),
    });
  }

  const availTiers = matchedExt
    ? (matchedExt.serviceTiers ?? [])
    : [...new Map(extModels.flatMap((m) => (m.serviceTiers ?? []).map((x) => [x.id, x] as const))).values()];
  const curTier = value.serviceTier?.trim() || "";
  const tierOptions = [
    { value: CLIENT_DEFAULT_KEY, label: t("客户端默认", "Client default") },
    ...availTiers.map((tier) => ({ value: tier.id, label: externalServiceTierLabel(tier, t) })),
    ...(curTier && !availTiers.some((tier) => tier.id === curTier) ? [{ value: curTier, label: externalServiceTierLabel(curTier, t) }] : []),
  ];
  const targets = externalClientTargets(engineClients, envs);
  const engineOptions = [
    ...(!isExternal && !isCreating
      ? [{ value: BUILTIN_ENGINE_KEY, label: t("内置引擎（已停用）", "Built-in engine (retired)"), disabled: true }]
      : []),
    ...engineClients.map((c) => {
      const f = externalClientFlags(c, envs);
      return {
        value: c.id,
        label: `${targets.get(c.id)!}${externalClientStatusLabel(f, t, "suffix")}`,
        disabled: !f.ready && c.id !== selectedEngineKey,
      };
    }),
  ];
  const updateExtModel = (raw: string) => onChange(applyExternalModelChange(value, raw, extModels, extKind));

  return (
    <div className="kulo-form-stack">
      <GroupSection title={t("基本设置", "General")} disabled={isDisabled}>
        <FormField
          variant="primary" label={t("智能体名称", "Agent name")} isRequired value={value.label}
          placeholder={isCreating ? t("例如：数据分析师", "e.g. Data analyst") : undefined}
          onChange={(label) => patch({ label })}
        />
        {isCreating && (
          <FormField
            variant="primary" label={t("智能体标识", "Agent ID")} isRequired value={value.id}
            placeholder={t("例如：analyst", "e.g. analyst")} maxLength={40} pattern="[a-z][a-z0-9_\-]{0,39}"
            onChange={(id) => patch({ id })}
          />
        )}
        {!externalClient && (externalClients.length > 0 || isExternal) && engineOptions.length > 0 && (
          <SelectField
            label={t("运行引擎", "Execution engine")} variant="primary" value={selectedEngineKey} options={engineOptions}
            onChange={(key) => onChange(switchRoleEngine(value, key === BUILTIN_ENGINE_KEY ? undefined : engineClients.find((i) => i.id === key)))}
          />
        )}
        <div className="flex flex-col gap-1">
          <SwitchRow layout="form" label={t("只读模式", "Read-only mode")} isSelected={Boolean(value.readOnly)} onChange={(readOnly) => patch({ readOnly })} />
          <SwitchRow layout="form" label={t("允许跨智能体协作", "Allow cross-agent collaboration")} isSelected={Boolean(value.allowSubagents)} onChange={(allowSubagents) => patch({ allowSubagents })} />
        </div>
      </GroupSection>

      <GroupSection title={t("模型与思考", "Model and thinking")} disabled={isDisabled} divider>
        {isExternal ? (
          <ComboBox variant="primary" className="kulo-form-field" fullWidth inputValue={value.modelId ?? ""}
            selectedKey={modelId ? (extModels.some((i) => i.id === modelId) ? modelId : null) : CLIENT_DEFAULT_KEY}
            allowsCustomValue menuTrigger="focus" defaultFilter={() => true} isDisabled={isDisabled} onInputChange={updateExtModel}
            onSelectionChange={(k) => { if (k === CLIENT_DEFAULT_KEY) updateExtModel(""); else if (k !== null) updateExtModel(String(k)); }}>
            <Label className="text-sm text-foreground">{t("智能体模型", "Agent model")}</Label>
            <ComboBox.InputGroup>
              <Input placeholder={t("客户端默认", "Client default")} spellCheck={false} />
              <ComboBox.Trigger aria-label={t("展开客户端模型列表", "Open client model list")} />
            </ComboBox.InputGroup>
            <ComboBox.Popover>
              <ListBox renderEmptyState={() => <span className="p-3 text-sm text-muted">{t("直接使用输入的模型 ID", "Use the entered model ID")}</span>}>
                <ListBox.Item id={CLIENT_DEFAULT_KEY} textValue="" aria-label={t("客户端默认", "Client default")}>{t("客户端默认", "Client default")}<ListBox.ItemIndicator /></ListBox.Item>
                {extModels.map((item) => (
                  <ListBox.Item key={item.id} id={item.id} textValue={item.id}>
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="min-w-0 whitespace-normal break-all">{item.name || item.id}{item.isDefault ? ` (${t("默认", "Default")})` : ""}</span>
                      {item.name && item.name !== item.id && <span className="min-w-0 whitespace-normal break-all text-xs text-muted">{item.id}</span>}
                    </span>
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </ComboBox.Popover>
          </ComboBox>
        ) : (
          <GroupedModelSelect label={t("智能体模型", "Agent model")} value={modelId ? `${providerId}::${modelId}` : DEFAULT_MODEL_KEY} noneKey={DEFAULT_MODEL_KEY}
            noneLabel={t("默认模型", "Default model")} missingId={modelId && !hasGroupModel(providerId, modelId) ? modelId : undefined} groups={groups}
            onChange={(key) => {
              if (key === DEFAULT_MODEL_KEY) return patch({ provider: undefined, modelId: undefined });
              const parsed = parseModelKey(key, groups);
              if (!parsed) return;
              const eff = value.thinkingLevel ?? "auto";
              patch({ provider: parsed.provider, modelId: parsed.modelId, thinkingLevel: parsed.model && eff !== "auto" ? clampModelEffort(eff, parsed.model) : eff });
            }} />
        )}
        {showEffort && (
          <SelectField
            label={t("默认思考强度", "Default thinking effort")} variant="primary"
            value={value.thinkingLevel ?? "auto"} options={efforts} onChange={(thinkingLevel) => patch({ thinkingLevel })}
          />
        )}
        {!isExternal && (
          <GroupedModelSelect label={t("遇卡升级模型", "Auto-escalate model")} value={escProv && escModelId ? `${escProv}::${escModelId}` : ESCALATION_DISABLED_KEY}
            noneKey={ESCALATION_DISABLED_KEY} noneLabel={t("关闭", "Off")} missingId={escModelId && !hasGroupModel(escProv, escModelId) ? escModelId : undefined}
            groups={groups} onChange={(key) => onChange(applyEscalationModelChange(value, key, groups))} />
        )}
        {isExternal && (availTiers.length > 0 || Boolean(curTier)) && (
          <SelectField label={t("服务档位", "Service tier")} variant="primary" value={curTier || CLIENT_DEFAULT_KEY} options={tierOptions}
            onChange={(next) => patch({ serviceTier: next === CLIENT_DEFAULT_KEY ? undefined : next })} />
        )}
      </GroupSection>

      <GroupSection title={t("任务与提示词", "Tasks and prompts")} disabled={isDisabled} divider>
        {([["whenToUse", t("负责任务", "Responsibilities")], ["prompt", t("智能体系统提示词", "Agent system prompt")]] as const).map(([field, label]) => (
          <TextField key={field} variant="primary" className="kulo-form-field" isRequired value={value[field]} onChange={(next) => patch({ [field]: next })} fullWidth>
            <Label className="text-sm text-foreground">{label}</Label>
            <TextArea rows={4} className="scrollbar h-28 min-h-28 resize-y text-sm" />
            <Description className="text-right text-xs tabular-nums">{Array.from(value[field]).length}  {t("字", "characters")}</Description>
          </TextField>
        ))}
      </GroupSection>
    </div>
  );
}
