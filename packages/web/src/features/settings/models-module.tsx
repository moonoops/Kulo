import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Chip, Spinner, Table } from "@heroui/react";
import {
  isConversationModel, isKuloMainBrainProvider, supportsKeylessLocalModel,
  type CustomModelConfig, type CustomProviderApi,
  type CustomProviderConfig, type EnvNodeDescriptor, type KuloSettingsView, type OAuthSessionView,
  type ProviderModelItem, type ThinkingEffort,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, kuloRest, providerCatalog } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { formatRedactedError, generateClientId, useAbortableResource, useDirtyEffect, useKeyedAction, useSettingsBlockDraft } from "../../lib/async-hooks";
import { ApiProviderModal, type ApiProviderModalState, type ApiProviderSavePayload } from "./api-provider-modal";
import { backgroundModelApi } from "./subconscious-model";
import { ExternalClientsModule } from "./external-agents-list";
import { ActionMenu } from "./model-selection-fields";
import { OAuthSubscriptionModal } from "./oauth-modal";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import {
  MAINSTREAM_PRESETS, SUBSCRIPTION_PROVIDERS, buildProviderModelGroups, hasSubscriptionPresets,
  clampModelEffort, countConfiguredModelsForProvider, selectedDefaultProvider, shortApiLabel, subscriptionLabel, subscriptionSubtitle, suggestConnectionName,
} from "./settings-helpers";
import { SettingsSection } from "./settings-layout";
import { actionBtn, TableCols, td } from "./settings-shared-utils";
import { useProviderCatalog } from "./use-provider-catalog";

