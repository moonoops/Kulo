import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, NumberField, Table } from "@heroui/react";
import {
  isConversationModel, type CustomModelConfig, type CustomProviderApi, type ModelConfigurationApi,
  type ModelConfigurationDraft, type ModelConfigurationSaveResult, type ModelConfigurationWorkspace,
} from "@kulo/protocol";
import { FormField, SecretField, SelectField, SettingsTable } from "../../components/ui-primitives";
import { KuloApiError, rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId, useKeyedAction } from "../../lib/async-hooks";
import { enrichManualModelMetadata, nativeSearchAvailable, toggleListItem } from "./api-model-list";
import { ActionCard, TabStrip } from "./model-selection-fields";
import { CUSTOM_API_OPTIONS, MODALITIES, getModelThinkingLevels, isOfficialPresetOrigin } from "./settings-helpers";
import { actionBtn, Note, statusChip, TableCols, td } from "./settings-shared-utils";

const MC_PATH = "/api/settings/model-configuration";
export const modelConfigurationApi: ModelConfigurationApi = {
  workspace: (clientId, signal) => rest.get(`${MC_PATH}?clientId=${encodeURIComponent(clientId)}`, { signal }),
  prepare: (body) => rest.post(`${MC_PATH}/prepare`, body),
  update: (body) => rest.put(`${MC_PATH}/draft`, body),
  credential: (body) => rest.post(`${MC_PATH}/credential`, body),
  discover: (body) => rest.post(`${MC_PATH}/discover`, body),
  test: (body, signal) => rest.post(`${MC_PATH}/test`, body, { signal }),
  save: (body) => rest.post(`${MC_PATH}/save`, body),
  discard: async (body) => { await rest.del(`${MC_PATH}/draft`, body); },
};

