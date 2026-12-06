import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Dropdown, Label, Spinner } from "@heroui/react";
import {
  isConversationModel, supportsKeylessLocalModel,
  type AssistantBackgroundModelStatus, type CustomModelConfig, type CustomProviderApi,
  type CustomProviderConfig, type KuloSettingsView, type OAuthSessionView,
  type ProviderModelItem, type ThinkingEffort,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest, providerCatalog } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { formatRedactedError } from "../../lib/async-hooks";
import { ApiProviderModal, type ApiProviderModalState, type ApiProviderSavePayload } from "./api-provider-modal";
import { backgroundModelApi } from "./background-model-api";
import { BackgroundModelSection } from "./background-model-section";
import {
  buildMainModelChangePatch, buildMainProviderChangePatch, buildMainThinkingChangePatch,
  resolveActiveMainModelSelection, withMainBrainProviderGroup,
} from "./main-brain-provider-options";
import { ModelSelectionFields } from "./model-selection-fields";
import { OAuthSubscriptionModal } from "./oauth-modal";
import { ProviderConnectionTable, type ProviderConnectionItem } from "./provider-connection-table";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import {
  MAINSTREAM_PRESETS, SUBSCRIPTION_PROVIDERS, allocateCustomProviderId, buildProviderModelGroups,
  clampModelEffort, countConfiguredModelsForProvider, selectedDefaultProvider, shortApiLabel,
} from "./settings-helpers";
import { SettingsList, SettingsSection } from "./settings-layout";
import { UsageCapsSection } from "./usage-caps-section";
import { useProviderCatalog } from "./use-provider-catalog";

type DeleteConfirmState = { kind: "gateway"; label: string } | { kind: "custom" | "oauth"; id: string; label: string };
type OAuthModalState = { open: boolean; initialProviderId: string; starting: boolean; session: OAuthSessionView | null; error?: string };

function reconcileDefault(
  curProvider: string, curModel: string, curThinking: ThinkingEffort,
  target: string, models: readonly CustomModelConfig[],
) {
  let defaultProvider = curProvider;
  let defaultModel = curProvider === target && curModel && !models.some((m) => m.id === curModel && isConversationModel(m)) ? "" : curModel;
  let thinkingLevel: ThinkingEffort | undefined;
  if (!defaultModel.trim()) {
    const first = models.find(isConversationModel);
    if (first) {
      defaultProvider = target;
      defaultModel = first.id;
      const lvls = first.thinkingLevels;
      thinkingLevel = first.reasoning === false || first.thinkingEnabled === false ? "off"
        : lvls?.length ? (lvls.some((l) => l.id === curThinking) ? curThinking : (lvls.find((l) => l.value === "medium")?.id ?? lvls[0]!.id))
          : curThinking;
    }
  }
  return { defaultProvider, defaultModel, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) };
}

