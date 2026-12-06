import { useState, type Key, type ReactNode } from "react";
import { Button, Chip, Input, Label, ListBox, NumberField, SearchField, Spinner, Tabs, TextField } from "@heroui/react";
import {
  defaultProtocolAdapterForModel, defaultVoicesForAdapter, getImageModelPreset, inferModelPurpose,
  type CustomModelConfig, type CustomProviderApi, type MediaOutputFormat, type ModelModality,
  type ModelProtocolAdapter, type ModelPurpose, type ProviderModelItem, type ThinkingLevelOption,
} from "@kulo/protocol";
import { AppModal, SelectField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { MODALITIES, getModelModalities, getModelThinkingLevels, settingsBuiltinLabel } from "./settings-helpers";

export const DEFAULT_MODEL_CONTEXT_WINDOW = 256_000;
export const DEFAULT_MODEL_MAX_TOKENS = 64_000;
export type ModelPurposeFilter = "all" | ModelPurpose;

const NATIVE_SEARCH_APIS = new Set(["openai-responses", "azure-openai-responses", "openai-codex-responses", "anthropic-messages"]);
const IMAGE_FORMATS: readonly MediaOutputFormat[] = ["png", "jpeg", "webp", "gif", "svg"];
const PURPOSE_OPTIONS: ReadonlyArray<{ value: ModelPurpose; label: string }> = [
  { value: "chat", label: "Chat" }, { value: "image", label: "Image" }, { value: "tts", label: "TTS" },
  { value: "asr", label: "ASR" }, { value: "live", label: "Live" },
];
const ADAPTER_OPTIONS: Record<Exclude<ModelPurpose, "chat">, ReadonlyArray<{ value: ModelProtocolAdapter; label: string }>> = {
  image: [{ value: "openai-image", label: "OpenAI Images" }, { value: "gemini-image", label: "Gemini Image" }, { value: "vertex-image", label: "Vertex AI Images" }],
  tts: [{ value: "openai-speech", label: "OpenAI Speech" }, { value: "minimax-t2a", label: "MiniMax T2A" }, { value: "gemini-tts", label: "Gemini TTS" }, { value: "fish-tts", label: "Fish Audio TTS" }],
  asr: [{ value: "openai-asr", label: "OpenAI Transcriptions" }],
  live: [{ value: "openai-realtime", label: "OpenAI Realtime" }, { value: "gemini-live", label: "Gemini Live" }, { value: "vertex-live", label: "Vertex Live" }],
};

const isNativeImg = (a?: ModelProtocolAdapter): a is "openai-image" | "gemini-image" | "vertex-image" =>
  a === "openai-image" || a === "gemini-image" || a === "vertex-image";
const defaultImgProfile = (adapter: ModelProtocolAdapter | undefined, id: string) => {
  const preset = isNativeImg(adapter) ? getImageModelPreset(adapter, id) : undefined;
  const formats: MediaOutputFormat[] = adapter === "gemini-image" || adapter === "vertex-image" ? ["jpeg", "png"] : ["png", "jpeg", "webp"];
  return { preset, profile: preset?.profile ?? { formats, supportsEdit: true, maxReferences: 4 } };
};

export function nativeSearchAvailable(api: string | undefined, opts?: { officialSource?: boolean; presetId?: string }): boolean {
  if (opts?.officialSource === false) return false;
  if (opts?.presetId === "openrouter" && api && ["openai-completions", "openai-responses", "anthropic-messages"].includes(api)) return true;
  return Boolean(api && NATIVE_SEARCH_APIS.has(api));
}

export const purposeBadgeLabel = (purpose: ModelPurpose): string =>
  PURPOSE_OPTIONS.find((o) => o.value === purpose)?.label ?? "Chat";

function buildNonChat(
  id: string, purpose: Exclude<ModelPurpose, "chat">, api: CustomProviderApi,
  presetId?: string, src?: Partial<ProviderModelItem>,
): CustomModelConfig {
  const raw = src?.protocolAdapter ?? defaultProtocolAdapterForModel(purpose, id, api, presetId);
  const protocolAdapter = purpose === "image" && api === "google-vertex" && raw === "gemini-image" ? "vertex-image" : raw;
  const voices = purpose === "tts" || purpose === "live"
    ? (src?.voices?.length ? [...src.voices] : defaultVoicesForAdapter(protocolAdapter)) : undefined;
  const img = purpose === "image" ? defaultImgProfile(protocolAdapter, id) : undefined;
  const imageDefaults = src?.imageDefaults ?? img?.preset?.defaults;
  return {
    id, purpose, ...(protocolAdapter ? { protocolAdapter } : {}), ...(voices?.length ? { voices } : {}),
    ...(purpose === "image" ? { imageProfile: src?.imageProfile ?? img!.profile } : {}),
    ...(imageDefaults ? { imageDefaults } : {}),
    ...(src?.customImageAdapter ? { customImageAdapter: src.customImageAdapter } : {}),
    outputModalities: src?.outputModalities?.length
      ? [...src.outputModalities] : [purpose === "image" ? "image" : purpose === "asr" ? "text" : "audio"],
    ...(src?.name && src.name !== id ? { name: src.name } : {}),
  };
}

export function modelConfigFromCatalog(
  item: ProviderModelItem, api: CustomProviderApi, opts?: { presetId?: string; officialSource?: boolean },
): CustomModelConfig {
  const purpose = inferModelPurpose(item);
  if (purpose !== "chat") return buildNonChat(item.id, purpose, api, opts?.presetId, item);
  const reasoning = item.reasoning ?? true;
  const modalities = item.modalities?.length ? [...item.modalities] : ["text" as ModelModality];
  return {
    id: item.id, ...(item.purpose ? { purpose: item.purpose } : {}),
    ...(item.outputModalities ? { outputModalities: [...item.outputModalities] } : {}),
    ...(item.name && item.name !== item.id ? { name: item.name } : {}),
    modalities, vision: item.modalities?.includes("image") ?? item.vision,
    contextWindow: item.contextWindow || DEFAULT_MODEL_CONTEXT_WINDOW, maxTokens: item.maxTokens || DEFAULT_MODEL_MAX_TOKENS,
    reasoning, thinkingEnabled: item.thinkingEnabled ?? reasoning,
    ...(item.thinkingLevelMap ? { thinkingLevelMap: item.thinkingLevelMap } : {}),
    thinkingLevels: getModelThinkingLevels(item, api),
    ...(opts?.officialSource !== false && item.nativeTools ? { nativeTools: { ...item.nativeTools } } : {}),
  };
}

export function buildManualModelConfig(id: string, purpose: ModelPurpose, api: CustomProviderApi, presetId?: string): CustomModelConfig {
  return purpose !== "chat"
    ? buildNonChat(id, purpose, api, presetId)
    : { ...modelConfigFromCatalog({ id, purpose: "chat", reasoning: true, thinkingEnabled: true } as ProviderModelItem, api), vision: false };
}

export function enrichManualModelMetadata(
  params: { modelId: string; api: CustomProviderApi; providerId?: string; preset?: string; baseUrl?: string; officialSource?: boolean },
  onResolved: (enriched: CustomModelConfig) => void,
): void {
  const baseUrl = params.baseUrl?.trim();
  void kuloRest.resolveModelMetadata({
    modelId: params.modelId, api: params.api,
    ...(params.providerId ? { providerId: params.providerId } : {}),
    ...(params.preset ? { preset: params.preset } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  }).then((res) => {
    if (res?.model && res.model.metadataSource !== "default") {
      onResolved(modelConfigFromCatalog(res.model, params.api, { presetId: params.preset, officialSource: params.officialSource }));
    }
  }).catch(() => {});
}

export function ModelNativeToolsFields({ model, api, disabled, officialSource = true, presetId, onUpdate }: {
  model: CustomModelConfig; api: string | undefined; disabled: boolean;
  officialSource?: boolean; presetId?: string; onUpdate: (id: string, patch: Partial<CustomModelConfig>) => void;
}) {
  const { t } = useI18n();
  const available = nativeSearchAvailable(api, { officialSource, presetId });
  const selected = model.nativeTools?.webSearch === true;
  const note = officialSource === false
    ? t("第三方接口默认使用 Kulo 搜索工具，不开启模型内置搜索。", "Third-party APIs use Kulo search tools by default instead of built-in model search.")
    : api === "google-generative-ai" || api === "google-vertex"
      ? t("当前接口不支持联网搜索与智能体工具同时使用。", "This API cannot use web search and agent tools together.")
      : t("当前接口暂不支持原生联网搜索。", "This API does not support native web search.");

  return (
    <section aria-label={model.id + t(" 原生工具", " Native tools")} className="flex flex-col gap-3">
      <h3 className="kulo-group-title">{t("原生工具", "Native tools")}</h3>
      <SwitchRow
        layout="form" label={t("联网搜索", "Web search")} ariaLabel={model.id + t(" 联网搜索", " Web search")}
        isSelected={selected} isDisabled={disabled || (!available && !selected)}
        onChange={(webSearch) => { if (available || !webSearch) onUpdate(model.id, { nativeTools: { ...model.nativeTools, webSearch } }); }}
      />
      {!available && (selected ? <StatusAlert status="warning">{note}</StatusAlert> : <p className="kulo-item-description">{note}</p>)}
    </section>
  );
}

interface BasePaneProps {
  compact: boolean; total: number; search: string; onSearch: (v: string) => void; disabled: boolean;
  purposeFilter?: ModelPurposeFilter; onPurposeFilterChange?: (v: ModelPurposeFilter) => void;
}

function InlineAddField({
  variant, rowClass, ariaLabel, placeholder, value, onChange, onAdd, disabled, maxLength,
}: {
  variant: "primary" | "secondary"; rowClass: string; ariaLabel: string; placeholder: string;
  value: string; onChange: (v: string) => void; onAdd: () => void; disabled: boolean; maxLength?: number;
}) {
  const { t } = useI18n();
  return (
    <div className={rowClass}>
      <TextField
        variant={variant === "primary" ? "primary" : "secondary"} aria-label={ariaLabel}
        isDisabled={disabled} value={value} onChange={onChange} maxLength={maxLength}
        className="kulo-context-field min-w-0 flex-1" fullWidth
      >
        <Input
          placeholder={placeholder}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); onAdd(); } }}
        />
      </TextField>
      <Button size="sm" variant="secondary" isDisabled={disabled || !value.trim()} onPress={onAdd}>
        <KuloIcon name="add" size={16} />{t("添加", "Add")}
      </Button>
    </div>
  );
}

