import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Chip, Spinner, Table } from "@heroui/react";
import {
  isConversationModel, supportsKeylessLocalModel,
  type AssistantBackgroundModelStatus, type CustomModelConfig, type CustomProviderApi,
  type CustomProviderConfig, type EnvNodeDescriptor, type KuloSettingsView, type OAuthSessionView,
  type ProviderModelItem, type ThinkingEffort, type UsageCapsConfig, type UsageCapsScope, type UsageCapsSnapshot,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SelectField, SettingsTable, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, kuloRest, providerCatalog } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { formatRedactedError, useAbortableResource, useAsyncAction, useDirtyEffect, useKeyedAction, useSettingsBlockDraft } from "../../lib/async-hooks";
import { ApiProviderModal, type ApiProviderModalState, type ApiProviderSavePayload } from "./api-provider-modal";
import { backgroundModelApi, BackgroundModelSection } from "./background-model-section";
import { ExternalClientsModule } from "./external-agents-list";
import { chatModelPicker } from "./main-brain-provider-options";
import { ActionMenu, HelpTip, ModelSelectionFields, TabStrip } from "./model-selection-fields";
import { OAuthSubscriptionModal } from "./oauth-modal";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import {
  MAINSTREAM_PRESETS, SUBSCRIPTION_PROVIDERS, allocateCustomProviderId, buildProviderModelGroups,
  clampModelEffort, countConfiguredModelsForProvider, selectedDefaultProvider, shortApiLabel,
} from "./settings-helpers";
import { SettingsList, SettingsNumberField, SettingsSection } from "./settings-layout";
import { actionBtn, is409, progressTrack, TableCols, td } from "./settings-shared-utils";
import { useProviderCatalog } from "./use-provider-catalog";

export interface ProviderConnectionItem {
  id: string; name: string; protocol: string; modelCount: number; authenticated: boolean | null;
  action: "编辑" | "刷新"; disabled: boolean; pending?: boolean; onEdit: () => void; onDelete: () => void;
}

export function ProviderConnectionTable({ label, emptyLabel, items, loading = false }: {
  label: string; emptyLabel: string; items: ProviderConnectionItem[]; loading?: boolean;
}) {
  const { t } = useI18n();
  const cols: ReadonlyArray<readonly [string, string, string, boolean?]> = [
    ["name", t("连接", "Connection"), "primary", true], ["models", t("模型数量", "Models"), "meta"],
    ["status", t("状态", "Status"), "meta"], ["actions", t("操作", "Actions"), "actions"],
  ];
  return (
    <SettingsTable
      ariaLabel={label} busy={loading} columns={<TableCols cols={cols} />}
      emptyState={
        <div className="kulo-table-empty-state" role="status">
          {loading ? <Spinner size="sm" aria-label={t("加载模型连接", "Loading model connections")} /> : emptyLabel}
        </div>
      }
    >
      {items.map((item) => {
        const actionEn = item.action === "编辑" ? "Edit" : "Refresh", dis = loading || item.disabled;
        return (
          <Table.Row key={item.id} id={item.id} textValue={item.name}>
            {td("primary", <div className="kulo-settings-table-stack"><strong className="kulo-item-title">{item.name}</strong><span className="kulo-item-description">{item.protocol}</span></div>)}
            {td("meta tabular-nums", t(`${item.modelCount} 个模型`, `${item.modelCount} ${item.modelCount === 1 ? "model" : "models"}`))}
            {td("meta", item.authenticated === null
              ? <span aria-label={t("认证状态尚未读取", "Authentication status unavailable")}>—</span>
              : <Chip size="sm" variant="soft" color={item.authenticated ? "success" : "default"}>{item.authenticated ? t("已认证", "Authenticated") : t("未认证", "Not authenticated")}</Chip>)}
            {td("actions", (
              <div className="kulo-settings-table-action-group">
                {actionBtn(t(item.action, actionEn), item.onEdit, { ariaLabel: t(`${item.action}${item.name}`, `${actionEn} ${item.name}`), isDisabled: dis, isPending: item.pending })}
                {actionBtn(t("删除", "Delete"), item.onDelete, { ariaLabel: t(`删除${item.name}`, `Delete ${item.name}`), isDisabled: dis })}
              </div>
            ))}
          </Table.Row>
        );
      })}
    </SettingsTable>
  );
}

