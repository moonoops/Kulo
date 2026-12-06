import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Checkbox, Chip, Input, Label, NumberField, Table, TextField } from "@heroui/react";
import {
  isConversationModel, type CustomModelConfig, type CustomProviderApi, type ModelConfigurationApi,
  type ModelConfigurationDraft, type ModelConfigurationSaveResult, type ModelConfigurationWorkspace,
} from "@kulo/protocol";
import { SecretField, SelectField, SettingsTable } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId } from "../../lib/async-hooks";
import { enrichManualModelMetadata, nativeSearchAvailable, toggleListItem } from "./api-model-list";
import { modelConfigurationApi } from "./model-configuration-api";
import { ActionCard, FieldInput, TabStrip } from "./model-selection-fields";
import { CUSTOM_API_OPTIONS, MODALITIES, getModelThinkingLevels, isOfficialPresetOrigin } from "./settings-helpers";

export interface ModelConfigurationCardProps {
  api?: ModelConfigurationApi; clientId: string; connected: boolean; disabled?: boolean;
  hasDefaultModel?: boolean; onChanged?: () => void; onClose?: () => void;
  initialAction?: "connect" | "calibrate" | "diagnose"; refreshKey?: string | number;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const KEEP_DEFAULT = "__keep_default__";
const SAFE_ID = /^[A-Za-z0-9._:-]{1,180}$/;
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
  catch (e) { if (e instanceof DOMException && ignore.includes(e.name)) return undefined; throw e; }
}

export function readModelSaveEnvelope(clientId: string): SaveEnvelope | undefined {
  const raw = withStorage((s) => s.getItem(receiptKey(clientId)), ["SecurityError"]);
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as SaveEnvelope;
    const okDraft = v?.draftId === undefined || (typeof v.draftId === "string" && SAFE_ID.test(v.draftId));
    return v?.clientId === clientId && okDraft && Number.isSafeInteger(v.expectedRevision) && v.expectedRevision > 0
      && typeof v.commandId === "string" && SAFE_ID.test(v.commandId) ? v : undefined;
  } catch (e) { if (e instanceof SyntaxError) return undefined; throw e; }
}

const storeSaveEnvelope = (clientId: string, value?: SaveEnvelope) =>
  withStorage((s) => (value ? s.setItem(receiptKey(clientId), JSON.stringify(value)) : s.removeItem(receiptKey(clientId))), ["SecurityError", "QuotaExceededError"]);

const ToggleBtn = ({ active, label, ariaLabel, disabled, onPress }: {
  active: boolean; label: string; ariaLabel: string; disabled: boolean; onPress: () => void;
}) => (
  <Button size="sm" variant={active ? "secondary" : "ghost"} aria-label={ariaLabel} aria-pressed={active} isDisabled={disabled} onPress={onPress}>{label}</Button>
);
const Cell = ({ cls, children }: { cls?: string; children: ReactNode }) => (
  <Table.Cell className={cls ? `kulo-settings-table-cell ${cls}` : "kulo-settings-table-cell"}>{children}</Table.Cell>
);

export function ModelConfigurationCard(props: ModelConfigurationCardProps) {
  return <OwnedModelConfigurationCard key={`${props.clientId}:${props.initialAction ?? "connect"}`} {...props} />;
}