function ModelListPanel({
  title, count, action, search, onSearch, searchLabel, searchPlaceholder, disabled,
  purposeFilter, onPurposeFilterChange, filterLabel, children, footer, compact,
}: BasePaneProps & {
  title: string; count?: number; action?: ReactNode; searchLabel: string;
  searchPlaceholder: string; filterLabel?: string; children: ReactNode; footer?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section aria-label={title} className="kulo-model-pane" data-compact={compact}>
      <header className="flex min-h-14 items-center justify-between gap-3 px-4 py-3">
        <h3 className="kulo-group-title flex items-center gap-2">
          {title}{count !== undefined && <Chip size="sm" variant="soft">{count}</Chip>}
        </h3>
        {action}
      </header>
      <div className="flex flex-col gap-2 px-3 pb-3">
        <SearchField className="kulo-context-field" variant="primary" aria-label={searchLabel} isDisabled={disabled} value={search} onChange={onSearch} fullWidth>
          <SearchField.Group><SearchField.SearchIcon /><SearchField.Input placeholder={searchPlaceholder} /><SearchField.ClearButton /></SearchField.Group>
        </SearchField>
        {purposeFilter && onPurposeFilterChange && filterLabel && (
          <Tabs selectedKey={purposeFilter} onSelectionChange={(k) => onPurposeFilterChange(k as ModelPurposeFilter)} className="min-w-0">
            <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
              <Tabs.List aria-label={filterLabel} className="w-max">
                {[{ value: "all" as const, label: t("全部", "All") }, ...PURPOSE_OPTIONS].map((tab) => (
                  <Tabs.Tab key={tab.value} id={tab.value} className="w-auto shrink-0 whitespace-nowrap px-2.5 text-xs">
                    {tab.label}<Tabs.Indicator />
                  </Tabs.Tab>
                ))}
              </Tabs.List>
            </Tabs.ListContainer>
          </Tabs>
        )}
      </div>
      <div className="kulo-model-pane-body">{children}</div>
      {footer && <footer className="kulo-model-pane-footer p-3">{footer}</footer>}
    </section>
  );
}