export interface ProviderConnectionItem {
  id: string; name: string; protocol: string; modelCount: number; presetOnly?: boolean; catalogUnavailable?: boolean; authenticated: boolean | null;
  action: "编辑" | "刷新"; disabled: boolean; pending?: boolean; onEdit: () => void; onDelete: () => void; onReauthorize?: () => void;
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
            {td("meta tabular-nums", item.catalogUnavailable && !item.modelCount
              ? t("获取失败", "Load failed") : item.presetOnly
              ? t(`${item.modelCount} 个预置模型`, `${item.modelCount} preset ${item.modelCount === 1 ? "model" : "models"}`)
              : t(`${item.modelCount} 个模型`, `${item.modelCount} ${item.modelCount === 1 ? "model" : "models"}`))}
            {td("meta", item.authenticated === null
              ? <span aria-label={t("认证状态尚未读取", "Authentication status unavailable")}>—</span>
              : <Chip size="sm" variant="soft" color={item.authenticated ? "success" : "default"}>{item.authenticated ? t("已认证", "Authenticated") : t("未认证", "Not authenticated")}</Chip>)}
            {td("actions", (
              <div className="kulo-settings-table-action-group">
                {actionBtn(t(item.action, actionEn), item.onEdit, { ariaLabel: t(`${item.action}${item.name}`, `${actionEn} ${item.name}`), isDisabled: dis, isPending: item.pending })}
                {item.onReauthorize && actionBtn(t("重新授权", "Sign in again"), item.onReauthorize, { ariaLabel: t(`重新授权${item.name}`, `Sign in to ${item.name} again`), isDisabled: dis })}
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
type OAuthModalState = {
  open: boolean; initialProviderId: string; starting: boolean; session: OAuthSessionView | null; error?: string;
  reauthorize?: { id: string; name: string };
};

export function reconcileDefault(current: KuloSettingsView["blocks"]["model"]["value"], target: string, models: readonly CustomModelConfig[]) {
  const { defaultModel: curModel, thinkingLevel: curThinking } = current;
  const curProv = selectedDefaultProvider(current);
  let defaultProvider = curProv;
  let defaultModel = curModel;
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

export function ModelsModule({
  settings, envs, connected = true, onSettingsUpdated, onDirtyChange, entryIntent, onIntentHandled,
}: {
  envs?: EnvNodeDescriptor[];
  settings: KuloSettingsView; connected?: boolean;
  onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
  entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
}) {
  const { t } = useI18n();
  const modelBlock = settings.blocks.model, mv = modelBlock.value;
  const { providers, presets: livePresets, loading: loadingProviders, error: catalogError, refresh: loadProviders } = useProviderCatalog(settings);
  const activePresets = livePresets?.length ? livePresets : MAINSTREAM_PRESETS, firstPreset = activePresets[0] ?? MAINSTREAM_PRESETS[0]!;

  const modelDraft = useSettingsBlockDraft({
    block: "model", serverRevision: modelBlock.revision, serverValue: mv, onSettingsUpdated, fallbackError: t("保存失败", "Save failed"),
  });
  const op = useKeyedAction(t("保存失败", "Save failed"));
  const [modalError, setModalError] = useState<string>();
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const deletionCheck = useAbortableResource(async (signal) => {
    try {
      return { target: deleteConfirm, status: (await backgroundModelApi.get(signal)).backgroundModel };
    } catch (error) {
      if (error instanceof KuloApiError && [404, 405].includes(error.status)) return { target: deleteConfirm, status: null };
      throw error;
    }
  }, [deleteConfirm], { enabled: !!deleteConfirm && connected, keepPreviousOnReload: false });
  const checked = deletionCheck.data?.target === deleteConfirm ? deletionCheck.data : null;
  const bgStatus = checked?.status;
  const [oauthModal, setOauthModal] = useState<OAuthModalState | null>(null);
  const [providerModal, setProviderModal] = useState<ApiProviderModalState | null>(null);
  const seqRef = useRef(0);

  const patchOauth = (patch: Partial<OAuthModalState>) => setOauthModal((p) => (p ? { ...p, ...patch } : null));
  const closeModal = () => setProviderModal((p) => (p ? { ...p, open: false } : null));
  useDirtyEffect(Boolean(providerModal?.open || oauthModal?.open), onDirtyChange);

  const defaultProvider = selectedDefaultProvider(mv), customProviders = mv.customProviders ?? [];
  const providerById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const providerGroups = useMemo(() => buildProviderModelGroups(mv, providers), [mv, providers, t]);
  const subscriptions = providers.filter((p) => p.builtin && !p.isGateway && p.authType === "oauth")
    .map((provider) => ({ provider, providerId: provider.oauthProviderId ?? provider.id, name: subscriptionLabel(provider) }));
  const gwName = mv.gatewayName?.trim() || t("默认兼容网关", "Default compatible gateway");
  const apiNames = [...(mv.gatewayDisabled ? [] : [gwName]), ...customProviders.map((c) => c.name)];

  const buildPayload = (patch: Record<string, unknown>) => {
    const { gatewayDisabled, mainBrain, ...rest } = mv;
    return { ...rest, ...(mainBrain && isKuloMainBrainProvider(mainBrain.provider) && { mainBrain }), defaultProvider, contextWindow: mv.contextWindow ?? 256_000, customProviders, ...(gatewayDisabled ? { gatewayDisabled: true } : {}), ...patch };
  };
  const persistModelBlock = async (patch: Record<string, unknown>) => {
    modelDraft.setError(null);
    return (await modelDraft.saveDraft(buildPayload(patch) as typeof mv, modelBlock.revision)) ?? null;
  };

  const openModal = (init: Partial<Omit<ApiProviderModalState, "open" | "openSeq">> & Pick<ApiProviderModalState, "mode" | "name" | "api">) => {
    setModalError(undefined);
    setProviderModal({ providerKind: "preset", presetId: firstPreset.id, baseUrl: "", hasSavedKey: false, initialModels: [], ...init, open: true, openSeq: ++seqRef.current });
  };
  const openCreate = () => openModal({ mode: "create", name: suggestConnectionName(firstPreset.name, apiNames), api: firstPreset.api, baseUrl: firstPreset.baseUrl });
  const openAddSub = () => setOauthModal({
    open: true, initialProviderId: SUBSCRIPTION_PROVIDERS[0]!.id, starting: false, session: null,
  });

  useEffect(() => {
    if (!entryIntent || entryIntent.module !== "models") return;
    if (entryIntent.intent === "add-api") {
      openCreate();
    } else if (entryIntent.intent === "add-oauth") {
      openAddSub();
    } else return;
    onIntentHandled?.(entryIntent.id);
  }, [entryIntent?.id, onIntentHandled]);

  const handleSaveProvider = async (draft: ApiProviderSavePayload) => {
    if (!providerModal?.open || modelDraft.saving) return;
    setModalError(undefined);
    await op.run("save-provider", async () => {
      let targetId = providerModal.editingProviderId;
      const rec = (id: string) => draft.modelsChanged ? reconcileDefault(mv, id, draft.models) : {};
      let patch: Record<string, unknown>;
      if (providerModal.mode === "subscription" && targetId) {
        if (draft.name !== providerModal.name) await kuloRest.renameProvider(targetId, draft.name);
        if (!draft.modelsChanged) return closeModal();
        patch = { subscriptionModels: { ...mv.subscriptionModels, [targetId]: draft.models }, ...rec(targetId) };
      } else if (providerModal.mode === "gateway") {
        patch = {
          baseUrl: draft.baseUrl, apiMode: draft.api, vertexProject: draft.vertexProject ?? "", vertexLocation: draft.vertexLocation ?? "",
          gatewayName: draft.name, gatewayModels: draft.models, gatewayDisabled: false, ...rec("kulo-gateway"), ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
        };
      } else {
        if (!targetId || providerModal.mode === "create") {
          // Reusing a deleted connection's name must not rebind its Agents or usage.
          targetId = generateClientId("api");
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
    if (!deleteConfirm || !connected || !checked) return;
    const target = deleteConfirm, pid = target.kind === "gateway" ? "kulo-gateway" : target.id;
    setDeleteConfirm(null);
    const clearDef = defaultProvider === pid ? { defaultProvider: "", defaultModel: "" } : {};
    const resetBg = async () => {
      if (bgStatus?.mode === "kulo-provider" && bgStatus.providerId === pid) {
        await backgroundModelApi.configure({ mode: "off", onlyIfProviderId: pid, expectedRevision: bgStatus.revision });
      }
    };
    if (target.kind === "oauth") {
      modelDraft.setError(null);
      await op.run(`oauth:${pid}`, async () => {
        const { [pid]: removed, ...subscriptionModels } = mv.subscriptionModels ?? {};
        if ((removed || defaultProvider === pid) && !(await persistModelBlock({ ...clearDef, subscriptionModels }))) return;
        await resetBg();
        await kuloRest.logoutProvider(pid);
      }, { keepError: true, onError: (_m, err) => modelDraft.setError(formatRedactedError(err, t("删除订阅接入失败", "Failed to remove subscription"))) });
      return;
    }
    try {
      const removePatch = target.kind === "gateway" ? { gatewayDisabled: true, clearApiKey: true } : { customProviders: customProviders.filter((c) => c.id !== pid) };
      if (!(await persistModelBlock({ ...removePatch, ...clearDef }))) return;
      await resetBg();
      await kuloRest.logoutProvider(pid);
    } catch (error) {
      modelDraft.setError(formatRedactedError(error, t("未能完成连接清理", "Connection cleanup did not finish")));
    }
  };

  const handleStartOAuth = async (providerId: string, name: string) => {
    const reauthorize = oauthModal?.reauthorize;
    const pid = reauthorize?.id ?? providerId;
    patchOauth({ starting: true, error: undefined });
    await op.run(`oauth:${pid}`, async () => {
      const { session } = await kuloRest.startProviderOAuth(pid, reauthorize ? undefined : { create: true, name });
      patchOauth({ starting: false, session, error: undefined });
    }, {
      keepError: true,
      onError: (_m, err) => {
        patchOauth({ starting: false, error: formatRedactedError(err, t(`无法启动 ${name} OAuth 登录`, `Unable to start ${name} OAuth sign-in`)) });
      },
    });
  };

  const handleRefreshProvider = async (pid: string, signal: AbortSignal): Promise<ProviderModelItem[]> => {
    try { return (await kuloRest.refreshProviderModels(pid, { signal })).provider.models; }
    catch (err) {
      void loadProviders();
      throw err;
    }
  };

  const handleOAuthDone = async () => {
    const pid = oauthModal?.session?.providerId;
    await loadProviders();
    if (!pid || oauthModal?.reauthorize || mv.mainBrain || mv.defaultModel.trim()) return;
    const { providers: fresh, error } = providerCatalog.getSnapshot();
    if (error || fresh.find(p => p.id === pid)?.modelCatalogSource === "preset") return;
    const first = buildProviderModelGroups(mv, fresh).find((g) => g.providerId === pid)?.models[0];
    if (first) await persistModelBlock({ defaultProvider: pid, defaultModel: first.id, thinkingLevel: clampModelEffort(mv.thinkingLevel, first) });
  };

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

  const subConns: ProviderConnectionItem[] = subscriptions.map(({ provider: p, providerId, name }) => ({
    id: p.id, name, protocol: subscriptionSubtitle(p, name),
    modelCount: providerGroups.find((g) => g.providerId === p.id)?.models.length ?? 0,
    presetOnly: hasSubscriptionPresets(p) && p.models.length > 0 && !p.configuredModels?.length,
    catalogUnavailable: p.authenticated && p.supportsModelDiscovery && p.modelCatalogSource !== "remote",
    authenticated: p.authenticated, action: "编辑", disabled: authBusy || mutating,
    onEdit: () => {
      const configured = p.configuredModels ?? (p.modelCatalogSource === "configured" ? p.models : []);
      const init: CustomModelConfig[] = [...(mv.subscriptionModels?.[p.id] ?? configured.map((m) => ({ ...m })))];
      if (defaultProvider === p.id && mv.defaultModel && !init.some((m) => m.id === mv.defaultModel)) {
        init.push({ ...p.models.find((m) => m.id === mv.defaultModel), id: mv.defaultModel });
      }
      openModal({
        mode: "subscription", editingProviderId: p.id, presetId: providerId, name,
        supportsModelDiscovery: p.authenticated ? p.supportsModelDiscovery : undefined,
        subscriptionCatalog: hasSubscriptionPresets(p) || (p.authenticated && p.modelCatalogSource === "remote") ? p.models : undefined,
        api: (p.models[0]?.api as CustomProviderApi | undefined) ?? "openai-responses", initialModels: init,
      });
    },
    onReauthorize: () => setOauthModal({
      open: true, initialProviderId: providerId, starting: false, session: null, reauthorize: { id: p.id, name },
    }),
    onDelete: () => setDeleteConfirm({ kind: "oauth", id: p.id, label: name }),
  }));

  const isOauthDel = deleteConfirm?.kind === "oauth", delLbl = deleteConfirm?.label ?? "";
  const bgSuffix = deleteConfirm && bgStatus?.mode === "kulo-provider"
    && bgStatus.providerId === (deleteConfirm.kind === "gateway" ? "kulo-gateway" : deleteConfirm.id)
    ? t(" 删除后需要为潜意识模型重新选择连接。", " Choose another connection for the subconscious model after removal.") : "";
  const showInlineError = !providerModal?.open && !oauthModal?.open;
  const connError = showInlineError && (modelDraft.error || catalogError);

  return (
    <div className="kulo-settings-stack">
      <SettingsSection
        title={t("API & 订阅", "API & subscriptions")}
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
        {connError && (
          <StatusAlert status="danger" action={!modelDraft.error ? actionBtn(t("重试", "Retry"), () => void loadProviders()) : undefined}>
            {typeof connError === "string" ? connError : (connError instanceof Error ? connError.message : t("加载模型连接失败", "Failed to load model connections"))}
          </StatusAlert>
        )}
        <div className="flex min-w-0 flex-col gap-4">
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
      <ExternalClientsModule connected={connected} settings={settings} envs={envs} onSettingsUpdated={onSettingsUpdated} />
      <ApiProviderModal
        state={providerModal} saving={mutating} externalError={modalError} presets={activePresets}
        connectionNames={providerModal?.mode === "subscription"
          ? subscriptions.filter((s) => s.providerId === providerModal.presetId && s.provider.id !== providerModal.editingProviderId).map((s) => s.name)
          : apiNames}
        onClose={() => {
          setModalError(undefined);
          closeModal();
        }}
        onSave={handleSaveProvider} onDiscoverSubscription={handleRefreshProvider}
      />
      <OAuthSubscriptionModal
        open={Boolean(oauthModal?.open)} initialProviderId={oauthModal?.initialProviderId ?? SUBSCRIPTION_PROVIDERS[0]!.id}
        session={oauthModal?.session ?? null} starting={Boolean(oauthModal?.starting)} externalError={oauthModal?.error}
        subscriptions={subscriptions} reauthorizeName={oauthModal?.reauthorize?.name}
        onClearError={() => patchOauth({ error: undefined })} onStart={handleStartOAuth}
        onUpdate={(session) => setOauthModal((p) => p?.session?.status === "pending" && p.session.sessionId === session.sessionId ? { ...p, session } : p)}
        onResetSession={() => patchOauth({ session: null, error: undefined })}
        onCompleted={() => void handleOAuthDone()} onRefresh={loadProviders} onClose={() => setOauthModal(null)}
      />
      <ConfirmDialog
        open={Boolean(deleteConfirm)}
        title={isOauthDel ? t(`移除订阅接入「${delLbl}」？`, `Remove subscription “${delLbl}”?`) : t(`删除 API 接入「${delLbl}」？`, `Delete API connection “${delLbl}”?`)}
        description={deleteConfirm ? <div className="flex flex-col gap-3"><p className="m-0">{`${isOauthDel
          ? t(`将清除本地保存的「${delLbl}」OAuth 登录凭据。`, `This will clear the locally saved OAuth credentials for “${delLbl}”.`)
          : t(`将移除「${delLbl}」及其已保存的 API 密钥配置；此操作不可恢复。`, `This will remove “${delLbl}” and its saved API key. This cannot be undone.`)}${bgSuffix}`}</p>
          {deletionCheck.error && <StatusAlert status="danger">{deletionCheck.error}</StatusAlert>}
        </div> : undefined}
        isConfirmDisabled={!connected || deletionCheck.loading || !checked}
        confirmLabel={t("确认删除", "Confirm removal")} status="danger" isPending={modelDraft.saving || authBusy}
        onCancel={() => setDeleteConfirm(null)} onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