export function ModelsModule({
  settings, connected = true, assistantBusy = false, onSettingsUpdated, onDirtyChange, entryIntent, onIntentHandled,
}: {
  settings: KuloSettingsView; connected?: boolean; assistantBusy?: boolean;
  onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
  entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
}) {
  const { t } = useI18n();
  const modelBlock = settings.blocks.model;
  const { providers, presets: livePresets, loading: loadingProviders, error: catalogError, refresh: loadProviders } = useProviderCatalog(settings);
  const activePresets = livePresets?.length ? livePresets : MAINSTREAM_PRESETS;

  const [authBusyId, setAuthBusyId] = useState<string | null>(null);
  const [savingModel, setSavingModel] = useState(false);
  const [savingProvider, setSavingProvider] = useState(false);
  const [error, setError] = useState<string>();
  const [modalError, setModalError] = useState<string>();
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const [bgStatus, setBgStatus] = useState<AssistantBackgroundModelStatus | null>(null);
  const [bgRefreshToken, setBgRefreshToken] = useState(0);
  const [oauthModal, setOauthModal] = useState<OAuthModalState | null>(null);
  const [providerModal, setProviderModal] = useState<ApiProviderModalState | null>(null);
  const seqRef = useRef(0);
  const saveLockRef = useRef(false);

  const patchOauth = (patch: Partial<OAuthModalState>) => setOauthModal((p) => (p ? { ...p, ...patch } : null));
  const closeModal = () => setProviderModal((p) => (p ? { ...p, open: false } : null));

  useEffect(() => {
    onDirtyChange?.(Boolean(providerModal?.open || oauthModal?.open));
    return () => onDirtyChange?.(false);
  }, [providerModal?.open, oauthModal?.open, onDirtyChange]);

  const mv = modelBlock.value;
  const defaultProvider = selectedDefaultProvider(mv);
  const customProviders = mv.customProviders ?? [];
  const providerById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const builtinIds = useMemo(() => new Set(providers.filter((p) => p.builtin && !p.isGateway).map((p) => p.id)), [providers]);
  const providerGroups = useMemo(() => buildProviderModelGroups(mv, providers), [mv, providers, t]);
  const mainGroups = useMemo(() => withMainBrainProviderGroup(providerGroups, settings.externalClients, mv.mainBrain), [providerGroups, settings.externalClients, mv.mainBrain, t]);
  const activeMain = resolveActiveMainModelSelection(mv);
  const providersSig = useMemo(() => providers.map((p) => `${p.id}:${p.authenticated ? 1 : 0}:${p.authType ?? ""}:${p.models.length}`).join("|"), [providers]);

  const persistModelBlock = async (patch: Record<string, unknown>, onErr?: (msg: string) => void) => {
    setSavingModel(true);
    if (onErr) onErr(""); else setError(undefined);
    try {
      const { gatewayDisabled, ...rest } = mv;
      const payload = { ...rest, defaultProvider, contextWindow: mv.contextWindow ?? 256_000, customProviders, ...(gatewayDisabled ? { gatewayDisabled: true } : {}), ...patch };
      const res = await kuloRest.saveSettingsBlock("model", modelBlock.revision, payload);
      onSettingsUpdated(res.settings);
      return res.settings;
    } catch (err) {
      const msg = formatRedactedError(err, t("保存失败", "Save failed"));
      if (onErr) onErr(msg); else setError(msg);
      return null;
    } finally { setSavingModel(false); }
  };

  const openModal = (init: Omit<ApiProviderModalState, "open" | "openSeq">) => {
    setModalError(undefined);
    setProviderModal({ ...init, open: true, openSeq: ++seqRef.current });
  };
  const openCreate = () => {
    const p = activePresets[0] ?? MAINSTREAM_PRESETS[0]!;
    openModal({ mode: "create", providerKind: "preset", presetId: p.id, name: p.name, api: p.api, baseUrl: p.baseUrl, hasSavedKey: false, initialModels: [] });
  };
  const openAddSub = () => {
    const first = SUBSCRIPTION_PROVIDERS.find((s) => !(providerById.get(s.id)?.authenticated && providerById.get(s.id)?.authType === "oauth")) ?? SUBSCRIPTION_PROVIDERS[0]!;
    setOauthModal({ open: true, initialProviderId: first.id, starting: false, session: null });
  };

  useEffect(() => {
    if (!entryIntent || entryIntent.module !== "models") return;
    if (entryIntent.intent === "add-api") openCreate();
    else if (entryIntent.intent === "add-oauth") openAddSub();
    else return;
    onIntentHandled?.(entryIntent.id);
  }, [entryIntent?.id, onIntentHandled]);

  const handleSaveProvider = async (draft: ApiProviderSavePayload) => {
    if (!providerModal?.open || saveLockRef.current || savingModel) return;
    saveLockRef.current = true;
    setSavingProvider(true);
    setModalError(undefined);
    try {
      let targetId = providerModal.editingProviderId;
      let patch: Record<string, unknown>;
      if (providerModal.mode === "subscription" && targetId) {
        patch = {
          subscriptionModels: { ...mv.subscriptionModels, [targetId]: draft.models },
          ...reconcileDefault(defaultProvider, mv.defaultModel, mv.thinkingLevel, targetId, draft.models),
        };
      } else if (providerModal.mode === "gateway") {
        patch = {
          baseUrl: draft.baseUrl, apiMode: draft.api, vertexProject: draft.vertexProject ?? "", vertexLocation: draft.vertexLocation ?? "",
          gatewayName: draft.name, gatewayModels: draft.models, gatewayDisabled: false,
          ...reconcileDefault(defaultProvider, mv.defaultModel, mv.thinkingLevel, "kulo-gateway", draft.models),
          ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
        };
      } else {
        if (!targetId || providerModal.mode === "create") {
          targetId = allocateCustomProviderId(
            draft.providerKind === "preset" ? `api-${draft.presetId}` : draft.name,
            new Set(customProviders.map((c) => c.id)),
            builtinIds,
          );
        }
        const existing = customProviders.find((c) => c.id === targetId);
        const keyless = !draft.apiKey.trim() && (providerModal.mode === "create" || existing?.authMode === "none") && supportsKeylessLocalModel(draft.baseUrl, draft.api);
        const entry: CustomProviderConfig = {
          id: targetId, name: draft.name, api: draft.api, baseUrl: draft.baseUrl, models: draft.models,
          ...(draft.providerKind === "preset" ? { preset: draft.presetId } : {}),
          ...(keyless ? { authMode: "none" as const } : {}),
          ...(draft.api === "google-vertex" ? { vertexProject: draft.vertexProject, vertexLocation: draft.vertexLocation } : {}),
        };
        patch = {
          customProviders: existing ? customProviders.map((c) => (c.id === targetId ? entry : c)) : [...customProviders, entry],
          ...reconcileDefault(defaultProvider, mv.defaultModel, mv.thinkingLevel, targetId, draft.models),
        };
      }

      if (!(await persistModelBlock(patch, (msg) => setModalError(msg || undefined)))) return;
      if (providerModal.mode !== "subscription" && providerModal.mode !== "gateway" && targetId) {
        setProviderModal((p) => (p?.openSeq === providerModal.openSeq ? { ...p, mode: "edit", editingProviderId: targetId } : p));
        if (draft.apiKey) {
          try { await kuloRest.setProviderApiKey(targetId, draft.apiKey); }
          catch (err) {
            const msg = err instanceof Error ? err.message : "";
            setModalError(msg
              ? t(`配置已保存，密钥保存失败：${msg}`, `Settings saved, but the key could not be saved: ${msg}`)
              : t("配置已保存，密钥保存失败，请重试", "Settings saved, but the key could not be saved. Please retry."));
            return;
          }
        }
      }
      closeModal();
    } finally { saveLockRef.current = false; setSavingProvider(false); }
  };

  const confirmDelete = async () => {
    if (!deleteConfirm) return;
    const target = deleteConfirm;
    setDeleteConfirm(null);
    const pid = target.kind === "gateway" ? "kulo-gateway" : target.id;
    const clearDefault = defaultProvider === pid ? { defaultProvider: "", defaultModel: "" } : {};
    const resetBg = async () => {
      if (bgStatus?.mode === "kulo-provider" && bgStatus.providerId === pid) {
        await backgroundModelApi.configure({ mode: "auto" }).catch(() => {});
        setBgRefreshToken((v) => v + 1);
      }
    };
    if (target.kind === "oauth") {
      if (authBusyId) return;
      setAuthBusyId(pid);
      setError(undefined);
      try {
        await resetBg();
        await kuloRest.logoutProvider(pid);
        if (defaultProvider === pid) await persistModelBlock(clearDefault);
      } catch (err) { setError(formatRedactedError(err, t("删除订阅接入失败", "Failed to remove subscription"))); }
      finally { setAuthBusyId(null); }
      return;
    }
    await resetBg();
    const removePatch = target.kind === "gateway"
      ? { gatewayDisabled: true, clearApiKey: true }
      : { customProviders: customProviders.filter((c) => c.id !== pid) };
    if (await persistModelBlock({ ...removePatch, ...clearDefault })) void kuloRest.logoutProvider(pid).catch(() => {});
  };

  const handleStartOAuth = async (pid: string) => {
    if (authBusyId) return;
    setAuthBusyId(pid);
    patchOauth({ starting: true, error: undefined });
    try {
      const res = await kuloRest.startProviderOAuth(pid);
      setOauthModal((p) => (p ? { ...p, starting: false, session: res.session, error: undefined } : { open: true, initialProviderId: pid, starting: false, session: res.session }));
    } catch (err) {
      const lbl = SUBSCRIPTION_PROVIDERS.find((s) => s.id === pid)?.label ?? pid;
      patchOauth({ starting: false, error: formatRedactedError(err, t(`无法启动 ${lbl} OAuth 登录`, `Unable to start ${lbl} OAuth sign-in`)) });
    } finally { setAuthBusyId(null); }
  };

  const handleRefreshProvider = async (pid: string, signal: AbortSignal): Promise<ProviderModelItem[]> => {
    const cfg = new Set((mv.subscriptionModels?.[pid] ?? []).map((m) => m.id));
    if (defaultProvider === pid && mv.defaultModel) cfg.add(mv.defaultModel);
    const provider = providerById.get(pid);
    if (provider) providerCatalog.updateProvider({ ...provider, modelCatalogSource: "configured", models: provider.models.filter((m) => cfg.has(m.id)) });
    try { return (await kuloRest.refreshProviderModels(pid, { signal })).provider.models; }
    catch (err) { void loadProviders(); throw err; }
  };

  const handleOAuthDone = async () => {
    const pid = oauthModal?.session?.providerId ?? oauthModal?.initialProviderId;
    await loadProviders();
    if (!pid || mv.defaultModel.trim()) return;
    try {
      const { providers: fresh } = await kuloRest.listProviders();
      const first = buildProviderModelGroups(mv, fresh).find((g) => g.providerId === pid)?.models[0];
      if (first) await persistModelBlock({ defaultProvider: pid, defaultModel: first.id, thinkingLevel: clampModelEffort(mv.thinkingLevel, first) });
    } catch { /* Best-effort auto-selection */ }
  };

  const gwName = mv.gatewayName?.trim() || t("默认兼容网关", "Default compatible gateway");
  const mutating = savingModel || savingProvider;
  const apiConns: ProviderConnectionItem[] = [
    ...(!mv.gatewayDisabled ? [{
      id: "kulo-gateway", name: gwName, protocol: shortApiLabel(mv.apiMode),
      modelCount: countConfiguredModelsForProvider(mv, "kulo-gateway", providers),
      authenticated: modelBlock.hasApiKey ? true : providerById.get("kulo-gateway")?.authenticated ?? null,
      action: "编辑" as const, disabled: mutating,
      onEdit: () => openModal({
        mode: "gateway", editingProviderId: "kulo-gateway", providerKind: "third-party", presetId: MAINSTREAM_PRESETS[0]!.id,
        name: gwName, api: mv.apiMode, baseUrl: mv.baseUrl, vertexProject: mv.vertexProject, vertexLocation: mv.vertexLocation,
        hasSavedKey: Boolean(modelBlock.hasApiKey || providerById.get("kulo-gateway")?.authenticated), initialModels: mv.gatewayModels ?? [],
      }),
      onDelete: () => setDeleteConfirm({ kind: "gateway", label: gwName }),
    }] : []),
    ...customProviders.map((cp) => ({
      id: cp.id, name: cp.name || cp.id, protocol: shortApiLabel(cp.api, cp.preset),
      modelCount: countConfiguredModelsForProvider(mv, cp.id, providers),
      authenticated: providerById.get(cp.id)?.authenticated ?? null, action: "编辑" as const, disabled: mutating,
      onEdit: () => openModal({
        mode: "edit", editingProviderId: cp.id, providerKind: cp.preset ? "preset" : "third-party",
        presetId: cp.preset || (activePresets[0]?.id ?? MAINSTREAM_PRESETS[0]!.id), name: cp.name, api: cp.api, baseUrl: cp.baseUrl,
        vertexProject: cp.vertexProject, vertexLocation: cp.vertexLocation,
        hasSavedKey: Boolean(providerById.get(cp.id)?.authenticated && cp.authMode !== "none"), initialModels: cp.models,
      }),
      onDelete: () => setDeleteConfirm({ kind: "custom", id: cp.id, label: cp.name || cp.id }),
    })),
  ];

  const subConns: ProviderConnectionItem[] = SUBSCRIPTION_PROVIDERS
    .filter((s) => Boolean(providerById.get(s.id)?.authenticated && providerById.get(s.id)?.authType === "oauth"))
    .map((s) => ({
      id: s.id, name: s.label, protocol: t("订阅账号", "Subscription account"),
      modelCount: providerGroups.find((g) => g.providerId === s.id)?.models.length ?? 0,
      authenticated: true, action: "编辑" as const, disabled: Boolean(authBusyId) || mutating,
      onEdit: () => {
        const provider = providerById.get(s.id);
        if (!provider) return;
        const init: CustomModelConfig[] = [...(mv.subscriptionModels?.[s.id] ?? (provider.modelCatalogSource === "configured" ? provider.models.map((m) => ({ ...m })) : []))];
        if (defaultProvider === s.id && mv.defaultModel && !init.some((m) => m.id === mv.defaultModel)) {
          init.push({ ...provider.models.find((m) => m.id === mv.defaultModel), id: mv.defaultModel });
        }
        openModal({ mode: "subscription", editingProviderId: s.id, providerKind: "preset", presetId: s.id, name: s.label, api: (provider.models[0]?.api as CustomProviderApi | undefined) ?? "openai-responses", baseUrl: "", hasSavedKey: false, initialModels: init });
      },
      onDelete: () => setDeleteConfirm({ kind: "oauth", id: s.id, label: s.label }),
    }));

  const bgSuffix = deleteConfirm && bgStatus?.mode === "kulo-provider"
    && bgStatus.providerId === (deleteConfirm.kind === "gateway" ? "kulo-gateway" : deleteConfirm.id)
    ? t(" 同时会将后台处理模型切回跟随默认模型。", " The background processing model will also reset to follow the default model.") : "";

  return (
    <div className="kulo-settings-stack">
      <SettingsSection title={t("默认模型", "Default model")} status={savingModel ? <Spinner size="sm" aria-label={t("保存中", "Saving")} /> : undefined}>
        <SettingsList label={t("默认模型", "Default model")}>
          <ModelSelectionFields
            groups={mainGroups} providerId={activeMain.providerId} modelId={activeMain.modelId} thinkingLevel={activeMain.thinkingLevel}
            defaults layout="settings" isDisabled={mutating} isLoading={loadingProviders}
            onProviderChange={(p) => {
              const patch = buildMainProviderChangePatch(mv, p, mainGroups, settings.externalClients);
              if (!patch) { setError(t("Antigravity 客户端尚未同步可用模型，请先在智能体页面刷新验证。", "No models discovered on the Antigravity client yet. Refresh it in Agents first.")); return; }
              void persistModelBlock(patch);
            }}
            onModelChange={(m) => { const patch = buildMainModelChangePatch(mv, m, mainGroups); if (patch) void persistModelBlock(patch); }}
            onThinkingChange={(eff) => void persistModelBlock(buildMainThinkingChangePatch(mv, eff))}
          />
        </SettingsList>
      </SettingsSection>

      <BackgroundModelSection groups={providerGroups} connected={connected} loadingProviders={loadingProviders} assistantBusy={assistantBusy}
        modelRevision={modelBlock.revision} providersSignature={providersSig} refreshToken={bgRefreshToken} onStatusChange={setBgStatus} />

      <SettingsSection
        title={t("模型连接", "Model connections")}
        status={loadingProviders ? <Spinner size="sm" aria-label={t("加载模型连接", "Loading model connections")} /> : undefined}
        action={(
          <Dropdown>
            <Button size="sm" variant="secondary" isDisabled={loadingProviders || mutating || Boolean(authBusyId)}>
              <KuloIcon name="add" size={16} />{t("添加连接", "Add connection")}
            </Button>
            <Dropdown.Popover placement="bottom end">
              <Dropdown.Menu aria-label={t("添加模型连接", "Add model connection")} onAction={(k) => { if (k === "api") openCreate(); else if (k === "subscription") openAddSub(); }}>
                <Dropdown.Item id="api" textValue={t("API 接入", "API connections")}><Label>{t("API 接入", "API connections")}</Label></Dropdown.Item>
                <Dropdown.Item id="subscription" textValue={t("订阅接入", "Subscriptions")}><Label>{t("订阅接入", "Subscriptions")}</Label></Dropdown.Item>
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
        )}
      >
        <div className="kulo-settings-stack">
          <section className="kulo-settings-group" aria-labelledby="api-connections-heading">
            <h3 id="api-connections-heading" className="kulo-group-title">API</h3>
            <ProviderConnectionTable label={t("API 接入", "API connections")} emptyLabel={t("暂无 API 接入", "No API connections")} items={apiConns} loading={loadingProviders} />
          </section>
          <section className="kulo-settings-group" aria-labelledby="subscription-connections-heading">
            <h3 id="subscription-connections-heading" className="kulo-group-title">{t("订阅", "Subscription")}</h3>
            {!subConns.length ? (
              <p className="kulo-settings-empty" role={loadingProviders ? "status" : undefined}>
                {loadingProviders ? t("加载订阅连接…", "Loading subscriptions…") : t("暂无订阅接入", "No subscriptions")}
              </p>
            ) : <ProviderConnectionTable label={t("订阅接入", "Subscriptions")} emptyLabel={t("暂无订阅接入", "No subscriptions")} items={subConns} loading={loadingProviders} />}
          </section>
        </div>
      </SettingsSection>

      <UsageCapsSection />

      {(error || catalogError) && !providerModal?.open && !oauthModal?.open && (
        <StatusAlert status="danger" className="rounded-2xl p-3"
          action={!error ? <Button size="sm" variant="ghost" onPress={() => void loadProviders()}>{t("重试", "Retry")}</Button> : undefined}>
          {error || (catalogError instanceof Error ? catalogError.message : t("加载模型连接失败", "Failed to load model connections"))}
        </StatusAlert>
      )}

      <ApiProviderModal state={providerModal} saving={mutating} externalError={modalError} presets={activePresets}
        onClose={() => { setModalError(undefined); closeModal(); }} onSave={handleSaveProvider} onDiscoverSubscription={handleRefreshProvider} />
      <OAuthSubscriptionModal open={Boolean(oauthModal?.open)} initialProviderId={oauthModal?.initialProviderId ?? SUBSCRIPTION_PROVIDERS[0]!.id}
        session={oauthModal?.session ?? null} starting={Boolean(oauthModal?.starting)} externalError={oauthModal?.error}
        onClearError={() => patchOauth({ error: undefined })} onStart={handleStartOAuth} onUpdate={(session) => patchOauth({ session })}
        onResetSession={() => patchOauth({ session: null, error: undefined })} onCompleted={() => void handleOAuthDone()} onClose={() => setOauthModal(null)} />
      <ConfirmDialog
        open={Boolean(deleteConfirm)}
        title={deleteConfirm?.kind === "oauth"
          ? t(`移除订阅接入「${deleteConfirm.label}」？`, `Remove subscription “${deleteConfirm.label}”?`)
          : t(`删除 API 接入「${deleteConfirm?.label ?? ""}」？`, `Delete API connection “${deleteConfirm?.label ?? ""}”?`)}
        description={deleteConfirm ? (deleteConfirm.kind === "oauth"
          ? `${t(`将清除本地保存的「${deleteConfirm.label}」OAuth 登录凭据；若当前默认模型来自该订阅，将清空默认模型选择。`, `This will clear the locally saved OAuth credentials for “${deleteConfirm.label}”. If the default model uses this subscription, the default model selection will be cleared.`)}${bgSuffix}`
          : `${t(`将移除「${deleteConfirm.label}」及其已保存的 API 密钥配置；此操作不可恢复。`, `This will remove “${deleteConfirm.label}” and its saved API key. This cannot be undone.`)}${bgSuffix}`) : undefined}
        confirmLabel={t("确认删除", "Confirm removal")} status="danger" isPending={savingModel || Boolean(authBusyId)}
        onCancel={() => setDeleteConfirm(null)} onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