function OwnedModelConfigurationCard({
  api = modelConfigurationApi, clientId, connected, disabled = false, hasDefaultModel = true,
  onChanged, onClose, initialAction = "connect", refreshKey,
}: ModelConfigurationCardProps) {
  const { t } = useI18n();
  const [workspace, setWorkspace] = useState<ModelConfigurationWorkspace>();
  const [drafts, setDrafts] = useState<ModelConfigurationDraft[]>([]);
  const [draft, setDraft] = useState<ModelConfigurationDraft>();
  const [ui, setUi] = useState({ selectedProvider: "", apiKey: "", query: "", manualId: "" });
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [saved, setSaved] = useState<ModelConfigurationSaveResult>();
  const [remoteChanged, setRemoteChanged] = useState(false);
  const [saveUnconfirmed, setSaveUnconfirmed] = useState(() => Boolean(readModelSaveEnvelope(clientId)));

  const r = useRef({
    mounted: true, pending: false, loaded: false, clean: undefined as ModelConfigurationDraft | undefined,
    latest: draft, req: undefined as AbortController | undefined,
    pendingSave: readModelSaveEnvelope(clientId), credScope: undefined as string | undefined, credVal: "",
  }).current;
  r.latest = draft;
  r.credVal = ui.apiKey;

  const patchUi = (p: Partial<typeof ui>) => setUi((u) => ({ ...u, ...p }));
  const setPendingSave = (env?: SaveEnvelope) => {
    r.pendingSave = env; storeSaveEnvelope(clientId, env);
    if (r.mounted) setSaveUnconfirmed(Boolean(env));
  };
  const dirty = Boolean(draft && r.clean && !same(draftCore(draft), draftCore(r.clean)));
  const actionBlocked = disabled || !connected || Boolean(busy);
  const blocked = actionBlocked || saveUnconfirmed;
  const errMsg = (e: unknown) => formatRedactedError(e, t("模型操作失败，请重试。", "Model action failed. Please retry."));
  const clearCred = () => { r.credScope = undefined; r.credVal = ""; patchUi({ apiKey: "" }); };
  const revOf = (d: ModelConfigurationDraft) => ({ clientId, draftId: d.id, expectedRevision: d.revision });
  const credChangedMsg = t("接口或草稿已变化，请重新提供 API Key。", "The endpoint or draft changed. Provide the API key again.");

  const install = (next: ModelConfigurationDraft | undefined, list?: ModelConfigurationDraft[]) => {
    if (r.credVal && (!next || !canUseModelCredential(r.credScope, next))) { clearCred(); setError(credChangedMsg); }
    r.clean = next; setDraft(next); setRemoteChanged(false);
    if (list) setDrafts(list);
    else if (next) setDrafts((cur) => (cur.some((i) => i.id === next.id) ? cur.map((i) => (i.id === next.id ? next : i)) : [next, ...cur]));
  };

  const applyWorkspace = (next: ModelConfigurationWorkspace, force = false) => {
    setWorkspace(next);
    const list = draftList(next);
    setDrafts(list);
    if (!force && (r.pendingSave || r.pending)) { if (r.pendingSave) r.loaded = true; return; }
    const local = r.latest;
    const target = (local?.id ? list.find((i) => i.id === local.id) : undefined) ?? list[0];
    if (!force && local && r.clean && target?.id === local.id && !same(local, r.clean) && target.revision !== r.clean.revision) {
      setRemoteChanged(true); return;
    }
    if (force || !local || !target || target.id !== local.id || target.revision !== local.revision) install(target, list);
    r.loaded = true;
  };

  useEffect(() => { r.mounted = true; return () => { r.mounted = false; r.req?.abort(); }; }, []);
  useEffect(() => {
    if (!connected || !clientId) return;
    const ctrl = new AbortController();
    void api.workspace(clientId, ctrl.signal)
      .then((next) => { if (r.mounted && !ctrl.signal.aborted) applyWorkspace(next); })
      .catch((e) => { if (!ctrl.signal.aborted && r.mounted) setError(errMsg(e)); });
    return () => ctrl.abort();
  }, [api, clientId, connected, refreshKey]);

  const run = async (action: string, work: () => Promise<void>) => {
    if (r.pending || !connected || disabled) return;
    r.pending = true; r.req = undefined; setBusy(action); setError(undefined);
    try { await work(); }
    catch (e) { if (r.mounted && !(e instanceof Error && e.name === "AbortError")) setError(errMsg(e)); }
    finally { r.pending = false; if (r.mounted) { setBusy(undefined); onChanged?.(); } }
  };

  const sync = async (): Promise<ModelConfigurationDraft> => {
    if (!draft) throw new Error(t("模型草稿尚未载入。", "Model draft has not loaded."));
    let next = dirty ? await api.update({ ...revOf(draft), ...draftCore(draft) }) : draft;
    if (ui.apiKey.trim()) {
      if (!canUseModelCredential(r.credScope, next)) { clearCred(); throw new Error(credChangedMsg); }
      next = await api.credential({ ...revOf(next), apiKey: ui.apiKey.trim() });
      if (r.mounted) clearCred();
    }
    if (r.mounted) install(next);
    return next;
  };

  const prepare = () => run("prepare", async () => {
    const next = await api.prepare({ clientId, ...(initialAction !== "connect" && ui.selectedProvider ? { providerId: ui.selectedProvider } : {}) });
    if (r.mounted) { install(next); setSaved(undefined); }
  });

  useEffect(() => {
    if (r.loaded && !draft && !saved && !saveUnconfirmed && initialAction === "connect" && connected && !disabled && !r.pending) void prepare();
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

  const prov = draft?.provider;
  const selectedIds = new Set(draft?.selectedModelIds ?? []);
  const q = ui.query.toLocaleLowerCase().trim();
  const filtered = (prov?.models ?? []).filter((m) => `${m.name ?? ""} ${m.id}`.toLocaleLowerCase().includes(q));
  const canRead = Boolean(prov?.baseUrl.trim());
  const officialSource = Boolean(prov?.preset && isOfficialPresetOrigin(prov.preset, prov.baseUrl, workspace?.presets));
  const searchAvailable = prov ? nativeSearchAvailable(prov.api, { officialSource, presetId: prov.preset }) : false;
  const removeDraft = (id?: string) => { const rest = drafts.filter((i) => i.id !== id); install(rest[0], rest); return rest; };

  const save = () => run("save", async () => {
    let env = r.pendingSave;
    if (!env) { env = { ...revOf(await sync()), commandId: generateClientId("model-save") }; setPendingSave(env); }
    let result: ModelConfigurationSaveResult;
    try { result = await api.save(env); }
    catch (e) {
      if (e instanceof KuloApiError && e.status < 500 && e.code !== "model_configuration_save_failed") setPendingSave(undefined);
      throw e;
    }
    setPendingSave(undefined);
    if (r.mounted) { setSaved(result); clearCred(); removeDraft(env.draftId); }
  });

  const addManual = () => {
    const id = ui.manualId.trim();
    if (!draft || !prov || !id || prov.models.some((m) => m.id === id)) return;
    const init: CustomModelConfig = { id, name: id, modalities: ["text"] };
    const snap = JSON.stringify(init);
    const targetId = draft.id;
    setDraft({
      ...draft, provider: { ...prov, models: [...prov.models, init] }, selectedModelIds: [...draft.selectedModelIds, id],
      ...(!hasDefaultModel && !draft.defaultModelId && isConversationModel(init) ? { defaultModelId: id } : {}),
    });
    patchUi({ manualId: "" });
    enrichManualModelMetadata({
      modelId: id, api: prov.api, providerId: draft.existingProvider ? prov.id : undefined,
      preset: prov.preset, baseUrl: prov.baseUrl, officialSource,
    }, (enriched) => {
      if (!r.mounted) return;
      setDraft((cur) => (cur?.id === targetId
        ? { ...cur, provider: { ...cur.provider, models: cur.provider.models.map((i) => (i.id === id && JSON.stringify(i) === snap ? enriched : i)) } } : cur));
    });
  };

  const columns: ReadonlyArray<readonly [string, string, boolean?]> = [
    [t("添加", "Add"), ""], [t("模型", "Model"), "kulo-settings-table-primary", true],
    [t("上下文", "Context"), "kulo-settings-table-meta"], [t("最大输出", "Max output"), "kulo-settings-table-meta"],
    [t("能力与验证", "Capabilities and verification"), ""], [t("操作", "Actions"), "kulo-settings-table-actions"],
  ];
  const title = saved && !draft ? t("模型配置已保存", "Model configuration saved")
    : initialAction === "calibrate" ? t("校准模型配置", "Calibrate model configuration")
      : initialAction === "diagnose" ? t("排查模型调用", "Diagnose model calls") : t("自动接入供应商", "Connect a provider");

  const renderRow = (m: CustomModelConfig) => {
    const patchM = (p: Partial<CustomModelConfig>) => updateModel(m.id, p);
    const mAria = (zh: string, en: string) => t(`${m.id} ${zh}`, `${m.id} ${en}`);
    const cand = draft!.candidates.find((i) => i.model.id === m.id);
    const ver = !dirty ? draft!.verifications.find((i) => i.modelId === m.id) : undefined;
    const thinkingOn = m.reasoning !== false && m.thinkingEnabled !== false;
    const levels = thinkingOn ? getModelThinkingLevels(m, prov!.api) : [];
    const searchOn = m.nativeTools?.webSearch === true;
    const mods = m.modalities ?? ["text"];
    const evidenceText = cand?.evidence === "catalog" ? t("目录参考 · 未验证", "Catalog reference · unverified")
      : cand?.evidence === "configured" ? t("当前配置 · 未验证", "Current configuration · unverified") : t("自定参数 · 未验证", "Custom parameters · unverified");

    return (
      <Table.Row key={m.id} id={m.id}>
        <Cell>
          <Checkbox variant="primary" aria-label={t(`添加 ${m.id}`, `Add ${m.id}`)} isSelected={selectedIds.has(m.id)} isDisabled={blocked} onChange={(c) => selectModel(m.id, c)}>
            <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content>
          </Checkbox>
        </Cell>
        <Cell cls="kulo-settings-table-primary">
          <div className="kulo-settings-table-stack">
            <span className="kulo-item-title">{m.name ?? m.id}</span>
            <span className="kulo-item-description">{m.id}</span>
            <span className="text-xs text-muted">{evidenceText}</span>
          </div>
        </Cell>
        {([["contextWindow", mAria("上下文", "context"), m.contextWindow], ["maxTokens", mAria("最大输出", "max output"), m.maxTokens]] as const).map(([f, aria, val]) => (
          <Cell key={f} cls="kulo-settings-table-meta">
            <NumberField className="kulo-context-field" variant="primary" aria-label={aria} minValue={1} maxValue={10000000} value={val ?? NaN} isDisabled={blocked}
              onChange={(v) => patchM({ [f]: Number.isFinite(v) ? v : undefined })}>
              <NumberField.Group><NumberField.Input /></NumberField.Group>
            </NumberField>
          </Cell>
        ))}
        <Cell>
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap gap-1">
              {MODALITIES.map(({ value: mod }) => (
                <ToggleBtn key={mod} active={mods.includes(mod)} label={mod} ariaLabel={`${m.id} ${mod}`} disabled={blocked}
                  onPress={() => { const next = toggleListItem(mods, mod); if (next.length) patchM({ modalities: next, vision: next.includes("image") }); }} />
              ))}
            </div>
            {isConversationModel(m) && (
              <div className="flex flex-wrap items-center gap-1">
                <ToggleBtn active={thinkingOn} ariaLabel={mAria("思考", "thinking")} disabled={blocked || (m.thinkingLevelMap?.off === null && thinkingOn)}
                  label={thinkingOn ? `${t("思考", "Thinking")} (${levels.map((l) => l.value).join("/")})` : t("思考关", "Thinking off")}
                  onPress={() => patchM(!thinkingOn ? { reasoning: true, thinkingEnabled: true, thinkingLevels: getModelThinkingLevels(m, prov!.api) } : { thinkingEnabled: false })} />
                {(searchAvailable || searchOn) && (
                  <ToggleBtn active={searchOn} label={t("搜索", "Search")} ariaLabel={mAria("原生搜索", "native web search")}
                    disabled={blocked || (!searchAvailable && !searchOn)} onPress={() => patchM({ nativeTools: { ...m.nativeTools, webSearch: !searchOn } })} />
                )}
              </div>
            )}
            <Chip size="sm" color={ver?.ok ? "success" : ver ? "danger" : "default"} variant="soft">
              {ver ? (ver.ok ? t("文本调用通过", "Text call passed") : t("文本调用失败", "Text call failed")) : t("文本尚未测试", "Text not tested")}
            </Chip>
            {ver?.error && <span className="text-xs text-danger" role="status">{ver.error}</span>}
          </div>
        </Cell>
        <Cell cls="kulo-settings-table-actions">
          <div className="flex flex-col items-start gap-2">
            <Button size="sm" variant="secondary" aria-label={t(`测试 ${m.id} 文本调用一次`, `Test ${m.id} with one text call`)}
              isDisabled={blocked || !selectedIds.has(m.id) || remoteChanged} isPending={busy === `test:${m.id}`}
              onPress={() => void run(`test:${m.id}`, async () => {
                const cur = await sync(); r.req = new AbortController();
                const res = await api.test({ ...revOf(cur), modelId: m.id, commandId: generateClientId("model-test") }, r.req.signal);
                if (r.mounted) install(res.draft);
              })}>{t("测试文本（1 次）", "Test text (1 call)")}</Button>
            {cand?.catalogModel && !same(cand.catalogModel, m) && (
              <Button size="sm" variant="ghost" aria-label={t(`${m.id} 采用目录参考参数`, `Use catalog reference for ${m.id}`)}
                isDisabled={blocked} onPress={() => patchM(cand.catalogModel!)}>{t("采用目录参数", "Use catalog values")}</Button>
            )}
          </div>
        </Cell>
      </Table.Row>
    );
  };

  return (
    <ActionCard
      title={title} ariaLabel={t("模型自动配置", "Automatic model configuration")}
      footer={
        <>
          {busy?.startsWith("test:") && <Button size="sm" variant="secondary" onPress={() => r.req?.abort()}>{t("取消测试", "Cancel test")}</Button>}
          {draft && (
            <Button size="sm" variant="tertiary" isDisabled={blocked} onPress={() => void run("discard", async () => {
              const id = draft.id; await api.discard(revOf(draft));
              if (r.mounted) { const rest = removeDraft(id); clearCred(); if (!rest.length) onClose?.(); }
            })}>{t("取消配置", "Cancel configuration")}</Button>
          )}
          {onClose && <Button size="sm" variant="ghost" isDisabled={Boolean(busy)} onPress={onClose}>{saved && !draft ? t("完成", "Done") : t("稍后继续", "Continue later")}</Button>}
          {(draft || saveUnconfirmed) && (
            <Button size="sm" variant="primary" isPending={busy === "save"} onPress={() => void save()}
              isDisabled={actionBlocked || (!saveUnconfirmed && (!draft?.selectedModelIds.length || !canRead || remoteChanged))}>
              {saveUnconfirmed
                ? t("重试确认保存", "Retry save confirmation")
                : t(`确认保存（${draft?.selectedModelIds.length ?? 0} 个模型）`, `Save configuration (${draft?.selectedModelIds.length ?? 0} models)`)}
            </Button>
          )}
        </>
      }
    >
      {drafts.length > 1 && draft && (
        <TabStrip ariaLabel={t("待保存的模型草稿", "Pending model drafts")} size="sm" selectedKey={draft.id}
          items={drafts.map((i) => ({ id: i.id, label: i.provider.name || i.provider.id }))}
          onChange={(key) => {
            const next = drafts.find((i) => i.id === key);
            if (!blocked && next && next.id !== draft.id) { setError(undefined); setSaved(undefined); clearCred(); install(next, drafts); }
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
          <SelectField label={t("选择 API 连接", "Choose an API connection")} variant="primary" value={ui.selectedProvider || null} isDisabled={blocked}
            options={(workspace?.providers ?? []).filter((p) => p.authType !== "oauth").map((p) => ({ value: p.id, label: p.name }))}
            onChange={(selectedProvider) => patchUi({ selectedProvider })} />
          <Button variant="secondary" size="sm" isDisabled={blocked || !ui.selectedProvider} isPending={busy === "prepare"} onPress={() => void prepare()}>
            {t("读取连接配置", "Read connection configuration")}
          </Button>
        </div>
      )}
      {draft && prov && (
        <>
          <div className="kulo-form-stack">
            {!draft.existingProvider && Boolean(workspace?.presets?.length) && (
              <SelectField label={t("供应商", "Provider")} variant="primary" value={prov.preset ?? "custom"} isDisabled={blocked}
                options={[{ value: "custom", label: t("自定义接口", "Custom endpoint") }, ...(workspace?.presets ?? []).map((p) => ({ value: p.id, label: p.name }))]}
                onChange={(key) => {
                  const preset = workspace?.presets?.find((i) => i.id === key); clearCred();
                  setDraft({
                    ...draft, hasCredential: false, selectedModelIds: [], defaultModelId: undefined, candidates: [], verifications: [],
                    provider: { ...prov, preset: preset?.id, ...(preset ? { name: preset.name, api: preset.api, baseUrl: preset.baseUrl } : {}), models: [] },
                  });
                }} />
            )}
            <FieldInput label={t("供应商名称", "Provider name")} value={prov.name} disabled={blocked} onChange={(name) => patchProv({ name })} />
            <FieldInput label={t("接口地址", "API URL")} type="url" placeholder="https://" value={prov.baseUrl} disabled={blocked} onChange={(baseUrl) => { patchProv({ baseUrl }); clearCred(); }} />
            <SelectField label={t("接口协议", "API protocol")} variant="primary" value={prov.api} options={CUSTOM_API_OPTIONS} isDisabled={blocked} onChange={(nextApi) => patchProv({ api: nextApi as CustomProviderApi })} />
            <SecretField label="API Key" variant="primary" value={ui.apiKey} hasSaved={draft.hasCredential} autoComplete="new-password"
              savedPlaceholder={t("已提供，留空保留", "Provided; leave blank to keep")} placeholder={t("通过保密输入提供", "Enter securely")}
              isDisabled={blocked || !modelCredentialScope(draft)}
              onChange={(apiKey) => { r.credScope = modelCredentialScope(draft); r.credVal = apiKey; patchUi({ apiKey }); }} />
            {prov.api === "google-vertex" && (
              <>
                <FieldInput label="Project ID" code value={prov.vertexProject ?? ""} disabled={blocked} onChange={(vertexProject) => patchProv({ vertexProject })} />
                <FieldInput label={t("区域", "Region")} code value={prov.vertexLocation ?? "global"} disabled={blocked} onChange={(vertexLocation) => patchProv({ vertexLocation })} />
              </>
            )}
            <Button size="sm" variant="secondary" isDisabled={blocked || !canRead || remoteChanged} isPending={busy === "discover"}
              onPress={() => void run("discover", async () => { const next = await api.discover(revOf(await sync())); if (r.mounted) install(next); })}>
              {t("读取模型并生成配置", "Read models and prepare configuration")}
            </Button>
          </div>
          {prov.models.length > 0 && (
            <>
              <TextField className="kulo-context-field" variant="primary" value={ui.query} onChange={(query) => patchUi({ query })} isDisabled={blocked}>
                <Label className="sr-only">{t("搜索模型", "Search models")}</Label><Input type="search" placeholder={t("搜索模型", "Search models")} />
              </TextField>
              <SettingsTable ariaLabel={t("选择并校准模型", "Select and calibrate models")} wide
                columns={columns.map(([lbl, cls, header]) => <Table.Column key={lbl} isRowHeader={header} className={`kulo-settings-table-column ${cls}`.trim()}>{lbl}</Table.Column>)}>
                {filtered.map(renderRow)}
              </SettingsTable>
              <SelectField label={t("默认模型", "Default model")} variant="primary" value={draft.defaultModelId ?? KEEP_DEFAULT} isDisabled={blocked}
                options={[{ value: KEEP_DEFAULT, label: t("保留当前默认模型", "Keep current default model") }, ...prov.models.filter((m) => selectedIds.has(m.id) && isConversationModel(m)).map((m) => ({ value: m.id, label: m.name ?? m.id }))]}
                onChange={(val) => setDraft({ ...draft, defaultModelId: val === KEEP_DEFAULT ? undefined : val })} />
            </>
          )}
          <div className="kulo-field-action-row">
            <TextField className="kulo-form-field flex-1" variant="primary" value={ui.manualId} onChange={(manualId) => patchUi({ manualId })} isDisabled={blocked}>
              <Label>{t("补充模型 ID", "Add a model ID")}</Label><Input spellCheck={false} />
            </TextField>
            <Button className="self-end" size="sm" variant="secondary" onPress={addManual}
              isDisabled={blocked || !ui.manualId.trim() || prov.models.some((m) => m.id === ui.manualId.trim())}>{t("添加", "Add")}</Button>
          </div>
        </>
      )}
      {remoteChanged && (
        <div role="alert" className="flex flex-col gap-2 text-xs text-warning">
          <span>{t("配置草稿已在其他操作中更新。", "This draft was updated by another action.")}</span>
          <Button size="sm" variant="secondary" isDisabled={blocked} onPress={() => void run("reload", async () => {
            const next = await api.workspace(clientId); if (r.mounted) applyWorkspace(next, true);
          })}>{t("载入最新草稿", "Load latest draft")}</Button>
        </div>
      )}
      {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
      {saveUnconfirmed && busy !== "save" && <p className="text-xs text-muted" role="status">{t("保存结果尚未确认，请重试确认同一次保存。", "The save result is unconfirmed. Retry the same save.")}</p>}
    </ActionCard>
  );
}