type DeleteConfirmState = { kind: "gateway"; label: string } | { kind: "custom" | "oauth"; id: string; label: string };
type OAuthModalState = { open: boolean; initialProviderId: string; starting: boolean; session: OAuthSessionView | null; error?: string };

export function reconcileDefault(current: KuloSettingsView["blocks"]["model"]["value"], target: string, models: readonly CustomModelConfig[]) {
  const { defaultModel: curModel, thinkingLevel: curThinking } = current;
  const curProv = selectedDefaultProvider(current);
  let defaultProvider = curProv;
  let defaultModel = curProv === target && curModel && !models.some((m) => m.id === curModel && isConversationModel(m)) ? "" : curModel;
  let thinkingLevel: ThinkingEffort | undefined;
  if (!current.mainBrain && !defaultModel.trim()) {
    const first = models.find(isConversationModel);
    if (first) {
      defaultProvider = target;
      defaultModel = first.id;
      const lvls = first.thinkingLevels;
      thinkingLevel = first.reasoning === false || first.thinkingEnabled === false ? "off"
        : lvls?.length ? (lvls.some((l) => l.id === curThinking) ? curThinking : (lvls.find((l) => l.value === "medium")?.id ?? lvls[0]!.id)) : curThinking;
    }
  }
  return { defaultProvider, defaultModel, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) };
}

export type ModelsTab = "external-agents" | "api" | "background";

