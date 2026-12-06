import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Card, Checkbox, Chip, Input, Label, NumberField, Table, Tabs, TextField } from "@heroui/react";
import {
  isConversationModel, type CustomModelConfig, type CustomProviderApi, type ModelConfigurationApi,
  type ModelConfigurationDraft, type ModelConfigurationSaveResult, type ModelConfigurationWorkspace, type ModelModality,
} from "@kulo/protocol";
import { SecretField, SelectField, SettingsTable } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId } from "../../lib/async-hooks";
import { enrichManualModelMetadata, nativeSearchAvailable } from "./api-model-list";
import { modelConfigurationApi } from "./model-configuration-api";
import { CUSTOM_API_OPTIONS, getModelThinkingLevels, isOfficialPresetOrigin } from "./settings-helpers";

export interface ModelConfigurationCardProps {
  api?: ModelConfigurationApi; clientId: string; connected: boolean; disabled?: boolean;
  hasDefaultModel?: boolean; onChanged?: () => void; onClose?: () => void;
  initialAction?: "connect" | "calibrate" | "diagnose"; refreshKey?: string | number;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const MODALITIES: ModelModality[] = ["text", "image", "audio", "video", "pdf"];
const KEEP_DEFAULT = "__keep_default__";
const SAFE_ID = /^[A-Za-z0-9._:-]{1,180}$/;
type SaveEnvelope = Parameters<ModelConfigurationApi["save"]>[0];
const receiptKey = (id: string) => `kulo:model-configuration-save:${id}`;
const draftList = (ws?: ModelConfigurationWorkspace) => (!ws ? [] : ws.drafts?.length ? ws.drafts : ws.draft ? [ws.draft] : []);
const draftCore = (d: ModelConfigurationDraft) => ({ provider: d.provider, selectedModelIds: d.selectedModelIds, defaultModelId: d.defaultModelId });

export function modelCredentialScope(draft: Pick<ModelConfigurationDraft, "id" | "provider">): string | undefined {
  try {
    const u = new URL(draft.provider.baseUrl);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password ? `${draft.id}:${u.origin}` : undefined;
  } catch { return undefined; }
}

export function canUseModelCredential(scope: string | undefined, draft: Pick<ModelConfigurationDraft, "id" | "provider">): boolean {
  return Boolean(scope && scope === modelCredentialScope(draft));
}

export function readModelSaveEnvelope(clientId: string): SaveEnvelope | undefined {
  if (typeof sessionStorage === "undefined") return undefined;
  let raw: string | null;
  try { raw = sessionStorage.getItem(receiptKey(clientId)); }
  catch (e) { if (e instanceof DOMException && e.name === "SecurityError") return undefined; throw e; }
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as SaveEnvelope;
    const okDraft = v?.draftId === undefined || (typeof v.draftId === "string" && SAFE_ID.test(v.draftId));
    return v?.clientId === clientId && okDraft && Number.isSafeInteger(v.expectedRevision) && v.expectedRevision > 0
      && typeof v.commandId === "string" && SAFE_ID.test(v.commandId) ? v : undefined;
  } catch (e) { if (e instanceof SyntaxError) return undefined; throw e; }
}

function storeSaveEnvelope(clientId: string, value?: SaveEnvelope): void {
  if (typeof sessionStorage === "undefined") return;
  try { if (value) sessionStorage.setItem(receiptKey(clientId), JSON.stringify(value)); else sessionStorage.removeItem(receiptKey(clientId)); }
  catch (e) { if (e instanceof DOMException && (e.name === "SecurityError" || e.name === "QuotaExceededError")) return; throw e; }
}

function CardField({ label, value, onChange, disabled, type, placeholder, code }: {
  label: string; value: string; onChange: (v: string) => void; disabled: boolean;
  type?: "url"; placeholder?: string; code?: boolean;
}) {
  return (
    <TextField className="kulo-form-field" variant="primary" value={value} onChange={onChange} isDisabled={disabled}>
      <Label>{label}</Label>
      <Input type={type} placeholder={placeholder} autoComplete={type === "url" ? "off" : undefined} spellCheck={code || type === "url" ? false : undefined} />
    </TextField>
  );
}

