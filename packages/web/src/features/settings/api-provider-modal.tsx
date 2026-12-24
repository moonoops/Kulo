import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type Key } from "react";
import { Button } from "@heroui/react";
import {
  inferModelPurpose, isConversationModel, isOfficialVertexBaseUrl, normalizeVertexConfig,
  type CustomModelConfig, type CustomProviderApi, type DiscoverModelsRequest, type ProviderModelItem,
} from "@kulo/protocol";
import { AppModal, FormField, SecretField, SelectField, StatusAlert, type FormFieldProps } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, useAbortSlot } from "../../lib/async-hooks";
import {
  AddedModelsPane, AvailableModelsPane, DEFAULT_MODEL_CONTEXT_WINDOW, DEFAULT_MODEL_MAX_TOKENS,
  buildManualModelConfig, enrichManualModelMetadata, modelConfigFromCatalog, type ModelPurposeFilter,
} from "./api-model-list";
import { TabStrip } from "./model-selection-fields";
import { CUSTOM_API_OPTIONS, MAINSTREAM_PRESETS, getModelThinkingLevels, isOfficialPresetOrigin, suggestConnectionName, type MainstreamPresetMeta } from "./settings-helpers";

interface ProviderEndpointFields {
  providerKind: "preset" | "third-party"; presetId: string; name: string;
  api: CustomProviderApi; baseUrl: string; vertexProject?: string; vertexLocation?: string;
}
export interface ApiProviderModalState extends ProviderEndpointFields {
  open: boolean; openSeq: number; mode: "create" | "edit" | "gateway" | "subscription";
  editingProviderId?: string; hasSavedKey: boolean; initialModels: CustomModelConfig[]; supportsModelDiscovery?: boolean;
  subscriptionCatalog?: ProviderModelItem[];
}
export type ApiProviderSavePayload = ProviderEndpointFields & { apiKey: string; models: CustomModelConfig[]; modelsChanged: boolean };
type DraftState = Required<ProviderEndpointFields> & { apiKey: string; models: CustomModelConfig[]; manualModelId: string };

const COMPACT_QUERY = "(max-width: 767px)";
const subscribeCompact = (cb: () => void) => {
  const q = window.matchMedia(COMPACT_QUERY);
  q.addEventListener("change", cb);
  return () => q.removeEventListener("change", cb);
};
const isCompact = () => typeof window !== "undefined" && window.matchMedia(COMPACT_QUERY).matches;
const canRetainKey = (state: Pick<ApiProviderModalState, "hasSavedKey" | "baseUrl"> | null, url: string) => {
  if (!state?.hasSavedKey) return false;
  try { return new URL(state.baseUrl).origin === new URL(url).origin; } catch { return false; }
};
const shouldAutoDiscover = (s: ApiProviderModalState) => {
  if (s.mode === "create") return false;
  if (s.mode === "subscription") return s.supportsModelDiscovery === true && !!s.editingProviderId && s.subscriptionCatalog === undefined;
  if (s.api === "google-vertex" && isOfficialVertexBaseUrl(s.baseUrl)) return true;
  const url = s.baseUrl.trim();
  if (!url) return false;
  return s.mode === "gateway" ? (s.hasSavedKey || url !== "https://api.openai.com/v1" || s.initialModels.length > 0) : (s.hasSavedKey || s.providerKind === "third-party");
};
const makeDraft = (s: ApiProviderModalState | null, fallbackPreset: string): DraftState => ({
  providerKind: s?.providerKind ?? "preset", presetId: s?.presetId ?? fallbackPreset,
  name: s?.name ?? "", api: s?.api ?? "openai-completions", baseUrl: s?.baseUrl ?? "",
  vertexProject: s?.vertexProject ?? "", vertexLocation: s?.vertexLocation ?? "global",
  apiKey: "", models: s?.initialModels ?? [], manualModelId: "",
});
const snapDraft = (d: DraftState) => JSON.stringify({ ...d, manualModelId: d.manualModelId.trim() });
const filterModels = <T extends { id: string; name?: string }>(list: readonly T[], query: string, purpose: ModelPurposeFilter, skip: boolean) => {
  const q = query.trim().toLowerCase();
  return list.filter((m) => (skip || purpose === "all" || inferModelPurpose(m) === purpose) && (!q || m.id.toLowerCase().includes(q) || Boolean(m.name?.toLowerCase().includes(q))));
};
const EMPTY_DISC = { models: [] as ProviderModelItem[], fetched: false, loading: false, error: undefined as string | undefined };
const EMPTY_UI = {
  pane: "catalog" as "catalog" | "added", expandedId: null as string | null, discovery: EMPTY_DISC,
  availQ: "", addedQ: "", availP: "all" as ModelPurposeFilter, addedP: "all" as ModelPurposeFilter,
  localError: undefined as string | undefined, pendingSaveError: undefined as string | undefined,
};
const ModalField = (p: FormFieldProps) => <FormField variant="secondary" mutedLabel {...p} />;