export function ModelsModule({
  tab, onTabChange, settings, envs, connected = true, assistantBusy = false, onSettingsUpdated, onDirtyChange, entryIntent, onIntentHandled,
}: {
  envs?: EnvNodeDescriptor[];
  tab?: ModelsTab; onTabChange?: (tab: ModelsTab) => void; settings: KuloSettingsView; connected?: boolean; assistantBusy?: boolean;
  onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
  entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
}) {
  const { t } = useI18n();
  const [localTab, setLocalTab] = useState<ModelsTab>("external-agents");
  const activeTab = tab ?? localTab;
  const selectTab = (next: ModelsTab) => {
    setLocalTab(next);
    onTabChange?.(next);
  };
  const modelBlock = settings.blocks.model, mv = modelBlock.value;
  const { providers, presets: livePresets, loading: loadingProviders, error: catalogError, refresh: loadProviders } = useProviderCatalog(settings);
  const activePresets = livePresets?.length ? livePresets : MAINSTREAM_PRESETS, firstPreset = activePresets[0] ?? MAINSTREAM_PRESETS[0]!;

  const modelDraft = useSettingsBlockDraft({
    block: "model", serverRevision: modelBlock.revision, serverValue: mv, onSettingsUpdated, fallbackError: t("保存失败", "Save failed"),
  });
  const op = useKeyedAction(t("保存失败", "Save failed"));
  const [modalError, setModalError] = useState<string>();
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const [visibleBg, setBgStatus] = useState<AssistantBackgroundModelStatus | null>(null);
  const deletingProvider = activeTab !== "background" && !!deleteConfirm;
  const deletionCheck = useAbortableResource(async (signal) => {
    try {
      return { target: deleteConfirm, status: (await backgroundModelApi.get({ signal })).backgroundModel };
    } catch (error) {
      if (error instanceof KuloApiError && [404, 405].includes(error.status)) return { target: deleteConfirm, status: null };
      throw error;
    }
  }, [deleteConfirm], { enabled: deletingProvider && connected, keepPreviousOnReload: false });
  const checked = deletionCheck.data?.target === deleteConfirm ? deletionCheck.data : null;
  const bgStatus = deletingProvider ? checked?.status : visibleBg;
  const [bgRefreshToken, setBgRefreshToken] = useState(0);
  const [oauthModal, setOauthModal] = useState<OAuthModalState | null>(null);
  const [providerModal, setProviderModal] = useState<ApiProviderModalState | null>(null);
  const seqRef = useRef(0);

  const patchOauth = (patch: Partial<OAuthModalState>) => setOauthModal((p) => (p ? { ...p, ...patch } : null));
  const closeModal = () => setProviderModal((p) => (p ? { ...p, open: false } : null));
  useDirtyEffect(Boolean(providerModal?.open || oauthModal?.open), onDirtyChange);

  const defaultProvider = selectedDefaultProvider(mv), customProviders = mv.customProviders ?? [];
  const providerById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const builtinIds = useMemo(() => new Set(providers.filter((p) => p.builtin && !p.isGateway).map((p) => p.id)), [providers]);
  const providerGroups = useMemo(() => buildProviderModelGroups(mv, providers), [mv, providers, t]);
  const picker = useMemo(() => chatModelPicker(mv, providerGroups, settings.externalClients, envs),
    [mv, providerGroups, settings.externalClients, envs, t]);
  const providersSig = useMemo(() => providers.map((p) => `${p.id}:${p.authenticated ? 1 : 0}:${p.authType ?? ""}:${p.models.length}`).join("|"), [providers]);
  const isOauthAuthed = (id: string) => Boolean(providerById.get(id)?.authenticated && providerById.get(id)?.authType === "oauth");

  const buildPayload = (patch: Record<string, unknown>) => {
    const { gatewayDisabled, ...rest } = mv;
    return { ...rest, defaultProvider, contextWindow: mv.contextWindow ?? 256_000, customProviders, ...(gatewayDisabled ? { gatewayDisabled: true } : {}), ...patch };
  };
  const persistModelBlock = async (patch: Record<string, unknown>) => {
    modelDraft.setError(null);
    return (await modelDraft.saveDraft(buildPayload(patch) as typeof mv, modelBlock.revision)) ?? null;
  };

  const openModal = (init: Partial<Omit<ApiProviderModalState, "open" | "openSeq">> & Pick<ApiProviderModalState, "mode" | "name" | "api">) => {
    setModalError(undefined);
    setProviderModal({ providerKind: "preset", presetId: firstPreset.id, baseUrl: "", hasSavedKey: false, initialModels: [], ...init, open: true, openSeq: ++seqRef.current });
  };
  const openCreate = () => openModal({ mode: "create", name: firstPreset.name, api: firstPreset.api, baseUrl: firstPreset.baseUrl });
  const openAddSub = () => setOauthModal({
    open: true, initialProviderId: (SUBSCRIPTION_PROVIDERS.find((s) => !isOauthAuthed(s.id)) ?? SUBSCRIPTION_PROVIDERS[0]!).id, starting: false, session: null,
  });

  useEffect(() => {
    if (!entryIntent || entryIntent.module !== "models") return;
    if (entryIntent.intent === "add-api") {
      selectTab("api");
      openCreate();
    } else if (entryIntent.intent === "add-oauth") {
      selectTab("api");
      openAddSub();
    } else return;
    onIntentHandled?.(entryIntent.id);
  }, [entryIntent?.id, onIntentHandled]);

  const handleSaveProvider = async (draft: ApiProviderSavePayload) => {
    if (!providerModal?.open || modelDraft.saving) return;
    setModalError(undefined);
    await op.run("save-provider", async () => {
      let targetId = providerModal.editingProviderId;
      const rec = (id: string) => reconcileDefault(mv, id, draft.models);
      let patch: Record<string, unknown>;
      if (providerModal.mode === "subscription" && targetId) {
        patch = { subscriptionModels: { ...mv.subscriptionModels, [targetId]: draft.models }, ...rec(targetId) };
      } else if (providerModal.mode === "gateway") {
        patch = {
          baseUrl: draft.baseUrl, apiMode: draft.api, vertexProject: draft.vertexProject ?? "", vertexLocation: draft.vertexLocation ?? "",
          gatewayName: draft.name, gatewayModels: draft.models, gatewayDisabled: false, ...rec("kulo-gateway"), ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
        };
      } else {
        if (!targetId || providerModal.mode === "create") {
          targetId = allocateCustomProviderId(draft.providerKind === "preset" ? `api-${draft.presetId}` : draft.name, new Set(customProviders.map((c) => c.id)), builtinIds);
        }
        const existing = customProviders.find((c) => c.id === targetId);
        const keyless = !draft.apiKey.trim() && (providerModal.mode === "create" || existing?.authMode === "none") && supportsKeylessLocalModel(draft.baseUrl, draft.api);
        const entry: CustomProviderConfig = {
          id: targetId, name: draft.name, api: draft.api, baseUrl: draft.baseUrl, models: draft.models,
          ...(draft.providerKind === "preset" ? { preset: draft.presetId } : {}), ...(keyless ? { authMode: "none" as const } : {}),
          ...(draft.api === "google-vertex" ? { vertexProject: draft.vertexProject, vertexLocation: draft.vertexLocation } : {}),
        };
        patch = { customProviders: existing ? customProviders.map((c) => (c.id === targetId ? entry : c)) : [...customProviders, entry], ...rec(targetId) };
      }
      const res = await kuloRest.saveSettingsBlock("model", modelBlock.revision, buildPayload(patch));
      onSettingsUpdated(res.settings);
      if (providerModal.mode !== "subscription" && providerModal.mode !== "gateway" && targetId) {
        setProviderModal((p) => (p?.openSeq === providerModal.openSeq ? { ...p, mode: "edit", editingProviderId: targetId } : p));
        if (draft.apiKey) {
          try { await kuloRest.setProviderApiKey(targetId, draft.apiKey); }
          catch (err) {
            const msg = err instanceof Error ? err.message : "";
            setModalError(msg ? t(`配置已保存，密钥保存失败：${msg}`, `Settings saved, but the key could not be saved: ${msg}`) : t("配置已保存，密钥保存失败，请重试", "Settings saved, but the key could not be saved. Please retry."));
            return;
          }
        }
      }
      closeModal();
    }, { keepError: true, onError: setModalError });
  };

  const confirmDelete = async () => {
    if (!deleteConfirm || !connected || (deletingProvider && !checked)) return;
    const target = deleteConfirm, pid = target.kind === "gateway" ? "kulo-gateway" : target.id;
    setDeleteConfirm(null);
    const clearDef = defaultProvider === pid ? { defaultProvider: "", defaultModel: "" } : {};
    const resetBg = async () => {
      if (bgStatus?.mode === "kulo-provider" && bgStatus.providerId === pid) {
        await backgroundModelApi.configure({ mode: "auto" });
        setBgRefreshToken((v) => v + 1);
      }
    };
    if (target.kind === "oauth") {
      modelDraft.setError(null);
      await op.run(`oauth:${pid}`, async () => {
        await resetBg();
        await kuloRest.logoutProvider(pid);
        if (defaultProvider === pid) await persistModelBlock(clearDef);
      }, { keepError: true, onError: (_m, err) => modelDraft.setError(formatRedactedError(err, t("删除订阅接入失败", "Failed to remove subscription"))) });
      return;
    }
    try {
      await resetBg();
      const removePatch = target.kind === "gateway" ? { gatewayDisabled: true, clearApiKey: true } : { customProviders: customProviders.filter((c) => c.id !== pid) };
      if (await persistModelBlock({ ...removePatch, ...clearDef })) await kuloRest.logoutProvider(pid);
    } catch (error) {
      modelDraft.setError(formatRedactedError(error, t("未能完成连接清理", "Connection cleanup did not finish")));
    }
  };

  const handleStartOAuth = async (pid: string) => {
    patchOauth({ starting: true, error: undefined });
    await op.run(`oauth:${pid}`, async () => {
      const { session } = await kuloRest.startProviderOAuth(pid);
      setOauthModal((p) => (p ? { ...p, starting: false, session, error: undefined } : { open: true, initialProviderId: pid, starting: false, session }));
    }, {
      keepError: true,
      onError: (_m, err) => {
        const lbl = SUBSCRIPTION_PROVIDERS.find((s) => s.id === pid)?.label ?? pid;
        patchOauth({ starting: false, error: formatRedactedError(err, t(`无法启动 ${lbl} OAuth 登录`, `Unable to start ${lbl} OAuth sign-in`)) });
      },
    });
  };

  const handleRefreshProvider = async (pid: string, signal: AbortSignal): Promise<ProviderModelItem[]> => {
    const cfg = new Set((mv.subscriptionModels?.[pid] ?? []).map((m) => m.id));
    if (defaultProvider === pid && mv.defaultModel) cfg.add(mv.defaultModel);
    const provider = providerById.get(pid);
    if (provider) providerCatalog.updateProvider({ ...provider, modelCatalogSource: "configured", models: provider.models.filter((m) => cfg.has(m.id)) });
    try { return (await kuloRest.refreshProviderModels(pid, { signal })).provider.models; }
    catch (err) {
      void loadProviders();
      throw err;
    }
  };

  const handleOAuthDone = async () => {
    const pid = oauthModal?.session?.providerId ?? oauthModal?.initialProviderId;
    await loadProviders();
    if (!pid || mv.mainBrain || mv.defaultModel.trim()) return;
    try {
      const { providers: fresh } = await kuloRest.listProviders();
      const first = buildProviderModelGroups(mv, fresh).find((g) => g.providerId === pid)?.models[0];
      if (first) await persistModelBlock({ defaultProvider: pid, defaultModel: first.id, thinkingLevel: clampModelEffort(mv.thinkingLevel, first) });
    } catch { /* Best-effort auto-selection */ }
  };

  const gwName = mv.gatewayName?.trim() || t("默认兼容网关", "Default compatible gateway");
  const authBusy = Boolean(op.busy?.startsWith("oauth:")), mutating = modelDraft.saving || op.busy === "save-provider";
  const makeApiConn = (id: string, name: string, protocol: string, authenticated: boolean | null, modal: Parameters<typeof openModal>[0], del: DeleteConfirmState): ProviderConnectionItem => ({
    id, name, protocol, modelCount: countConfiguredModelsForProvider(mv, id, providers), authenticated,
    action: "编辑", disabled: mutating, onEdit: () => openModal(modal), onDelete: () => setDeleteConfirm(del),
  });
  const gwAuth = providerById.get("kulo-gateway")?.authenticated ?? null;
  const apiConns: ProviderConnectionItem[] = [
    ...(!mv.gatewayDisabled ? [makeApiConn(
      "kulo-gateway", gwName, shortApiLabel(mv.apiMode), modelBlock.hasApiKey ? true : gwAuth,
      {
        mode: "gateway", editingProviderId: "kulo-gateway", providerKind: "third-party", presetId: MAINSTREAM_PRESETS[0]!.id,
        name: gwName, api: mv.apiMode, baseUrl: mv.baseUrl, vertexProject: mv.vertexProject, vertexLocation: mv.vertexLocation,
        hasSavedKey: Boolean(modelBlock.hasApiKey || gwAuth), initialModels: mv.gatewayModels ?? [],
      },
      { kind: "gateway", label: gwName },
    )] : []),
    ...customProviders.map((cp) => {
      const auth = providerById.get(cp.id)?.authenticated ?? null;
      return makeApiConn(
        cp.id, cp.name || cp.id, shortApiLabel(cp.api, cp.preset), auth,
        {
          mode: "edit", editingProviderId: cp.id, providerKind: cp.preset ? "preset" : "third-party",
          presetId: cp.preset || firstPreset.id, name: cp.name, api: cp.api, baseUrl: cp.baseUrl,
          vertexProject: cp.vertexProject, vertexLocation: cp.vertexLocation,
          hasSavedKey: Boolean(auth && cp.authMode !== "none"), initialModels: cp.models,
        },
        { kind: "custom", id: cp.id, label: cp.name || cp.id },
      );
    }),
  ];

  const subConns: ProviderConnectionItem[] = SUBSCRIPTION_PROVIDERS.filter((s) => isOauthAuthed(s.id)).map((s) => ({
    id: s.id, name: s.label, protocol: t("订阅账号", "Subscription account"),
    modelCount: providerGroups.find((g) => g.providerId === s.id)?.models.length ?? 0,
    authenticated: true, action: "编辑" as const, disabled: authBusy || mutating,
    onEdit: () => {
      const p = providerById.get(s.id);
      if (!p) return;
      const init: CustomModelConfig[] = [...(mv.subscriptionModels?.[s.id] ?? (p.modelCatalogSource === "configured" ? p.models.map((m) => ({ ...m })) : []))];
      if (defaultProvider === s.id && mv.defaultModel && !init.some((m) => m.id === mv.defaultModel)) {
        init.push({ ...p.models.find((m) => m.id === mv.defaultModel), id: mv.defaultModel });
      }
      openModal({
        mode: "subscription", editingProviderId: s.id, presetId: s.id, name: s.label,
        api: (p.models[0]?.api as CustomProviderApi | undefined) ?? "openai-responses", initialModels: init,
      });
    },
    onDelete: () => setDeleteConfirm({ kind: "oauth", id: s.id, label: s.label }),
  }));

  const isOauthDel = deleteConfirm?.kind === "oauth", delLbl = deleteConfirm?.label ?? "";
  const bgSuffix = deleteConfirm && bgStatus?.mode === "kulo-provider"
    && bgStatus.providerId === (deleteConfirm.kind === "gateway" ? "kulo-gateway" : deleteConfirm.id)
    ? t(" 同时会将后台处理模型切回跟随默认模型。", " The background processing model will also reset to follow the default model.") : "";

  return (
    <div className="kulo-settings-stack">
      <SettingsSection title={t("新话题默认 AI", "Default AI for new topics")} status={modelDraft.saving ? <Spinner size="sm" aria-label={t("保存中", "Saving")} /> : undefined}>
        <SettingsList label={t("默认模型", "Default model")}>
          <ModelSelectionFields
            groups={picker.groups} providerId={picker.providerId} missingSource={picker.missing}
            modelId={picker.active.modelId} thinkingLevel={picker.active.thinkingLevel}
            defaults layout="settings" isDisabled={mutating} isLoading={loadingProviders}
            onProviderChange={(p) => {
              const patch = picker.changeProvider(p);
              if (!patch) {
                const label = picker.groups.find((g) => g.providerId === p)?.label ?? p;
                return modelDraft.setError(t(
                  `${label} 客户端尚未同步可用模型，请先在下方「第三方 Agent」刷新验证。`,
                  `No models discovered on the ${label} client yet. Refresh it under Third-party Agents below.`,
                ));
              }
              void persistModelBlock(patch);
            }}
            onModelChange={(m) => {
              const patch = picker.changeModel(m);
              if (patch) void persistModelBlock(patch);
            }}
            onThinkingChange={(eff) => {
              const patch = picker.changeThinking(eff);
              if (patch) void persistModelBlock(patch);
            }}
          />
        </SettingsList>
      </SettingsSection>
      {(modelDraft.error || catalogError) && !providerModal?.open && !oauthModal?.open && (
        <StatusAlert status="danger" className="rounded-2xl p-3" action={!modelDraft.error ? actionBtn(t("重试", "Retry"), () => void loadProviders()) : undefined}>
          {modelDraft.error || (catalogError instanceof Error ? catalogError.message : t("加载模型连接失败", "Failed to load model connections"))}
        </StatusAlert>
      )}
      <TabStrip<ModelsTab>
        ariaLabel={t("模型与订阅视图", "Models and subscriptions views")} selectedKey={activeTab} onChange={selectTab}
        rootClass="flex min-w-0 flex-col gap-6" panelClass="mt-0 min-w-0 p-0"
        items={[
          {
            id: "external-agents", label: t("第三方 Agent", "Third-party Agents"),
            content: <ExternalClientsModule connected={connected} settings={settings} envs={envs} onSettingsUpdated={onSettingsUpdated} />,
          },
          {
            id: "api", label: t("API 与订阅", "API & subscriptions"),
            content: (
              <SettingsSection
                title={t("模型连接", "Model connections")}
                status={loadingProviders ? <Spinner size="sm" aria-label={t("加载模型连接", "Loading model connections")} /> : undefined}
                action={
                  <ActionMenu
                    ariaLabel={t("添加模型连接", "Add model connection")}
                    trigger={<Button size="sm" variant="secondary" isDisabled={loadingProviders || mutating || authBusy}><KuloIcon name="add" size={16} />{t("添加连接", "Add connection")}</Button>}
                    items={[{ id: "api", label: t("API 接入", "API connections") }, { id: "subscription", label: t("订阅接入", "Subscriptions") }]}
                    onAction={(k) => (k === "api" ? openCreate() : k === "subscription" ? openAddSub() : undefined)}
                  />
                }
              >
                <div className="kulo-settings-stack">
                  <section className="kulo-settings-group" aria-labelledby="api-connections-heading">
                    <h3 id="api-connections-heading" className="kulo-group-title">API</h3>
                    <ProviderConnectionTable label={t("API 接入", "API connections")} emptyLabel={t("暂无 API 接入", "No API connections")} items={apiConns} loading={loadingProviders} />
                  </section>
                  <section className="kulo-settings-group" aria-labelledby="subscription-connections-heading">
                    <h3 id="subscription-connections-heading" className="kulo-group-title">{t("订阅", "Subscription")}</h3>
                    {!subConns.length
                      ? <p className="kulo-settings-empty" role={loadingProviders ? "status" : undefined}>{loadingProviders ? t("加载订阅连接…", "Loading subscriptions…") : t("暂无订阅接入", "No subscriptions")}</p>
                      : <ProviderConnectionTable label={t("订阅接入", "Subscriptions")} emptyLabel={t("暂无订阅接入", "No subscriptions")} items={subConns} loading={loadingProviders} />}
                  </section>
                </div>
              </SettingsSection>
            ),
          },
          {
            id: "background", label: t("后台与额度", "Background & limits"),
            content: (
              <div className="kulo-settings-stack">
                <BackgroundModelSection
                  groups={providerGroups} connected={connected} loadingProviders={loadingProviders} assistantBusy={assistantBusy}
                  modelRevision={modelBlock.revision} providersSignature={providersSig} refreshToken={bgRefreshToken} onStatusChange={setBgStatus}
                />
                <UsageCapsSection />
              </div>
            ),
          },
        ]}
      />
      <ApiProviderModal
        state={providerModal} saving={mutating} externalError={modalError} presets={activePresets}
        onClose={() => {
          setModalError(undefined);
          closeModal();
        }}
        onSave={handleSaveProvider} onDiscoverSubscription={handleRefreshProvider}
      />
      <OAuthSubscriptionModal
        open={Boolean(oauthModal?.open)} initialProviderId={oauthModal?.initialProviderId ?? SUBSCRIPTION_PROVIDERS[0]!.id}
        session={oauthModal?.session ?? null} starting={Boolean(oauthModal?.starting)} externalError={oauthModal?.error}
        onClearError={() => patchOauth({ error: undefined })} onStart={handleStartOAuth} onUpdate={(session) => patchOauth({ session })}
        onResetSession={() => patchOauth({ session: null, error: undefined })} onCompleted={() => void handleOAuthDone()} onClose={() => setOauthModal(null)}
      />
      <ConfirmDialog
        open={Boolean(deleteConfirm)}
        title={isOauthDel ? t(`移除订阅接入「${delLbl}」？`, `Remove subscription “${delLbl}”?`) : t(`删除 API 接入「${delLbl}」？`, `Delete API connection “${delLbl}”?`)}
        description={deleteConfirm ? <>{`${isOauthDel
          ? t(`将清除本地保存的「${delLbl}」OAuth 登录凭据；若当前默认模型来自该订阅，将清空默认模型选择。`, `This will clear the locally saved OAuth credentials for “${delLbl}”. If the default model uses this subscription, the default model selection will be cleared.`)
          : t(`将移除「${delLbl}」及其已保存的 API 密钥配置；此操作不可恢复。`, `This will remove “${delLbl}” and its saved API key. This cannot be undone.`)}${bgSuffix}`}
          {deletingProvider && deletionCheck.error && <StatusAlert status="danger">{deletionCheck.error}</StatusAlert>}
        </> : undefined}
        isConfirmDisabled={!connected || (deletingProvider && (deletionCheck.loading || !checked))}
        confirmLabel={t("确认删除", "Confirm removal")} status="danger" isPending={modelDraft.saving || authBusy}
        onCancel={() => setDeleteConfirm(null)} onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}

const fmtTokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);
const fmtUsd = (v: number) => `$${v.toFixed(2)}`;
function primaryProgress({ config: c, today, week }: UsageCapsSnapshot) {
  if (!c.enabled) return null;
  const rows: Array<[number, number | null, (v: number) => string]> = [
    [today.totalTokens, c.dailyTokenLimit, fmtTokens], [today.costUsd, c.dailyCostUsdLimit, fmtUsd],
    [week.totalTokens, c.weeklyTokenLimit, fmtTokens], [week.costUsd, c.weeklyCostUsdLimit, fmtUsd],
  ];
  return rows
    .filter((r): r is [number, number, (v: number) => string] => Boolean(r[1]))
    .map(([used, limit, fmt]) => ({ pct: Math.min(100, Math.round((used / limit) * 100)), label: `${fmt(used)} / ${fmt(limit)}` }))
    .sort((a, b) => b.pct - a.pct)[0] ?? null;
}
function UsageCapsSection() {
  const { t } = useI18n();
  const [drafts, setDrafts] = useState({ dailyK: 1000, weeklyK: 0, dailyCost: 0 });
  const syncDrafts = useCallback(({ config: c }: UsageCapsSnapshot) => setDrafts({
    dailyK: c.dailyTokenLimit ? Math.round(c.dailyTokenLimit / 1000) : 0,
    weeklyK: c.weeklyTokenLimit ? Math.round(c.weeklyTokenLimit / 1000) : 0,
    dailyCost: c.dailyCostUsdLimit ?? 0,
  }), []);
  const { data: snapshot, setData: setSnapshot, loading, error: loadError, reload } = useAbortableResource(
    (signal) => kuloRest.getUsageCaps(signal), [],
    { fallbackError: t("加载后台额度配置失败", "Failed to load background usage caps"), onSuccess: syncDrafts },
  );
  const saveAction = useAsyncAction(
    async (patch: Partial<UsageCapsConfig>) => {
      if (!snapshot) return;
      const cfg: UsageCapsConfig = { ...snapshot.config, ...patch };
      if (cfg.enabled && !cfg.dailyTokenLimit && !cfg.weeklyTokenLimit && !cfg.dailyCostUsdLimit && !cfg.weeklyCostUsdLimit) cfg.dailyTokenLimit = 1_000_000;
      try {
        const updated = await kuloRest.saveUsageCaps({ expectedRevision: snapshot.revision, config: cfg });
        setSnapshot(updated);
        syncDrafts(updated);
      } catch (err) {
        if (is409(err)) await reload();
        throw err;
      }
    },
    { fallbackError: t("保存失败", "Save failed") },
  );
  const scopeOptions: ReadonlyArray<{ value: UsageCapsScope; label: string }> = [
    { value: "all_background", label: t("全部无人值守后台", "All unattended background") },
    { value: "schedules_only", label: t("仅定时任务", "Scheduled tasks only") },
    { value: "assistant_only", label: t("仅个人助理云端分拣", "Assistant cloud sorting only") },
  ];
  const progress = snapshot ? primaryProgress(snapshot) : null;
  const statusText = snapshot
    ? snapshot.capped ? t("已触发后台暂停", "Background paused")
      : progress?.label ?? (snapshot.today.calls > 0 ? `${fmtTokens(snapshot.today.totalTokens)} Tokens` : undefined)
    : undefined;
  const error = saveAction.error ?? loadError;
  const limitFields = [
    ["dailyK", t("每日云端 Token 上限", "Daily token limit"), 1_000_000, 50, "k", (v: number) => ({ dailyTokenLimit: v > 0 ? Math.round(v) * 1000 : null })],
    ["weeklyK", t("每周云端 Token 上限", "Weekly token limit"), 1_000_000, 100, "k", (v: number) => ({ weeklyTokenLimit: v > 0 ? Math.round(v) * 1000 : null })],
    ["dailyCost", t("每日费用上限", "Daily cost limit"), 100_000, 0.5, "USD", (v: number) => ({ dailyCostUsdLimit: v > 0 ? v : null })],
  ] as const;
  return (
    <SettingsSection
      title={t("后台用量保护", "Background usage caps")}
      status={loading ? <Spinner size="sm" aria-label={t("加载后台用量保护", "Loading usage caps")} /> : undefined}
      action={statusText ? <span className="text-sm tabular-nums text-muted" role="status">{statusText}</span> : undefined}
    >
      {progress && snapshot && progressTrack({
        "aria-label": t("后台用量进度", "Background usage progress"), value: progress.pct,
        color: snapshot.capped ? "danger" : progress.pct >= 80 ? "warning" : "accent",
      })}
      {snapshot && (
        <SettingsList label={t("后台用量保护", "Background usage caps")}>
          <SwitchRow
            label={t("启用后台额度上限", "Enable background usage caps")}
            labelAction={(
              <HelpTip
                inSwitch label={t("后台用量保护说明", "About background usage caps")}
                text={t(
                  "仅限制云端模型的无人值守后台消耗；本机免费模型、前台手动对话与安防告警始终不受影响。设为 0 表示不限制该项。",
                  "Caps unattended cloud model usage only. Local models, foreground chats, and Home Assistant security alerts are never blocked. Set 0 for no limit.",
                )}
              />
            )}
            isSelected={snapshot.config.enabled} isReadOnly={saveAction.busy}
            onChange={(enabled) => void saveAction.run({ enabled })}
          />
          {snapshot.config.enabled && (
            <>
              <SelectField
                label={t("达上限后暂停范围", "Pause scope")} layout="settings" choice variant="secondary"
                value={snapshot.config.scope} options={scopeOptions} isDisabled={saveAction.busy}
                onChange={(scope) => void saveAction.run({ scope })}
              />
              {limitFields.map(([key, label, max, step, unit, toPatch]) => (
                <SettingsNumberField
                  key={key} label={label} value={drafts[key]} minValue={0} maxValue={max} step={step} unit={unit}
                  isPending={saveAction.busy} onChange={(v) => setDrafts((p) => ({ ...p, [key]: v }))}
                  onCommit={(v) => saveAction.run(toPatch(v))}
                />
              ))}
            </>
          )}
        </SettingsList>
      )}
      {error && (
        <StatusAlert status="danger" className="rounded-2xl p-3" action={actionBtn(t("重试", "Retry"), () => void reload())}>
          {error}
        </StatusAlert>
      )}
    </SettingsSection>
  );
}