function ToggleBtn({ active, label, ariaLabel, disabled, onPress }: {
  active: boolean; label: string; ariaLabel: string; disabled: boolean; onPress: () => void;
}) {
  return (
    <Button size="sm" variant={active ? "secondary" : "ghost"} aria-label={ariaLabel} aria-pressed={active} isDisabled={disabled} onPress={onPress}>
      {label}
    </Button>
  );
}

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
  const [selectedProvider, setSelectedProvider] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [query, setQuery] = useState("");
  const [manualId, setManualId] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [saved, setSaved] = useState<ModelConfigurationSaveResult>();
  const [remoteChanged, setRemoteChanged] = useState(false);
  const [saveUnconfirmed, setSaveUnconfirmed] = useState(() => Boolean(readModelSaveEnvelope(clientId)));

  const r = useRef({
    mounted: true, pending: false, loaded: false, clean: undefined as ModelConfigurationDraft | undefined,
    latest: draft, req: undefined as AbortController | undefined,
    pendingSave: readModelSaveEnvelope(clientId), credScope: undefined as string | undefined, credVal: apiKey,
  }).current;
  r.latest = draft; r.credVal = apiKey;

  const dirty = Boolean(draft && r.clean && !same(draftCore(draft), draftCore(r.clean)));
  const actionBlocked = disabled || !connected || Boolean(busy);
  const blocked = actionBlocked || saveUnconfirmed;
  const errMsg = (e: unknown) => formatRedactedError(e, t("模型操作失败，请重试。", "Model action failed. Please retry."));
  const clearCred = () => { r.credScope = undefined; r.credVal = ""; setApiKey(""); };
  const revOf = (d: ModelConfigurationDraft) => ({ clientId, draftId: d.id, expectedRevision: d.revision });

  const credChangedMsg = t("接口或草稿已变化，请重新提供 API Key。", "The endpoint or draft changed. Provide the API key again.");
  const install = (next: ModelConfigurationDraft | undefined, list?: ModelConfigurationDraft[]) => {
    if (r.credVal && (!next || !canUseModelCredential(r.credScope, next))) {
      clearCred();
      setError(credChangedMsg);
    }
    r.clean = next; setDraft(next); setRemoteChanged(false);
    if (list) setDrafts(list);
    else if (next) setDrafts((cur) => cur.some((i) => i.id === next.id) ? cur.map((i) => (i.id === next.id ? next : i)) : [next, ...cur]);
  };

  useEffect(() => { r.mounted = true; return () => { r.mounted = false; r.req?.abort(); }; }, []);

  useEffect(() => {
    if (!connected || !clientId) return;
    const ctrl = new AbortController();
    void api.workspace(clientId, ctrl.signal).then((next) => {
      if (!r.mounted || ctrl.signal.aborted) return;
      setWorkspace(next);
      const list = draftList(next); setDrafts(list);
      if (r.pendingSave) { r.loaded = true; return; }
      if (r.pending) return;
      const local = r.latest;
      const target = (local?.id ? list.find((i) => i.id === local.id) : undefined) ?? list[0];
      if (local && r.clean && target?.id === local.id && !same(local, r.clean) && target.revision !== r.clean.revision) { setRemoteChanged(true); return; }
      if (!local || !target || target.id !== local.id || target.revision !== local.revision) install(target, list);
      r.loaded = true;
    }).catch((e) => { if (!ctrl.signal.aborted && r.mounted) setError(errMsg(e)); });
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
    let next = draft;
    if (dirty) next = await api.update({ ...revOf(draft), ...draftCore(draft) });
    if (apiKey.trim()) {
      if (!canUseModelCredential(r.credScope, next)) {
        clearCred();
        throw new Error(credChangedMsg);
      }
      next = await api.credential({ ...revOf(next), apiKey: apiKey.trim() });
      if (r.mounted) clearCred();
    }
    if (r.mounted) install(next);
    return next;
  };

  const prepare = () => run("prepare", async () => {
    const next = await api.prepare({ clientId, ...(initialAction !== "connect" && selectedProvider ? { providerId: selectedProvider } : {}) });
    if (r.mounted) { install(next); setSaved(undefined); }
  });

  useEffect(() => {
    if (r.loaded && !draft && !saved && !saveUnconfirmed && initialAction === "connect" && connected && !disabled && !r.pending) void prepare();
  }, [workspace, draft, saved, saveUnconfirmed, initialAction, connected, disabled]);

  const patchProv = (patch: Partial<ModelConfigurationDraft["provider"]>) =>
    setDraft((cur) => (cur ? { ...cur, provider: { ...cur.provider, ...patch } } : cur));
  const updateModel = (id: string, patch: Partial<CustomModelConfig>) =>
    setDraft((cur) => cur ? { ...cur, provider: { ...cur.provider, models: cur.provider.models.map((m) => (m.id === id ? { ...m, ...patch } : m)) } } : cur);

  const selectModel = (id: string, selected: boolean) => setDraft((cur) => {
    if (!cur) return cur;
    const nextIds = selected ? [...new Set([...cur.selectedModelIds, id])] : cur.selectedModelIds.filter((i) => i !== id);
    const m = cur.provider.models.find((i) => i.id === id);
    const defaultModelId = !selected && cur.defaultModelId === id ? undefined
      : selected && !hasDefaultModel && !cur.defaultModelId && m && isConversationModel(m) ? id : cur.defaultModelId;
    return { ...cur, selectedModelIds: nextIds, defaultModelId };
  });

  const selectedIds = new Set(draft?.selectedModelIds ?? []);
  const filtered = (draft?.provider.models ?? []).filter((m) => `${m.name ?? ""} ${m.id}`.toLocaleLowerCase().includes(query.toLocaleLowerCase().trim()));
  const canRead = Boolean(draft?.provider.baseUrl.trim());
  const officialSource = Boolean(draft?.provider.preset && isOfficialPresetOrigin(draft.provider.preset, draft.provider.baseUrl, workspace?.presets));
  const searchAvailable = draft ? nativeSearchAvailable(draft.provider.api, { officialSource, presetId: draft.provider.preset }) : false;
  const removeDraft = (id?: string) => { const rest = drafts.filter((i) => i.id !== id); install(rest[0], rest); return rest; };

  const save = () => run("save", async () => {
    let env = r.pendingSave;
    if (!env) {
      env = { ...revOf(await sync()), commandId: generateClientId("model-save") };
      r.pendingSave = env; storeSaveEnvelope(clientId, env);
      if (r.mounted) setSaveUnconfirmed(true);
    }
    let result: ModelConfigurationSaveResult;
    try { result = await api.save(env); }
    catch (e) {
      if (e instanceof KuloApiError && e.status < 500 && e.code !== "model_configuration_save_failed") {
        r.pendingSave = undefined; storeSaveEnvelope(clientId); if (r.mounted) setSaveUnconfirmed(false);
      }
      throw e;
    }
    r.pendingSave = undefined; storeSaveEnvelope(clientId);
    if (r.mounted) { setSaveUnconfirmed(false); setSaved(result); clearCred(); removeDraft(env.draftId); }
  });

  const cancel = () => run("discard", async () => {
    const id = draft?.id;
    if (draft) await api.discard(revOf(draft));
    if (r.mounted) { const rest = removeDraft(id); setApiKey(""); if (!rest.length) onClose?.(); }
  });

  const addManual = () => {
    if (!draft) return;
    const id = manualId.trim();
    if (!id || draft.provider.models.some((m) => m.id === id)) return;
    const init: CustomModelConfig = { id, name: id, modalities: ["text"] };
    const snap = JSON.stringify(init);
    const { id: targetId, existingProvider, provider } = draft;
    setDraft({
      ...draft, provider: { ...provider, models: [...provider.models, init] }, selectedModelIds: [...draft.selectedModelIds, id],
      ...(!hasDefaultModel && !draft.defaultModelId && isConversationModel(init) ? { defaultModelId: id } : {}),
    });
    setManualId("");
    enrichManualModelMetadata({
      modelId: id, api: provider.api, providerId: existingProvider ? provider.id : undefined,
      preset: provider.preset, baseUrl: provider.baseUrl, officialSource,
    }, (enriched) => {
      if (!r.mounted) return;
      setDraft((cur) => cur?.id === targetId
        ? { ...cur, provider: { ...cur.provider, models: cur.provider.models.map((i) => (i.id === id && JSON.stringify(i) === snap ? enriched : i)) } } : cur);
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
    const cand = draft!.candidates.find((i) => i.model.id === m.id);
    const ver = !dirty ? draft!.verifications.find((i) => i.modelId === m.id) : undefined;
    const thinkingOn = m.reasoning !== false && m.thinkingEnabled !== false;
    const levels = thinkingOn ? getModelThinkingLevels(m, draft!.provider.api) : [];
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
        {([["contextWindow", t(`${m.id} 上下文`, `${m.id} context`), m.contextWindow], ["maxTokens", t(`${m.id} 最大输出`, `${m.id} max output`), m.maxTokens]] as const).map(([f, aria, val]) => (
          <Cell key={f} cls="kulo-settings-table-meta">
            <NumberField className="kulo-context-field" variant="primary" aria-label={aria} minValue={1} maxValue={10000000} value={val ?? NaN} isDisabled={blocked}
              onChange={(v) => updateModel(m.id, { [f]: Number.isFinite(v) ? v : undefined })}><NumberField.Group><NumberField.Input /></NumberField.Group></NumberField>
          </Cell>
        ))}
        <Cell>
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap gap-1">
              {MODALITIES.map((mod) => (
                <ToggleBtn key={mod} active={mods.includes(mod)} label={mod} ariaLabel={`${m.id} ${mod}`} disabled={blocked}
                  onPress={() => { const next = mods.includes(mod) ? mods.filter((i) => i !== mod) : [...mods, mod]; if (next.length) updateModel(m.id, { modalities: next, vision: next.includes("image") }); }} />
              ))}
            </div>
            {isConversationModel(m) && (
              <div className="flex flex-wrap items-center gap-1">
                <ToggleBtn active={thinkingOn} ariaLabel={t(`${m.id} 思考`, `${m.id} thinking`)} disabled={blocked || (m.thinkingLevelMap?.off === null && thinkingOn)}
                  label={thinkingOn ? `${t("思考", "Thinking")} (${levels.map((l) => l.value).join("/")})` : t("思考关", "Thinking off")}
                  onPress={() => updateModel(m.id, !thinkingOn ? { reasoning: true, thinkingEnabled: true, thinkingLevels: getModelThinkingLevels(m, draft!.provider.api) } : { thinkingEnabled: false })} />
                {(searchAvailable || searchOn) && (
                  <ToggleBtn active={searchOn} label={t("搜索", "Search")} ariaLabel={t(`${m.id} 原生搜索`, `${m.id} native web search`)}
                    disabled={blocked || (!searchAvailable && !searchOn)} onPress={() => updateModel(m.id, { nativeTools: { ...m.nativeTools, webSearch: !searchOn } })} />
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
                isDisabled={blocked} onPress={() => updateModel(m.id, cand.catalogModel!)}>{t("采用目录参数", "Use catalog values")}</Button>
            )}
          </div>
        </Cell>
      </Table.Row>
    );
  };

  return (
    <Card variant="secondary" className="min-w-0 gap-3 rounded-2xl p-4" aria-label={t("模型自动配置", "Automatic model configuration")}>
      <Card.Header><Card.Title className="text-sm">{title}</Card.Title></Card.Header>
      <Card.Content className="flex min-w-0 flex-col gap-3">
        {drafts.length > 1 && draft && (
          <Tabs selectedKey={draft.id} onSelectionChange={(key) => {
            const next = drafts.find((i) => i.id === String(key));
            if (!blocked && next && next.id !== draft.id) { setError(undefined); setSaved(undefined); clearCred(); install(next, drafts); }
          }} className="min-w-0">
            <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
              <Tabs.List aria-label={t("待保存的模型草稿", "Pending model drafts")} className="w-max">
                {drafts.map((i) => <Tabs.Tab key={i.id} id={i.id} className="w-auto shrink-0 whitespace-nowrap px-3 text-xs">{i.provider.name || i.provider.id}<Tabs.Indicator /></Tabs.Tab>)}
              </Tabs.List>
            </Tabs.ListContainer>
          </Tabs>
        )}
        {saved && (
          <div role="status" className="flex flex-col gap-2 text-sm">
            <span>{saved.modelIds.join("、")}</span>
            {saved.defaultModelId && <span>{t("默认模型：", "Default model: ")}{saved.defaultModelId}</span>}
          </div>
        )}
        {!draft && !saved && !saveUnconfirmed && initialAction !== "connect" && (
          <div className="kulo-form-stack">
            <SelectField label={t("选择 API 连接", "Choose an API connection")} variant="primary" value={selectedProvider || null} isDisabled={blocked}
              options={(workspace?.providers ?? []).filter((p) => p.authType !== "oauth").map((p) => ({ value: p.id, label: p.name }))} onChange={setSelectedProvider} />
            <Button variant="secondary" size="sm" isDisabled={blocked || !selectedProvider} isPending={busy === "prepare"} onPress={() => void prepare()}>
              {t("读取连接配置", "Read connection configuration")}
            </Button>
          </div>
        )}
        {draft && (
          <>
            <div className="kulo-form-stack">
              {!draft.existingProvider && Boolean(workspace?.presets?.length) && (
                <SelectField label={t("供应商", "Provider")} variant="primary" value={draft.provider.preset ?? "custom"} isDisabled={blocked}
                  options={[{ value: "custom", label: t("自定义接口", "Custom endpoint") }, ...(workspace?.presets ?? []).map((p) => ({ value: p.id, label: p.name }))]}
                  onChange={(key) => {
                    const preset = workspace?.presets?.find((i) => i.id === key); clearCred();
                    setDraft({
                      ...draft, hasCredential: false, selectedModelIds: [], defaultModelId: undefined, candidates: [], verifications: [],
                      provider: { ...draft.provider, preset: preset?.id, ...(preset ? { name: preset.name, api: preset.api, baseUrl: preset.baseUrl } : {}), models: [] },
                    });
                  }} />
              )}
              <CardField label={t("供应商名称", "Provider name")} value={draft.provider.name} disabled={blocked} onChange={(name) => patchProv({ name })} />
              <CardField label={t("接口地址", "API URL")} type="url" placeholder="https://" value={draft.provider.baseUrl} disabled={blocked}
                onChange={(baseUrl) => { patchProv({ baseUrl }); clearCred(); }} />
              <SelectField label={t("接口协议", "API protocol")} variant="primary" value={draft.provider.api} options={CUSTOM_API_OPTIONS} isDisabled={blocked}
                onChange={(nextApi) => patchProv({ api: nextApi as CustomProviderApi })} />
              <SecretField label="API Key" variant="primary" value={apiKey} hasSaved={draft.hasCredential} autoComplete="new-password"
                savedPlaceholder={t("已提供，留空保留", "Provided; leave blank to keep")} placeholder={t("通过保密输入提供", "Enter securely")}
                isDisabled={blocked || !modelCredentialScope(draft)}
                onChange={(val) => { r.credScope = modelCredentialScope(draft); r.credVal = val; setApiKey(val); }} />
              {draft.provider.api === "google-vertex" && (
                <>
                  <CardField label="Project ID" code value={draft.provider.vertexProject ?? ""} disabled={blocked} onChange={(vertexProject) => patchProv({ vertexProject })} />
                  <CardField label={t("区域", "Region")} code value={draft.provider.vertexLocation ?? "global"} disabled={blocked} onChange={(vertexLocation) => patchProv({ vertexLocation })} />
                </>
              )}
              <Button size="sm" variant="secondary" isDisabled={blocked || !canRead || remoteChanged} isPending={busy === "discover"}
                onPress={() => void run("discover", async () => { const next = await api.discover(revOf(await sync())); if (r.mounted) install(next); })}>
                {t("读取模型并生成配置", "Read models and prepare configuration")}
              </Button>
            </div>
            {draft.provider.models.length > 0 && (
              <>
                <TextField className="kulo-context-field" variant="primary" value={query} onChange={setQuery} isDisabled={blocked}>
                  <Label className="sr-only">{t("搜索模型", "Search models")}</Label><Input type="search" placeholder={t("搜索模型", "Search models")} />
                </TextField>
                <SettingsTable ariaLabel={t("选择并校准模型", "Select and calibrate models")} wide
                  columns={columns.map(([lbl, cls, header]) => <Table.Column key={lbl} isRowHeader={header} className={`kulo-settings-table-column ${cls}`.trim()}>{lbl}</Table.Column>)}>
                  {filtered.map(renderRow)}
                </SettingsTable>
                <SelectField label={t("默认模型", "Default model")} variant="primary" value={draft.defaultModelId ?? KEEP_DEFAULT} isDisabled={blocked}
                  options={[{ value: KEEP_DEFAULT, label: t("保留当前默认模型", "Keep current default model") }, ...draft.provider.models.filter((m) => selectedIds.has(m.id) && isConversationModel(m)).map((m) => ({ value: m.id, label: m.name ?? m.id }))]}
                  onChange={(val) => setDraft({ ...draft, defaultModelId: val === KEEP_DEFAULT ? undefined : val })} />
              </>
            )}
            <div className="kulo-field-action-row">
              <TextField className="kulo-form-field flex-1" variant="primary" value={manualId} onChange={setManualId} isDisabled={blocked}>
                <Label>{t("补充模型 ID", "Add a model ID")}</Label><Input spellCheck={false} />
              </TextField>
              <Button className="self-end" size="sm" variant="secondary" isDisabled={blocked || !manualId.trim() || draft.provider.models.some((m) => m.id === manualId.trim())} onPress={addManual}>{t("添加", "Add")}</Button>
            </div>
          </>
        )}
        {remoteChanged && (
          <div role="alert" className="flex flex-col gap-2 text-xs text-warning">
            <span>{t("配置草稿已在其他操作中更新。", "This draft was updated by another action.")}</span>
            <Button size="sm" variant="secondary" isDisabled={blocked} onPress={() => void run("reload", async () => {
              const next = await api.workspace(clientId); const list = draftList(next);
              if (r.mounted) { setWorkspace(next); install(list.find((i) => i.id === r.latest?.id) ?? list[0], list); }
            })}>{t("载入最新草稿", "Load latest draft")}</Button>
          </div>
        )}
        {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
        {saveUnconfirmed && busy !== "save" && <p className="text-xs text-muted" role="status">{t("保存结果尚未确认，请重试确认同一次保存。", "The save result is unconfirmed. Retry the same save.")}</p>}
      </Card.Content>
      <Card.Footer className="flex-wrap justify-end gap-2">
        {busy?.startsWith("test:") && <Button size="sm" variant="secondary" onPress={() => r.req?.abort()}>{t("取消测试", "Cancel test")}</Button>}
        {draft && <Button size="sm" variant="tertiary" isDisabled={blocked} onPress={() => void cancel()}>{t("取消配置", "Cancel configuration")}</Button>}
        {onClose && <Button size="sm" variant="ghost" isDisabled={Boolean(busy)} onPress={onClose}>{saved && !draft ? t("完成", "Done") : t("稍后继续", "Continue later")}</Button>}
        {(draft || saveUnconfirmed) && (
          <Button size="sm" variant="primary" isPending={busy === "save"} isDisabled={actionBlocked || (!saveUnconfirmed && (!draft?.selectedModelIds.length || !canRead || remoteChanged))} onPress={() => void save()}>
            {saveUnconfirmed ? t("重试确认保存", "Retry save confirmation") : t(`确认保存（${draft?.selectedModelIds.length ?? 0} 个模型）`, `Save configuration (${draft?.selectedModelIds.length ?? 0} models)`)}
          </Button>
        )}
      </Card.Footer>
    </Card>
  );
}