export function ApiProviderModal({
  state, saving, externalError, presets = MAINSTREAM_PRESETS, connectionNames = [], onClose, onSave, onDiscoverSubscription,
}: {
  state: ApiProviderModalState | null; saving: boolean; externalError?: string;
  presets?: readonly Pick<MainstreamPresetMeta, "id" | "name" | "api" | "baseUrl">[];
  connectionNames?: readonly string[];
  onClose: () => void; onDiscoverSubscription: (providerId: string, signal: AbortSignal) => Promise<ProviderModelItem[]>;
  onSave: (payload: ApiProviderSavePayload) => Promise<void>;
}) {
  const { t } = useI18n();
  const lastStateRef = useRef<ApiProviderModalState | null>(null);
  if (state) lastStateRef.current = state;
  const active = state ?? lastStateRef.current;
  const isOpen = Boolean(state?.open);
  const isSubscription = active?.mode === "subscription";
  const initialCatalog = useMemo(() => isSubscription ? active.subscriptionCatalog?.filter(isConversationModel) : undefined, [active]);
  const presetCatalog = isSubscription && active.supportsModelDiscovery === false;
  const manualOnly = isSubscription && active.supportsModelDiscovery !== true && !initialCatalog?.length;
  const fallbackPreset = presets[0]?.id ?? MAINSTREAM_PRESETS[0]!.id;

  const compactEditor = useSyncExternalStore(subscribeCompact, isCompact, () => false);
  const [draft, setDraft] = useState<DraftState>(() => makeDraft(active, fallbackPreset));
  const [initialSnap, setInitialSnap] = useState<string | null>(null);
  const [ui, setUi] = useState(EMPTY_UI);
  const { pane, expandedId, discovery, availQ, addedQ, availP, addedP, localError, pendingSaveError } = ui;

  const nameRef = useRef<HTMLInputElement>(null);
  const nameEdited = useRef(false);
  const apiKeyRef = useRef<HTMLInputElement>(null);
  const vertexProjectRef = useRef<HTMLInputElement>(null);
  const vertexLocationRef = useRef<HTMLInputElement>(null);
  const { abort: abortDiscover, start: startDiscover, slot: discoverSlot } = useAbortSlot();

  const patchDraft = (patch: Partial<DraftState>) => setDraft((p) => ({ ...p, ...patch }));
  const patchUi = (p: Partial<typeof ui> | ((c: typeof ui) => typeof ui)) => setUi((c) => (typeof p === "function" ? p(c) : { ...c, ...p }));
  const resetDiscovery = (clear = false, extra?: Partial<typeof ui>) => {
    abortDiscover();
    patchUi((c) => ({
      ...c, ...extra,
      ...(clear ? { discovery: EMPTY_DISC, availQ: "", availP: "all" } : c.discovery.loading ? { discovery: { ...c.discovery, loading: false } } : {}),
    }));
  };

  const runDiscover = async (target: Pick<ApiProviderModalState, "mode" | "editingProviderId">, src: DraftState, refreshMetadata = false) => {
    const cleanUrl = src.baseUrl.trim();
    if (src.providerKind === "third-party" && !cleanUrl) return patchUi((c) => ({ ...c, discovery: { ...c.discovery, error: t("请先填写 BaseURL", "Enter a Base URL first") } }));
    const { gen, ctrl } = startDiscover();
    const officialCatalog = src.api === "google-vertex" && isOfficialVertexBaseUrl(cleanUrl);
    patchUi((c) => ({ ...c, discovery: { models: officialCatalog ? [] : c.discovery.models, fetched: officialCatalog ? false : c.discovery.fetched, loading: true, error: undefined } }));
    try {
      const req: DiscoverModelsRequest = {
        api: src.api,
        ...(target.mode !== "create" && target.editingProviderId ? { providerId: target.editingProviderId } : {}),
        ...(src.providerKind === "preset" ? { preset: src.presetId } : {}), ...(cleanUrl ? { baseUrl: cleanUrl } : {}),
        ...(!officialCatalog && src.apiKey.trim() ? { apiKey: src.apiKey.trim() } : {}),
        ...(!officialCatalog && src.api === "google-vertex" && src.vertexProject.trim() ? { vertexProject: src.vertexProject.trim(), vertexLocation: src.vertexLocation.trim() } : {}),
        ...(refreshMetadata ? { refreshMetadata: true } : {}),
      };
      const res: { ok: boolean; models: ProviderModelItem[]; error?: string } = target.mode === "subscription" && target.editingProviderId
        ? { ok: true, models: await onDiscoverSubscription(target.editingProviderId, ctrl.signal) }
        : await kuloRest.discoverProviderModels(req, { signal: ctrl.signal });
      if (gen !== discoverSlot.gen) return;
      patchUi((c) => ({
        ...c, discovery: res.ok
          ? { models: target.mode === "subscription" ? res.models.filter(isConversationModel) : res.models, fetched: true, loading: false, error: undefined }
          : { ...c.discovery, fetched: true, loading: false, error: res.error || t("获取模型列表失败", "Failed to load models") },
      }));
    } catch (err) {
      if (gen !== discoverSlot.gen || ctrl.signal.aborted) return;
      patchUi((c) => ({ ...c, discovery: { ...c.discovery, fetched: true, loading: false, error: formatRedactedError(err, t("获取模型列表失败", "Failed to load models")) } }));
    } finally { if (gen === discoverSlot.gen) discoverSlot.ctrl = null; }
  };

  useEffect(() => {
    if (!state?.open) return resetDiscovery(false, { expandedId: null });
    const next = makeDraft(state, fallbackPreset);
    nameEdited.current = false;
    setDraft(next);
    setInitialSnap(snapDraft(next));
    const initVisible = state.mode === "subscription" ? state.initialModels.filter(isConversationModel) : state.initialModels;
    setUi({
      ...EMPTY_UI, pane: initVisible.length || manualOnly ? "added" : "catalog",
      discovery: initialCatalog ? { ...EMPTY_DISC, models: initialCatalog, fetched: true } : EMPTY_DISC,
    });
    if (shouldAutoDiscover(state)) void runDiscover(state, next);
    else abortDiscover();
    return abortDiscover;
  }, [state?.open, state?.openSeq]);

  const isGateway = active?.mode === "gateway";
  const isVertex = !isSubscription && draft.api === "google-vertex";
  const retainsSavedKey = canRetainKey(active, draft.baseUrl);
  const officialCatalog = isVertex && isOfficialVertexBaseUrl(draft.baseUrl);
  const officialSource = isSubscription
    || (draft.providerKind === "preset" && !isGateway && isOfficialPresetOrigin(draft.presetId, draft.baseUrl, presets));
  const activePresetId = draft.providerKind === "preset" && !isGateway ? draft.presetId : undefined;
  const dirty = initialSnap !== null && initialSnap !== snapDraft(draft);

  useEffect(() => {
    if (!isOpen || !dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [isOpen, dirty]);

  const applyPreset = (id: string, kind: "preset" | "third-party" = draft.providerKind) => {
    const preset = presets.find((p) => p.id === id) ?? presets[0] ?? MAINSTREAM_PRESETS[0]!;
    resetDiscovery(true, { localError: undefined });
    const name = active?.mode === "create" && !nameEdited.current
      ? suggestConnectionName(kind === "preset" ? preset.name : t("自定义 API", "Custom API"), connectionNames) : draft.name;
    patchDraft(kind === "preset" ? { providerKind: kind, presetId: preset.id, name, api: preset.api, baseUrl: preset.baseUrl } : { providerKind: kind, name });
  };
  const resetField = (p: Partial<DraftState>) => {
    if (!officialCatalog) resetDiscovery(true, { localError: undefined });
    else patchUi({ localError: undefined });
    patchDraft(p);
  };

  const addManualModel = () => {
    const cleanId = draft.manualModelId.trim();
    if (!cleanId) return;
    if (draft.models.some((m) => m.id === cleanId)) {
      patchUi({ expandedId: cleanId, pane: "added", addedQ: "", addedP: "all" });
      return patchDraft({ manualModelId: "" });
    }
    const existing = discovery.models.find((i) => i.id === cleanId);
    const targetPurpose = isSubscription ? "chat" : addedP !== "all" ? addedP : inferModelPurpose({ id: cleanId });
    const entry = existing && (!isSubscription || isConversationModel(existing))
      ? modelConfigFromCatalog(existing, draft.api, { presetId: activePresetId, officialSource })
      : buildManualModelConfig(cleanId, targetPurpose, draft.api, activePresetId);
    const snap = JSON.stringify(entry);
    setDraft((p) => ({ ...p, models: [...p.models, entry], manualModelId: "" }));
    patchUi((c) => ({ ...c, addedQ: "", expandedId: cleanId, pane: "added", ...(c.addedP !== "all" && c.addedP !== targetPurpose ? { addedP: "all" } : {}) }));
    if (!existing && !isSubscription && active) {
      enrichManualModelMetadata({
        modelId: cleanId, api: draft.api, providerId: active.mode !== "create" ? active.editingProviderId : undefined,
        preset: activePresetId, baseUrl: draft.baseUrl, officialSource,
      }, (enriched) => setDraft((p) => ({ ...p, models: p.models.map((i) => (i.id === cleanId && JSON.stringify(i) === snap ? enriched : i)) })));
    }
  };

  const filteredAvailable = useMemo(() => filterModels(discovery.models, availQ, availP, isSubscription), [discovery.models, availQ, availP, isSubscription]);
  const baseAddedList = useMemo(() => (isSubscription ? draft.models.filter(isConversationModel) : draft.models), [draft.models, isSubscription]);
  const filteredAdded = useMemo(() => filterModels(baseAddedList, addedQ, addedP, isSubscription), [baseAddedList, addedQ, addedP, isSubscription]);
  const visibleSelected = useMemo(() => {
    const set = new Set(draft.models.map((m) => m.id));
    return new Set(filteredAvailable.filter((m) => set.has(m.id)).map((m) => m.id));
  }, [draft.models, filteredAvailable]);

  const handleAvailableSelection = (selection: "all" | Set<Key>) => {
    const visibleIds = new Set(filteredAvailable.map((m) => m.id));
    const chosen = selection === "all" ? visibleIds : new Set([...selection].map(String));
    const byId = new Map(filteredAvailable.map((m) => [m.id, m]));
    setDraft((p) => {
      const kept = p.models.filter((m) => !visibleIds.has(m.id) || chosen.has(m.id));
      const keptSet = new Set(kept.map((m) => m.id));
      const added = [...chosen].filter((id) => !keptSet.has(id)).map((id) => byId.get(id))
        .filter((i): i is ProviderModelItem => Boolean(i))
        .map((i) => modelConfigFromCatalog(i, p.api, { presetId: activePresetId, officialSource }));
      return { ...p, models: [...kept, ...added] };
    });
  };

  const submitSave = async () => {
    if (saving) return;
    const checks: Array<[boolean, string, typeof apiKeyRef?]> = [
      [!draft.name.trim(), t("请填写名称", "Enter a name"), nameRef],
      [isSubscription && connectionNames.some((n) => n.trim().toLowerCase() === draft.name.trim().toLowerCase()), t("该名称已被使用", "This name is already in use"), nameRef],
      [(draft.providerKind === "third-party" || isGateway) && !draft.baseUrl.trim(), t("请填写 BaseURL", "Enter a Base URL")],
      [isVertex && !draft.apiKey.trim() && !retainsSavedKey, t("请填写 API Key", "Enter an API key"), apiKeyRef],
      [isVertex && !draft.vertexProject.trim(), t("请填写 Google Cloud 项目 ID 或项目编号", "Enter a Google Cloud project ID or number"), vertexProjectRef],
      [isVertex && !draft.vertexLocation.trim(), t("请填写 Vertex AI 区域", "Enter a Vertex AI region"), vertexLocationRef],
    ];
    const hit = checks.find(([fail]) => fail);
    if (hit) {
      patchUi({ localError: hit[1] });
      hit[2]?.current?.focus();
      return;
    }
    let vertexConfig: ReturnType<typeof normalizeVertexConfig>;
    try { vertexConfig = isVertex ? normalizeVertexConfig({ vertexProject: draft.vertexProject, vertexLocation: draft.vertexLocation }) : undefined; }
    catch (err) { return patchUi({ localError: formatRedactedError(err, t("Vertex AI 项目或区域格式不正确", "Invalid Vertex AI project or region")) }); }

    const modelsChanged = JSON.stringify(draft.models) !== JSON.stringify(active?.initialModels);
    const models = !modelsChanged ? draft.models : draft.models.map((m): CustomModelConfig => (!isConversationModel(m) ? { ...m } : {
      ...m, contextWindow: m.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW, maxTokens: m.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
      thinkingLevels: getModelThinkingLevels(m, draft.api).map((l) => ({ ...l, label: l.label.trim(), value: l.value.trim() })),
    }));
    for (const m of models) {
      if (!isConversationModel(m) || !m.thinkingLevels) continue;
      if (m.thinkingLevels.some((l) => !l.label || !l.value)) return patchUi({ localError: t(`请填写 ${m.id} 的思考强度显示名称和映射值`, `Complete the ${m.id} thinking level labels and mapped values`) });
      if (new Set(m.thinkingLevels.map((l) => l.label)).size !== m.thinkingLevels.length) return patchUi({ localError: t(`${m.id} 的思考强度显示名称不能重复`, `${m.id} thinking level labels must be unique`) });
    }
    patchUi({ pendingSaveError: localError || externalError, localError: undefined });
    await onSave({
      providerKind: draft.providerKind, presetId: draft.presetId, api: draft.api, baseUrl: draft.baseUrl.trim(),
      name: draft.name.trim(), ...vertexConfig, apiKey: draft.apiKey.trim(), models, modelsChanged,
    });
  };

  const visibleError = localError || externalError || (saving ? pendingSaveError : undefined);
  const availPane = (
    <AvailableModelsPane
      officialCatalog={officialCatalog} compact={compactEditor} models={filteredAvailable} total={discovery.models.length}
      selectedKeys={visibleSelected} loading={discovery.loading} error={discovery.error} hasFetched={discovery.fetched}
      search={availQ} onSearch={(q) => patchUi({ availQ: q })} disabled={false}
      onDiscover={presetCatalog ? undefined : () => { if (!discovery.loading && active) void runDiscover(active, draft, true); }}
      onSelectionChange={handleAvailableSelection}
      purposeFilter={isSubscription ? undefined : availP} onPurposeFilterChange={isSubscription ? undefined : (p) => patchUi({ availP: p })}
    />
  );
  const addedPane = (
    <AddedModelsPane
      compact={compactEditor} models={filteredAdded} allAddedModels={baseAddedList} total={baseAddedList.length}
      availableModels={discovery.models} api={draft.api} expandedId={expandedId}
      onExpandedChange={(id) => patchUi((c) => ({ ...c, expandedId: id, ...(id ? { pane: "added" } : {}) }))}
      search={addedQ} onSearch={(q) => patchUi({ addedQ: q })} disabled={false}
      manualModelId={draft.manualModelId} onManualModelIdChange={(manualModelId) => patchDraft({ manualModelId })} onAddManual={addManualModel}
      onUpdate={(id, patch) => setDraft((p) => ({ ...p, models: p.models.map((m) => (m.id === id ? { ...m, ...patch } : m)) }))}
      onRemove={(id) => {
        setDraft((p) => ({ ...p, models: p.models.filter((m) => m.id !== id) }));
        if (expandedId === id) patchUi({ expandedId: null });
      }}
      purposeFilter={isSubscription ? undefined : addedP} onPurposeFilterChange={isSubscription ? undefined : (p) => patchUi({ addedP: p })}
      allowPurposeChange={!isSubscription} allowProtocolSelect={draft.providerKind === "third-party" || isGateway}
      officialSource={officialSource} presetId={activePresetId}
      providerId={active?.mode !== "create" ? active?.editingProviderId : undefined} baseUrl={draft.baseUrl}
    />
  );

  return (
    <AppModal
      open={isOpen} onClose={onClose} size="lg" busy={saving} isDirty={dirty} confirmDiscardWhenDirty
      title={isSubscription ? t(`${active?.name} 模型`, `${active?.name} models`) : t("API 设置", "API settings")}
      discardTitle={isSubscription ? t("放弃订阅修改？", "Discard subscription changes?") : t("放弃 API 修改？", "Discard API changes?")}
      discardConfirmLabel={t("放弃修改", "Discard changes")} discardCancelLabel={t("继续编辑", "Keep editing")}
      headerAction={!isGateway && !isSubscription ? (
        <TabStrip
          ariaLabel={t("接入方式", "Connection type")} selectedKey={draft.providerKind}
          onChange={(k) => applyPreset(draft.presetId, k)}
          items={[
            { id: "preset", label: t("主流厂商", "Providers") },
            { id: "third-party", label: t("第三方 API", "Third-party API") },
          ]}
        />
      ) : undefined}
      dialogClassName="w-full max-w-[1120px] rounded-3xl" bodyClassName="kulo-form-stack"
      footer={
        <>
          <Button slot="close" variant="ghost" isDisabled={saving}>{t("取消", "Cancel")}</Button>
          <Button variant="primary" className="min-w-28" isPending={saving} isDisabled={saving} onPress={() => void submitSave()}>
            {saving ? t("保存中…", "Saving…") : t("保存", "Save")}
          </Button>
        </>
      }
    >
      <div inert={saving || undefined} className="contents">
        <div className="kulo-form-grid">
          {draft.providerKind === "preset" && !isGateway && !isSubscription && (
            <SelectField
              label={t("厂商", "Provider")} value={draft.presetId}
              options={presets.map((p) => ({ value: p.id, label: p.name }))} onChange={(val) => applyPreset(val, "preset")}
            />
          )}
          <ModalField label={t("名称", "Name")} value={draft.name} inputRef={nameRef} isRequired maxLength={80}
            onChange={(name) => { nameEdited.current = true; patchDraft({ name }); patchUi({ localError: undefined }); }} />
          {!isSubscription && (
            <SecretField
              label="API Key" value={draft.apiKey} hasSaved={retainsSavedKey} isRequired={isVertex && !retainsSavedKey}
              inputRef={apiKeyRef} savedPlaceholder="••••••••" placeholder={t("输入 API Key", "Enter an API key")}
              onChange={(apiKey) => {
                if (!officialCatalog) resetDiscovery(true);
                patchDraft({ apiKey });
              }}
            />
          )}
        </div>
        {(draft.providerKind === "third-party" || isGateway) && (
          <div className="kulo-form-grid">
            <SelectField label={t("API 格式", "API format")} value={draft.api} options={CUSTOM_API_OPTIONS} onChange={(api) => resetField({ api })} />
            <ModalField label="BaseURL" type="url" value={draft.baseUrl} placeholder="https://api.example.com/v1" onChange={(baseUrl) => resetField({ baseUrl })} />
          </div>
        )}
        {isVertex && (
          <div className="kulo-form-grid">
            <ModalField
              label={t("项目 ID / 项目编号", "Project ID / number")} value={draft.vertexProject} isRequired code
              inputRef={vertexProjectRef} placeholder="my-project-123456" onChange={(vertexProject) => resetField({ vertexProject })}
            />
            <ModalField
              label={t("区域", "Region")} value={draft.vertexLocation} isRequired code
              inputRef={vertexLocationRef} placeholder="global" onChange={(vertexLocation) => resetField({ vertexLocation })}
            />
          </div>
        )}
        {compactEditor ? (
          <TabStrip
            ariaLabel={t("模型管理", "Manage models")} selectedKey={pane} onChange={(p) => patchUi({ pane: p })} rootClass="w-full"
            items={[
              { id: "catalog", label: t("模型目录", "Model catalog"), content: availPane, disabled: manualOnly },
              { id: "added", label: `${t("已添加", "Added")} ${baseAddedList.length}`, content: addedPane },
            ]}
          />
        ) : manualOnly ? addedPane : <div className="kulo-api-model-grid">{availPane}{addedPane}</div>}
      </div>
      {visibleError && <StatusAlert status="danger">{visibleError}</StatusAlert>}
    </AppModal>
  );
}