export function AvailableModelsPane(props: BasePaneProps & {
  models: ProviderModelItem[]; selectedKeys: Set<string>; loading: boolean; error?: string;
  hasFetched: boolean; onDiscover: () => void; onSelectionChange: (sel: "all" | Set<Key>) => void; officialCatalog?: boolean;
}) {
  const { models, total, selectedKeys, loading, error, hasFetched, disabled, onDiscover, onSelectionChange, officialCatalog = false } = props;
  const { t } = useI18n();
  const loadLbl = t("正在获取模型列表", "Loading models");
  const errAlert = error && <StatusAlert status="danger" className="rounded-xl p-3">{error}</StatusAlert>;
  const retain = hasFetched && total > 0;
  const emptyText = !hasFetched && total === 0
    ? t("尚未获取模型列表", "Model list not loaded")
    : total === 0
      ? (officialCatalog ? t("官方目录未返回模型", "The official catalog returned no models") : t("远端未返回可用模型", "The provider returned no available models"))
      : t("没有匹配的模型", "No matching models");

  return (
    <ModelListPanel
      {...props}
      title={officialCatalog ? t("官方模型目录", "Official model catalog") : t("可用模型", "Available models")}
      count={hasFetched && (!error || total > 0) ? total : undefined}
      searchLabel={officialCatalog ? t("搜索官方模型目录", "Search official model catalog") : t("搜索可用模型", "Search available models")}
      searchPlaceholder={t("搜索模型…", "Search models…")}
      filterLabel={t("按类型筛选可用模型", "Filter available models by type")}
      footer={retain ? errAlert : undefined}
      action={(
        <Button size="sm" variant="secondary" isPending={loading} isDisabled={disabled || loading} onPress={onDiscover}>
          <KuloIcon name="refresh" size={16} />
          {loading ? t("获取中", "Loading") : officialCatalog ? t("刷新目录", "Refresh catalog") : t("获取列表", "Get models")}
        </Button>
      )}
    >
      <div className="kulo-table-header kulo-model-column-head grid grid-cols-[minmax(0,1fr)_40px]">
        <span>{t("模型", "Model")}</span><span className="text-right">{t("添加", "Add")}</span>
      </div>
      <div className="kulo-model-pane-scroll" aria-busy={loading}>
        {!retain && errAlert && <div className="m-3">{errAlert}</div>}
        {loading && !hasFetched ? <div className="kulo-model-empty"><Spinner size="sm" aria-label={loadLbl} /><span>{loadLbl}…</span></div>
          : !models.length ? (!error && <div className="kulo-model-empty">{emptyText}</div>) : (
            <ListBox
              aria-label={officialCatalog ? t("官方模型目录列表", "Official model catalog") : t("可用模型列表", "Available models")}
              disabledKeys={disabled ? models.map((m) => m.id) : []} selectionMode="multiple"
              selectedKeys={selectedKeys} onSelectionChange={onSelectionChange} className="gap-0.5 p-2"
            >
              {models.map((m) => {
                const purpose = inferModelPurpose(m);
                return (
                  <ListBox.Item key={m.id} id={m.id} textValue={m.id} className="min-h-11 gap-3 px-3 text-sm text-foreground data-[hovered=true]:bg-surface-tertiary">
                    <span className="min-w-0 flex-1 truncate font-mono text-sm" title={m.id}>{m.id}</span>
                    {purpose !== "chat" && <Chip size="sm" variant="soft" className="shrink-0">{purposeBadgeLabel(purpose)}</Chip>}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                );
              })}
            </ListBox>
          )}
      </div>
    </ModelListPanel>
  );
}