export interface ModelConfigurationCardProps {
  api?: ModelConfigurationApi; clientId: string; connected: boolean; disabled?: boolean;
  hasDefaultModel?: boolean; onChanged?: () => void; onClose?: () => void;
  initialAction?: "connect" | "calibrate" | "diagnose"; refreshKey?: string | number;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const KEEP_DEFAULT = "__keep_default__", SAFE_ID = /^[A-Za-z0-9._:-]{1,180}$/;
type SaveEnvelope = Parameters<ModelConfigurationApi["save"]>[0];
const receiptKey = (id: string) => `kulo:model-configuration-save:${id}`;
const draftList = (ws?: ModelConfigurationWorkspace) => (ws?.drafts?.length ? ws.drafts : ws?.draft ? [ws.draft] : []);
const draftCore = (d: ModelConfigurationDraft) => ({ provider: d.provider, selectedModelIds: d.selectedModelIds, defaultModelId: d.defaultModelId });

export function modelCredentialScope(draft: Pick<ModelConfigurationDraft, "id" | "provider">): string | undefined {
  try {
    const u = new URL(draft.provider.baseUrl);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password ? `${draft.id}:${u.origin}` : undefined;
  } catch { return undefined; }
}
export const canUseModelCredential = (scope: string | undefined, draft: Pick<ModelConfigurationDraft, "id" | "provider">): boolean =>
  Boolean(scope && scope === modelCredentialScope(draft));

function withStorage<T>(fn: (s: Storage) => T, ignore: string[]): T | undefined {
  if (typeof sessionStorage === "undefined") return undefined;
  try { return fn(sessionStorage); }
  catch (e) {
    if (e instanceof DOMException && ignore.includes(e.name)) return undefined;
    throw e;
  }
}

export function readModelSaveEnvelope(clientId: string): SaveEnvelope | undefined {
  const raw = withStorage((s) => s.getItem(receiptKey(clientId)), ["SecurityError"]);
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as SaveEnvelope;
    const okDraft = v?.draftId === undefined || (typeof v.draftId === "string" && SAFE_ID.test(v.draftId));
    return v?.clientId === clientId && okDraft && Number.isSafeInteger(v.expectedRevision) && v.expectedRevision > 0
      && typeof v.commandId === "string" && SAFE_ID.test(v.commandId) ? v : undefined;
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
}
const storeSaveEnvelope = (clientId: string, value?: SaveEnvelope) =>
  withStorage((s) => (value ? s.setItem(receiptKey(clientId), JSON.stringify(value)) : s.removeItem(receiptKey(clientId))), ["SecurityError", "QuotaExceededError"]);

export function ModelConfigurationCard(props: ModelConfigurationCardProps) {
  return <OwnedModelConfigurationCard key={`${props.clientId}:${props.initialAction ?? "connect"}`} {...props} />;
}

interface CardState {
  workspace?: ModelConfigurationWorkspace; drafts: ModelConfigurationDraft[]; draft?: ModelConfigurationDraft;
  saved?: ModelConfigurationSaveResult; remoteChanged: boolean; saveUnconfirmed: boolean;
  selectedProvider: string; apiKey: string; query: string; manualId: string;
}

function OwnedModelConfigurationCard({
  api = modelConfigurationApi, clientId, connected, disabled = false, hasDefaultModel = true,
  onChanged, onClose, initialAction = "connect", refreshKey,
}: ModelConfigurationCardProps) {
  const { t } = useI18n();
  const [st, setSt] = useState<CardState>(() => ({
    drafts: [], remoteChanged: false, saveUnconfirmed: Boolean(readModelSaveEnvelope(clientId)),
    selectedProvider: "", apiKey: "", query: "", manualId: "",
  }));
  const act = useKeyedAction(t("模型操作失败，请重试。", "Model action failed. Please retry."));
  const r = useRef({
    loaded: false, clean: undefined as ModelConfigurationDraft | undefined, latest: st.draft,
    req: undefined as AbortController | undefined, pendingSave: readModelSaveEnvelope(clientId),
    credScope: undefined as string | undefined, credVal: "",
  }).current;
  r.latest = st.draft;
  r.credVal = st.apiKey;

  const { workspace, drafts, draft, saved, remoteChanged, saveUnconfirmed } = st;
  const patchSt = (p: Partial<CardState> | ((c: CardState) => CardState)) => setSt((c) => (typeof p === "function" ? p(c) : { ...c, ...p }));
  const setDraft = (next: ModelConfigurationDraft | undefined | ((cur?: ModelConfigurationDraft) => ModelConfigurationDraft | undefined)) =>
    patchSt((c) => ({ ...c, draft: typeof next === "function" ? next(c.draft) : next }));
  const setPendingSave = (env?: SaveEnvelope) => {
    r.pendingSave = env;
    storeSaveEnvelope(clientId, env);
    if (act.mounted.current) patchSt({ saveUnconfirmed: Boolean(env) });
  };
  const dirty = Boolean(draft && r.clean && !same(draftCore(draft), draftCore(r.clean)));
  const actionBlocked = disabled || !connected || Boolean(act.busy), blocked = actionBlocked || saveUnconfirmed;
  const clearCred = () => {
    r.credScope = undefined;
    r.credVal = "";
    patchSt({ apiKey: "" });
  };
  const revOf = (d: ModelConfigurationDraft) => ({ clientId, draftId: d.id, expectedRevision: d.revision });
  const credChangedMsg = t("接口或草稿已变化，请重新提供 API Key。", "The endpoint or draft changed. Provide the API key again.");

  const install = (next: ModelConfigurationDraft | undefined, list?: ModelConfigurationDraft[], extra?: Partial<CardState>) => {
    if (r.credVal && (!next || !canUseModelCredential(r.credScope, next))) {
      clearCred();
      act.setError(credChangedMsg);
    }
    r.clean = next;
    patchSt((c) => ({
      ...c, draft: next, remoteChanged: false, ...extra,
      drafts: list ?? (next ? (c.drafts.some((i) => i.id === next.id) ? c.drafts.map((i) => (i.id === next.id ? next : i)) : [next, ...c.drafts]) : c.drafts),
    }));
  };

  const applyWorkspace = (next: ModelConfigurationWorkspace, force = false) => {
    const list = draftList(next);
    if (!force && (r.pendingSave || act.lockRef.current)) {
      if (r.pendingSave) r.loaded = true;
      return patchSt({ workspace: next, drafts: list });
    }
    const local = r.latest, target = (local?.id ? list.find((i) => i.id === local.id) : undefined) ?? list[0];
    if (!force && local && r.clean && target?.id === local.id && !same(local, r.clean) && target.revision !== r.clean.revision) {
      return patchSt({ workspace: next, drafts: list, remoteChanged: true });
    }
    if (force || !local || !target || target.id !== local.id || target.revision !== local.revision) install(target, list, { workspace: next });
    else patchSt({ workspace: next, drafts: list });
    r.loaded = true;
  };

  useEffect(() => () => r.req?.abort(), [r]);
  useEffect(() => {
    if (!connected || !clientId) return;
    const ctrl = new AbortController();
    void api.workspace(clientId, ctrl.signal)
      .then((next) => { if (act.mounted.current && !ctrl.signal.aborted) applyWorkspace(next); })
      .catch((e) => { if (!ctrl.signal.aborted && act.mounted.current) act.setError(formatRedactedError(e, t("模型操作失败，请重试。", "Model action failed. Please retry."))); });
    return () => ctrl.abort();
  }, [api, clientId, connected, refreshKey]);

  const run = (action: string, work: () => Promise<void>) => {
    if (!connected || disabled) return;
    r.req = undefined;
    void act.run(action, work, {
      onError: (msg, e) => { if (!(e instanceof Error && e.name === "AbortError")) act.setError(msg); },
      onFinally: () => { if (act.mounted.current) onChanged?.(); },
    });
  };

  const sync = async (): Promise<ModelConfigurationDraft> => {
    if (!draft) throw new Error(t("模型草稿尚未载入。", "Model draft has not loaded."));
    let next = dirty ? await api.update({ ...revOf(draft), ...draftCore(draft) }) : draft;
    if (st.apiKey.trim()) {
      if (!canUseModelCredential(r.credScope, next)) {
        clearCred();
        throw new Error(credChangedMsg);
      }
      next = await api.credential({ ...revOf(next), apiKey: st.apiKey.trim() });
      if (act.mounted.current) clearCred();
    }
    if (act.mounted.current) install(next);
    return next;
  };

  const prepare = () => run("prepare", async () => {
    const next = await api.prepare({ clientId, ...(initialAction !== "connect" && st.selectedProvider ? { providerId: st.selectedProvider } : {}) });
    if (act.mounted.current) install(next, undefined, { saved: undefined });
  });

  useEffect(() => {
    if (r.loaded && !draft && !saved && !saveUnconfirmed && initialAction === "connect" && connected && !disabled && !act.lockRef.current) prepare();
  }, [workspace, draft, saved, saveUnconfirmed, initialAction, connected, disabled]);

  const patchProv = (patch: Partial<ModelConfigurationDraft["provider"]>) =>
    setDraft((cur) => (cur ? { ...cur, provider: { ...cur.provider, ...patch } } : cur));
  const updateModel = (id: string, patch: Partial<CustomModelConfig>) =>
    setDraft((cur) => (cur ? { ...cur, provider: { ...cur.provider, models: cur.provider.models.map((m) => (m.id === id ? { ...m, ...patch } : m)) } } : cur));

  const selectModel = (id: string, selected: boolean) => setDraft((cur) => {
    if (!cur) return cur;
    const nextIds = selected ? [...new Set([...cur.selectedModelIds, id])] : cur.selectedModelIds.filter((i) => i !== id);
    const m = cur.provider.models.find((i) => i.id === id);
    const defaultModelId = !selected && cur.defaultModelId === id ? undefined
      : selected && !hasDefaultModel && !cur.defaultModelId && m && isConversationModel(m) ? id : cur.defaultModelId;
    return { ...cur, selectedModelIds: nextIds, defaultModelId };
  });

  const prov = draft?.provider, selectedIds = new Set(draft?.selectedModelIds ?? []), q = st.query.toLocaleLowerCase().trim();
  const filtered = (prov?.models ?? []).filter((m) => `${m.name ?? ""} ${m.id}`.toLocaleLowerCase().includes(q));
  const canRead = Boolean(prov?.baseUrl.trim());
  const officialSource = Boolean(prov?.preset && isOfficialPresetOrigin(prov.preset, prov.baseUrl, workspace?.presets));
  const searchAvailable = prov ? nativeSearchAvailable(prov.api, { officialSource, presetId: prov.preset }) : false;
  const removeDraft = (id?: string, extra?: Partial<CardState>) => {
    const restDrafts = drafts.filter((i) => i.id !== id);
    install(restDrafts[0], restDrafts, extra);
    return restDrafts;
  };

  const save = () => run("save", async () => {
    let env = r.pendingSave;
    if (!env) {
      env = { ...revOf(await sync()), commandId: generateClientId("model-save") };
      setPendingSave(env);
    }
    let result: ModelConfigurationSaveResult;
    try { result = await api.save(env); }
    catch (e) {
      if (e instanceof KuloApiError && e.status < 500 && e.code !== "model_configuration_save_failed") setPendingSave(undefined);
      throw e;
    }
    setPendingSave(undefined);
    if (!act.mounted.current) return;
    clearCred();
    removeDraft(env.draftId, { saved: result });
  });

  const addManual = () => {
    const id = st.manualId.trim();
    if (!draft || !prov || !id || prov.models.some((m) => m.id === id)) return;
    const init: CustomModelConfig = { id, name: id, modalities: ["text"] }, snap = JSON.stringify(init), targetId = draft.id;
    patchSt({
      manualId: "",
      draft: {
        ...draft, provider: { ...prov, models: [...prov.models, init] }, selectedModelIds: [...draft.selectedModelIds, id],
        ...(!hasDefaultModel && !draft.defaultModelId && isConversationModel(init) ? { defaultModelId: id } : {}),
      },
    });
    enrichManualModelMetadata({
      modelId: id, api: prov.api, providerId: draft.existingProvider ? prov.id : undefined, preset: prov.preset, baseUrl: prov.baseUrl, officialSource,
    }, (enriched) => {
      if (!act.mounted.current) return;
      setDraft((cur) => (cur?.id === targetId
        ? { ...cur, provider: { ...cur.provider, models: cur.provider.models.map((i) => (i.id === id && JSON.stringify(i) === snap ? enriched : i)) } } : cur));
    });
  };

  const cols: ReadonlyArray<readonly [string, string, string, boolean?]> = [
    ["add", t("添加", "Add"), ""], ["model", t("模型", "Model"), "primary", true],
    ["ctx", t("上下文", "Context"), "meta"], ["out", t("最大输出", "Max output"), "meta"],
    ["cap", t("能力与验证", "Capabilities and verification"), ""], ["act", t("操作", "Actions"), "actions"],
  ];
  const title = saved && !draft ? t("模型配置已保存", "Model configuration saved")
    : initialAction === "calibrate" ? t("校准模型配置", "Calibrate model configuration")
      : initialAction === "diagnose" ? t("排查模型调用", "Diagnose model calls") : t("自动接入供应商", "Connect a provider");

  const renderRow = (m: CustomModelConfig) => {
    const patchM = (p: Partial<CustomModelConfig>) => updateModel(m.id, p), mAria = (zh: string, en: string) => t(`${m.id} ${zh}`, `${m.id} ${en}`);
    const cand = draft!.candidates.find((i) => i.model.id === m.id), ver = !dirty ? draft!.verifications.find((i) => i.modelId === m.id) : undefined;
    const thinkingOn = m.reasoning !== false && m.thinkingEnabled !== false, levels = thinkingOn ? getModelThinkingLevels(m, prov!.api) : [];
    const searchOn = m.nativeTools?.webSearch === true, mods = m.modalities ?? ["text"];
    const evidenceText = cand?.evidence === "catalog" ? t("目录参考 · 未验证", "Catalog reference · unverified")
      : cand?.evidence === "configured" ? t("当前配置 · 未验证", "Current configuration · unverified") : t("自定参数 · 未验证", "Custom parameters · unverified");
    const toggle = (active: boolean, label: string, ariaLabel: string, onPress: () => void, off = blocked) =>
      actionBtn(label, onPress, { ariaLabel, ariaPressed: active, variant: active ? "secondary" : "ghost", isDisabled: off });

    return (
      <Table.Row key={m.id} id={m.id}>
        <Table.Cell className="kulo-settings-table-cell">
          <Checkbox variant="primary" aria-label={t(`添加 ${m.id}`, `Add ${m.id}`)} isSelected={selectedIds.has(m.id)} isDisabled={blocked} onChange={(c) => selectModel(m.id, c)}>
            <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content>
          </Checkbox>
        </Table.Cell>
        {td("primary", (
          <div className="kulo-settings-table-stack">
            <span className="kulo-item-title">{m.name ?? m.id}</span>
            <span className="kulo-item-description">{m.id}</span>
            <span className="text-xs text-muted">{evidenceText}</span>
          </div>
        ))}
        {([["contextWindow", mAria("上下文", "context"), m.contextWindow], ["maxTokens", mAria("最大输出", "max output"), m.maxTokens]] as const).map(([f, aria, val]) => (
          <Table.Cell key={f} className="kulo-settings-table-cell kulo-settings-table-meta">
            <NumberField className="kulo-context-field" variant="primary" aria-label={aria} minValue={1} maxValue={10000000} value={val ?? NaN} isDisabled={blocked}
              onChange={(v) => patchM({ [f]: Number.isFinite(v) ? v : undefined })}>
              <NumberField.Group><NumberField.Input /></NumberField.Group>
            </NumberField>
          </Table.Cell>
        ))}
        <Table.Cell className="kulo-settings-table-cell">
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap gap-1">
              {MODALITIES.map(({ value: mod }) => (
                <span key={mod}>{toggle(mods.includes(mod), mod, `${m.id} ${mod}`, () => {
                  const next = toggleListItem(mods, mod);
                  if (next.length) patchM({ modalities: next, vision: next.includes("image") });
                })}</span>
              ))}
            </div>
            {isConversationModel(m) && (
              <div className="flex flex-wrap items-center gap-1">
                {toggle(thinkingOn, thinkingOn ? `${t("思考", "Thinking")} (${levels.map((l) => l.value).join("/")})` : t("思考关", "Thinking off"), mAria("思考", "thinking"),
                  () => patchM(!thinkingOn ? { reasoning: true, thinkingEnabled: true, thinkingLevels: getModelThinkingLevels(m, prov!.api) } : { thinkingEnabled: false }),
                  blocked || (m.thinkingLevelMap?.off === null && thinkingOn))}
                {(searchAvailable || searchOn) && toggle(searchOn, t("搜索", "Search"), mAria("原生搜索", "native web search"),
                  () => patchM({ nativeTools: { ...m.nativeTools, webSearch: !searchOn } }), blocked || (!searchAvailable && !searchOn))}
              </div>
            )}
            {statusChip(ver ? (ver.ok ? t("文本调用通过", "Text call passed") : t("文本调用失败", "Text call failed")) : t("文本尚未测试", "Text not tested"), ver?.ok ? "success" : ver ? "danger" : "default")}
            {ver?.error && <Note tone="danger">{ver.error}</Note>}
          </div>
        </Table.Cell>
        {td("actions", (
          <div className="flex flex-col items-start gap-2">
            {actionBtn(t("测试文本（1 次）", "Test text (1 call)"), () => run(`test:${m.id}`, async () => {
              const cur = await sync();
              r.req = new AbortController();
              const res = await api.test({ ...revOf(cur), modelId: m.id, commandId: generateClientId("model-test") }, r.req.signal);
              if (act.mounted.current) install(res.draft);
            }), { variant: "secondary", ariaLabel: t(`测试 ${m.id} 文本调用一次`, `Test ${m.id} with one text call`), isDisabled: blocked || !selectedIds.has(m.id) || remoteChanged, isPending: act.busy === `test:${m.id}` })}
            {cand?.catalogModel && !same(cand.catalogModel, m) && actionBtn(t("采用目录参数", "Use catalog values"), () => patchM(cand.catalogModel!), {
              ariaLabel: t(`${m.id} 采用目录参考参数`, `Use catalog reference for ${m.id}`), isDisabled: blocked,
            })}
          </div>
        ))}
      </Table.Row>
    );
  };

  return (
    <ActionCard
      title={title} ariaLabel={t("模型自动配置", "Automatic model configuration")}
      footer={
        <>
          {act.busy?.startsWith("test:") && actionBtn(t("取消测试", "Cancel test"), () => r.req?.abort(), { variant: "secondary" })}
          {draft && (
            <Button size="sm" variant="tertiary" isDisabled={blocked} onPress={() => run("discard", async () => {
              const id = draft.id;
              await api.discard(revOf(draft));
              if (!act.mounted.current) return;
              clearCred();
              if (!removeDraft(id).length) onClose?.();
            })}>{t("取消配置", "Cancel configuration")}</Button>
          )}
          {onClose && actionBtn(saved && !draft ? t("完成", "Done") : t("稍后继续", "Continue later"), onClose, { isDisabled: Boolean(act.busy) })}
          {(draft || saveUnconfirmed) && actionBtn(
            saveUnconfirmed ? t("重试确认保存", "Retry save confirmation") : t(`确认保存（${draft?.selectedModelIds.length ?? 0} 个模型）`, `Save configuration (${draft?.selectedModelIds.length ?? 0} models)`),
            save, { variant: "primary", isPending: act.busy === "save", isDisabled: actionBlocked || (!saveUnconfirmed && (!draft?.selectedModelIds.length || !canRead || remoteChanged)) },
          )}
        </>
      }
    >
      {drafts.length > 1 && draft && (
        <TabStrip ariaLabel={t("待保存的模型草稿", "Pending model drafts")} size="sm" selectedKey={draft.id}
          items={drafts.map((i) => ({ id: i.id, label: i.provider.name || i.provider.id }))}
          onChange={(key) => {
            const next = drafts.find((i) => i.id === key);
            if (!blocked && next && next.id !== draft.id) {
              act.setError(undefined);
              clearCred();
              install(next, drafts, { saved: undefined });
            }
          }} />
      )}
      {saved && (
        <div role="status" className="flex flex-col gap-2 text-sm">
          <span>{saved.modelIds.join("、")}</span>
          {saved.defaultModelId && <span>{t("默认模型：", "Default model: ")}{saved.defaultModelId}</span>}
        </div>
      )}
      {!draft && !saved && !saveUnconfirmed && initialAction !== "connect" && (
        <div className="kulo-form-stack">
          <SelectField label={t("选择 API 连接", "Choose an API connection")} variant="primary" value={st.selectedProvider || null} isDisabled={blocked}
            options={(workspace?.providers ?? []).filter((p) => p.authType !== "oauth").map((p) => ({ value: p.id, label: p.name }))}
            onChange={(selectedProvider) => patchSt({ selectedProvider })} />
          {actionBtn(t("读取连接配置", "Read connection configuration"), prepare, { variant: "secondary", isDisabled: blocked || !st.selectedProvider, isPending: act.busy === "prepare" })}
        </div>
      )}
      {draft && prov && (
        <>
          <div className="kulo-form-stack">
            {!draft.existingProvider && Boolean(workspace?.presets?.length) && (
              <SelectField label={t("供应商", "Provider")} variant="primary" value={prov.preset ?? "custom"} isDisabled={blocked}
                options={[{ value: "custom", label: t("自定义接口", "Custom endpoint") }, ...(workspace?.presets ?? []).map((p) => ({ value: p.id, label: p.name }))]}
                onChange={(key) => {
                  const preset = workspace?.presets?.find((i) => i.id === key);
                  clearCred();
                  setDraft({
                    ...draft, hasCredential: false, selectedModelIds: [], defaultModelId: undefined, candidates: [], verifications: [],
                    provider: { ...prov, preset: preset?.id, ...(preset ? { name: preset.name, api: preset.api, baseUrl: preset.baseUrl } : {}), models: [] },
                  });
                }} />
            )}
            <FormField variant="primary" label={t("供应商名称", "Provider name")} value={prov.name} isDisabled={blocked} onChange={(name) => patchProv({ name })} />
            <FormField variant="primary" label={t("接口地址", "API URL")} type="url" placeholder="https://" value={prov.baseUrl} isDisabled={blocked} onChange={(baseUrl) => {
              patchProv({ baseUrl });
              clearCred();
            }} />
            <SelectField label={t("接口协议", "API protocol")} variant="primary" value={prov.api} options={CUSTOM_API_OPTIONS} isDisabled={blocked} onChange={(nextApi) => patchProv({ api: nextApi as CustomProviderApi })} />
            <SecretField label="API Key" variant="primary" value={st.apiKey} hasSaved={draft.hasCredential} autoComplete="new-password"
              savedPlaceholder={t("已提供，留空保留", "Provided; leave blank to keep")} placeholder={t("通过保密输入提供", "Enter securely")}
              isDisabled={blocked || !modelCredentialScope(draft)}
              onChange={(apiKey) => {
                r.credScope = modelCredentialScope(draft);
                r.credVal = apiKey;
                patchSt({ apiKey });
              }} />
            {prov.api === "google-vertex" && (
              <>
                <FormField variant="primary" label="Project ID" code value={prov.vertexProject ?? ""} isDisabled={blocked} onChange={(vertexProject) => patchProv({ vertexProject })} />
                <FormField variant="primary" label={t("区域", "Region")} code value={prov.vertexLocation ?? "global"} isDisabled={blocked} onChange={(vertexLocation) => patchProv({ vertexLocation })} />
              </>
            )}
            {actionBtn(t("读取模型并生成配置", "Read models and prepare configuration"), () => run("discover", async () => {
              const next = await api.discover(revOf(await sync()));
              if (act.mounted.current) install(next);
            }), { variant: "secondary", isDisabled: blocked || !canRead || remoteChanged, isPending: act.busy === "discover" })}
          </div>
          {prov.models.length > 0 && (
            <>
              <FormField layout="context" variant="primary" ariaLabel={t("搜索模型", "Search models")} type="search" placeholder={t("搜索模型", "Search models")} value={st.query} onChange={(query) => patchSt({ query })} isDisabled={blocked} />
              <SettingsTable ariaLabel={t("选择并校准模型", "Select and calibrate models")} wide columns={<TableCols cols={cols} />}>{filtered.map(renderRow)}</SettingsTable>
              <SelectField label={t("默认模型", "Default model")} variant="primary" value={draft.defaultModelId ?? KEEP_DEFAULT} isDisabled={blocked}
                options={[{ value: KEEP_DEFAULT, label: t("保留当前默认模型", "Keep current default model") }, ...prov.models.filter((m) => selectedIds.has(m.id) && isConversationModel(m)).map((m) => ({ value: m.id, label: m.name ?? m.id }))]}
                onChange={(val) => setDraft({ ...draft, defaultModelId: val === KEEP_DEFAULT ? undefined : val })} />
            </>
          )}
          <div className="kulo-field-action-row">
            <FormField variant="primary" flex label={t("补充模型 ID", "Add a model ID")} spellCheck={false} value={st.manualId} onChange={(manualId) => patchSt({ manualId })} isDisabled={blocked} />
            <Button className="self-end" size="sm" variant="secondary" onPress={addManual} isDisabled={blocked || !st.manualId.trim() || prov.models.some((m) => m.id === st.manualId.trim())}>{t("添加", "Add")}</Button>
          </div>
        </>
      )}
      {remoteChanged && (
        <div role="alert" className="flex flex-col gap-2 text-xs text-warning">
          <span>{t("配置草稿已在其他操作中更新。", "This draft was updated by another action.")}</span>
          {actionBtn(t("载入最新草稿", "Load latest draft"), () => run("reload", async () => {
            const next = await api.workspace(clientId);
            if (act.mounted.current) applyWorkspace(next, true);
          }), { variant: "secondary", isDisabled: blocked })}
        </div>
      )}
      {act.error && <Note tone="danger" alert>{act.error}</Note>}
      {saveUnconfirmed && act.busy !== "save" && <Note>{t("保存结果尚未确认，请重试确认同一次保存。", "The save result is unconfirmed. Retry the same save.")}</Note>}
    </ActionCard>
  );
}