function TogglePillRow<T extends string>({ label, items, active, isLocked, disabled, onToggle }: {
  label: string; items: ReadonlyArray<{ value: T; label: string }>; active: readonly T[];
  isLocked?: (v: T) => boolean; disabled: boolean; onToggle: (v: T) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="mr-2 text-sm text-muted">{label}</span>
      {items.map((item) => {
        const on = active.includes(item.value);
        return (
          <Button key={item.value} size="sm" variant={on ? "secondary" : "ghost"} aria-pressed={on}
            isDisabled={disabled || Boolean(isLocked?.(item.value))} onPress={() => onToggle(item.value)}>
            {item.label}
          </Button>
        );
      })}
    </div>
  );
}

function ModelParametersDialog({
  model, availableModels, api, disabled, allowPurposeChange = true, allowProtocolSelect = false,
  officialSource = true, presetId, onUpdate, onClose,
}: {
  model: CustomModelConfig | undefined; availableModels: ProviderModelItem[]; api: CustomProviderApi;
  disabled: boolean; allowPurposeChange?: boolean; allowProtocolSelect?: boolean;
  officialSource?: boolean; presetId?: string; onUpdate: (id: string, patch: Partial<CustomModelConfig>) => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const [newVoice, setNewVoice] = useState("");
  if (!model) return null;

  const patch = (p: Partial<CustomModelConfig>) => onUpdate(model.id, p);
  const known = availableModels.find((i) => i.id === model.id);
  const purpose = inferModelPurpose(model);
  const modalities = getModelModalities(model, known);
  const levels = getModelThinkingLevels(model, api);
  const adapter = purpose === "chat" ? undefined : (model.protocolAdapter ?? defaultProtocolAdapterForModel(purpose, model.id, api, presetId));
  const voices = purpose === "tts" || purpose === "live" ? (model.voices?.length ? model.voices : defaultVoicesForAdapter(adapter)) : [];
  const img = purpose === "image" ? defaultImgProfile(adapter, model.id) : undefined;
  const imgFormats = model.imageProfile?.formats?.length ? model.imageProfile.formats : img?.profile.formats ?? ["png", "jpeg", "webp"];
  const supportsEdit = model.imageProfile?.supportsEdit ?? img?.profile.supportsEdit ?? true;
  const thinkingOn = model.thinkingEnabled ?? model.reasoning ?? true;

  const resetChat = (clearNonChat: boolean) => {
    const base = modelConfigFromCatalog({ ...(known ?? { id: model.id }), purpose: "chat" } as ProviderModelItem, api, { presetId, officialSource });
    patch({
      ...base,
      ...(clearNonChat
        ? { protocolAdapter: undefined, voices: undefined, imageProfile: undefined, imageDefaults: undefined, customImageAdapter: undefined, outputModalities: ["text" as const] }
        : { nativeTools: officialSource && known?.nativeTools ? { ...known.nativeTools } : undefined }),
      thinkingLevelMap: known?.thinkingLevelMap,
    });
  };

  const updateLevel = (id: string, p: Partial<ThinkingLevelOption>) =>
    patch({ thinkingLevels: levels.map((l) => (l.id === id ? { ...l, ...p } : l)) });
  const addVoice = () => {
    const clean = newVoice.trim();
    if (clean && !voices.includes(clean)) patch({ voices: [...voices, clean] });
    setNewVoice("");
  };

  return (
    <AppModal
      open onClose={onClose} busy={disabled} size="md"
      title={<span className="break-all font-mono">{model.id}</span>}
      ariaLabel={model.id + t(" 模型参数", " Model parameters")}
      closeLabel={t("关闭模型参数", "Close model parameters")}
      dialogClassName="w-full max-w-[640px] rounded-3xl" bodyClassName="kulo-form-stack"
      footer={<Button variant="primary" isDisabled={disabled} onPress={onClose}>{t("完成", "Done")}</Button>}
    >
      {allowPurposeChange && (
        <div className={purpose !== "chat" && allowProtocolSelect ? "kulo-form-grid" : "contents"}>
          <SelectField
            label={t("模型类型", "Model type")} value={purpose} options={PURPOSE_OPTIONS} isDisabled={disabled}
            onChange={(next) => {
              if (next === purpose) return;
              if (next === "chat") { resetChat(true); return; }
              patch({ ...buildNonChat(model.id, next, api, presetId), nativeTools: undefined });
            }}
          />
          {purpose !== "chat" && allowProtocolSelect && adapter && (
            <SelectField
              label={t("接口协议", "Protocol")} value={adapter} options={ADAPTER_OPTIONS[purpose]} isDisabled={disabled}
              onChange={(next) => {
                if (purpose === "tts" || purpose === "live") patch({ protocolAdapter: next, voices: defaultVoicesForAdapter(next) });
                else if (purpose === "image") {
                  const ni = defaultImgProfile(next, model.id);
                  patch({ protocolAdapter: next, imageProfile: ni.profile, imageDefaults: ni.preset?.defaults });
                } else patch({ protocolAdapter: next });
              }}
            />
          )}
        </div>
      )}

      {purpose === "chat" && (
        <>
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-semibold text-foreground">{t("模型参数", "Model parameters")}</span>
            <Button size="sm" variant="ghost" isDisabled={disabled} onPress={() => resetChat(false)}>{t("重置参数", "Reset parameters")}</Button>
          </div>
          <TogglePillRow
            label={t("输入类型", "Input types")} active={modalities} disabled={disabled}
            items={MODALITIES.map((m) => ({ value: m.value, label: settingsBuiltinLabel(m.label) }))}
            onToggle={(v) => {
              const next = modalities.includes(v) ? modalities.filter((i) => i !== v) : [...modalities, v];
              if (next.length) patch({ modalities: next, vision: next.includes("image") });
            }}
          />
          <div className="kulo-form-grid">
            {([
              ["contextWindow", t(" 上下文窗口", " Context window"), t("上下文窗口 (K)", "Context window (K)"), model.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW, 4, 10000],
              ["maxTokens", t(" 最大输出", " Max output"), t("最大输出 (K)", "Max output (K)"), model.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS, 1, 1000],
            ] as const).map(([key, aria, label, val, min, max]) => (
              <NumberField
                key={key} className="kulo-form-field" variant="secondary" aria-label={model.id + aria}
                value={Math.round(val / 1000)} minValue={min} maxValue={max} step={1} isDisabled={disabled} fullWidth
                onChange={(v) => { if (Number.isFinite(v)) patch({ [key]: Math.round(v * 1000) }); }}
              >
                <Label className="text-sm text-muted">{label}</Label>
                <NumberField.Group><NumberField.DecrementButton /><NumberField.Input className="min-w-0 px-2 text-sm tabular-nums" /><NumberField.IncrementButton /></NumberField.Group>
              </NumberField>
            ))}
          </div>
          <ModelNativeToolsFields model={model} api={known?.api ?? api} disabled={disabled} officialSource={officialSource} presetId={presetId} onUpdate={onUpdate} />
          <SwitchRow
            layout="form" label={t("思考强度", "Thinking effort")} ariaLabel={model.id + t(" 思考强度", " Thinking effort")}
            isSelected={thinkingOn} isDisabled={disabled}
            onChange={(on) => patch({ ...(on ? { reasoning: true } : {}), thinkingEnabled: on, thinkingLevels: levels })}
          />
          {thinkingOn && (
            <div className="flex flex-col gap-2">
              <div className="kulo-thinking-level-row px-1 text-xs font-medium text-muted" aria-hidden="true">
                <span>{t("显示名称", "Display name")}</span><span>{t("映射值", "Mapped value")}</span><span />
              </div>
              {levels.map((lvl, idx) => (
                <div key={lvl.id} className="kulo-thinking-level-row">
                  <TextField className="kulo-context-field" variant="secondary" aria-label={t("档位 ", "Level ") + (idx + 1) + t(" 显示名称", " Display name")}
                    value={lvl.label} onChange={(label) => updateLevel(lvl.id, { label })} isDisabled={disabled} maxLength={80} fullWidth><Input /></TextField>
                  <TextField className="kulo-context-field" variant="secondary" aria-label={t("档位 ", "Level ") + (idx + 1) + t(" 映射值", " Mapped value")}
                    value={lvl.value} onChange={(value) => updateLevel(lvl.id, { value })} isDisabled={disabled} maxLength={64} fullWidth><Input className="font-mono text-sm" /></TextField>
                  <Button isIconOnly size="sm" variant="ghost" aria-label={t("删除档位 ", "Remove level ") + (idx + 1)} isDisabled={disabled || levels.length <= 1}
                    onPress={() => patch({ thinkingLevels: levels.filter((i) => i.id !== lvl.id) })}><KuloIcon name="close" size={16} /></Button>
                </div>
              ))}
              <Button size="sm" variant="ghost" className="self-start" isDisabled={disabled}
                onPress={() => patch({ thinkingLevels: [...levels, { id: `custom-${crypto.randomUUID()}`, label: "", value: "" }] })}>
                <KuloIcon name="add" size={16} />{t("添加档位", "Add level")}
              </Button>
            </div>
          )}
        </>
      )}

      {purpose === "image" && (
        <>
          <TogglePillRow
            label={t("输出格式", "Output formats")} active={imgFormats} disabled={disabled}
            items={IMAGE_FORMATS.map((f) => ({ value: f, label: f.toUpperCase() }))}
            isLocked={(f) => Boolean(img?.preset?.profile.formats && !img.preset.profile.formats.includes(f))}
            onToggle={(f) => {
              const next = imgFormats.includes(f) ? imgFormats.filter((i) => i !== f) : [...imgFormats, f];
              if (next.length) patch({ imageProfile: { ...(model.imageProfile ?? img?.profile ?? { supportsEdit, maxReferences: supportsEdit ? 4 : 0 }), formats: next } });
            }}
          />
          <SwitchRow
            layout="form" label={t("参考图编辑", "Reference image editing")} ariaLabel={model.id + t(" 参考图编辑", " Reference image editing")}
            isSelected={supportsEdit} isDisabled={disabled || img?.preset?.profile.supportsEdit === false}
            onChange={(nextEdit) => patch({
              imageProfile: { ...(model.imageProfile ?? img?.profile ?? { formats: imgFormats }), formats: imgFormats, supportsEdit: nextEdit, maxReferences: nextEdit ? (img?.preset?.profile.maxReferences ?? 4) : 0 },
            })}
          />
        </>
      )}

      {(purpose === "tts" || purpose === "live") && (
        <section aria-label={model.id + t(" 音色", " Voices")} className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="kulo-group-title">{t("音色", "Voices")}</h3>
            <Button size="sm" variant="ghost" isDisabled={disabled} onPress={() => patch({ voices: defaultVoicesForAdapter(adapter) })}>{t("恢复默认", "Reset")}</Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {voices.map((v) => (
              <Button key={v} size="sm" variant="secondary" aria-label={t(`删除音色 ${v}`, `Remove voice ${v}`)}
                isDisabled={disabled || voices.length <= 1} onPress={() => { if (voices.length > 1) patch({ voices: voices.filter((x) => x !== v) }); }}>
                <span className="font-mono text-xs">{v}</span><KuloIcon name="close" size={14} />
              </Button>
            ))}
          </div>
          <InlineAddField
            variant="secondary" rowClass="kulo-field-action-row" ariaLabel={t("添加自定义音色 ID", "Add custom voice ID")}
            placeholder={t("输入音色 ID…", "Enter voice ID…")} value={newVoice} onChange={setNewVoice} onAdd={addVoice}
            disabled={disabled} maxLength={120}
          />
        </section>
      )}
    </AppModal>
  );
}

export function AddedModelsPane(props: BasePaneProps & {
  models: CustomModelConfig[]; allAddedModels?: CustomModelConfig[]; availableModels: ProviderModelItem[];
  api: CustomProviderApi; expandedId: string | null; onExpandedChange: (id: string | null) => void;
  manualModelId: string; onManualModelIdChange: (v: string) => void; onAddManual: () => void;
  onUpdate: (id: string, patch: Partial<CustomModelConfig>) => void; onRemove: (id: string) => void;
  allowPurposeChange?: boolean; allowProtocolSelect?: boolean; officialSource?: boolean; presetId?: string;
}) {
  const { models, total, allAddedModels, availableModels, api, expandedId, onExpandedChange, disabled, manualModelId, onManualModelIdChange, onAddManual, onUpdate, onRemove } = props;
  const { t } = useI18n();
  const expandedModel = (allAddedModels ?? models).find((m) => m.id === expandedId);
  return (
    <>
      <ModelListPanel
        {...props} title={t("已添加模型", "Added models")} count={total}
        searchLabel={t("筛选已添加模型", "Filter added models")} searchPlaceholder={t("筛选已添加…", "Filter added models…")}
        filterLabel={t("按类型筛选已添加模型", "Filter added models by type")}
        footer={(
          <InlineAddField
            variant="primary" rowClass="flex items-center gap-2" ariaLabel={t("手动添加模型名称", "Add a model manually")}
            placeholder={t("输入模型 ID…", "Enter a model ID…")} value={manualModelId} onChange={onManualModelIdChange}
            onAdd={onAddManual} disabled={disabled}
          />
        )}
      >
        <div className="kulo-table-header kulo-model-column-head kulo-added-model-columns">
          <span aria-hidden="true" /><span>{t("模型", "Model")}</span><span className="text-right">{t("规格", "Spec")}</span><span className="sr-only">{t("移除", "Remove")}</span>
        </div>
        <div className="kulo-model-pane-scroll">
          {!models.length ? (
            <div className="kulo-model-empty">{total === 0 ? t("暂未添加模型", "No models added") : t("没有匹配的已添加模型", "No matching added models")}</div>
          ) : (
            <ul aria-label={t("已添加模型列表", "Added models")} className="m-0 list-none p-2">
              {models.map((m) => {
                const purpose = inferModelPurpose(m);
                const ctx = `${Math.round((m.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW) / 1000).toLocaleString("en-US")}K`;
                return (
                  <li key={m.id} className="flex min-h-12 items-center gap-2 rounded-xl px-2 transition-colors hover:bg-surface-tertiary motion-reduce:transition-none">
                    <Button variant="ghost" className="kulo-added-model-trigger px-0" aria-haspopup="dialog"
                      aria-expanded={expandedId === m.id} isDisabled={disabled} onPress={() => onExpandedChange(m.id)}>
                      <KuloIcon name="chevron-right" size={16} className="text-muted" />
                      <span className="min-w-0 truncate font-mono text-sm font-medium text-foreground" title={m.id}>{m.id}</span>
                      {purpose === "chat"
                        ? <span className="text-right text-sm font-normal tabular-nums text-muted">{ctx}</span>
                        : <span className="flex justify-end"><Chip size="sm" variant="soft">{purposeBadgeLabel(purpose)}</Chip></span>}
                    </Button>
                    <Button isIconOnly size="sm" variant="ghost" aria-label={t(`移除 ${m.id}`, `Remove ${m.id}`)}
                      isDisabled={disabled} onPress={() => onRemove(m.id)}><KuloIcon name="close" size={16} /></Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </ModelListPanel>
      <ModelParametersDialog
        model={expandedModel} availableModels={availableModels} api={api} disabled={disabled}
        allowPurposeChange={props.allowPurposeChange} allowProtocolSelect={props.allowProtocolSelect}
        officialSource={props.officialSource} presetId={props.presetId} onUpdate={onUpdate} onClose={() => onExpandedChange(null)}
      />
    </>
  );
}
