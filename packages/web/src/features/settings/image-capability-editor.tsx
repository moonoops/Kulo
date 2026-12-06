import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Card, ComboBox, Input, Label, ListBox, NumberField, Radio, RadioGroup } from "@heroui/react";
import {
  IMAGE_MODEL_PRESETS as PRESETS, getImageModelPreset as getPreset, normalizeImageGenerationParameters as normParams,
  validateCustomImageAdapter as valAdapter, validateImageModelProfile as valProfile,
  type CapabilitiesWorkspaceSnapshot as Ws, type CapabilityRecord as Cap, type CustomImageAdapter,
  type ImageCapabilityConfiguration as ImgCfg, type ImageCapabilityDraft as Draft, type ImageGenerationParameters as ImgParams,
  type ImageModelProfile as Profile, type ImageParameterDefinition as ParamDef, type ImageProviderConnection as Prov,
  type MediaAdapterId as Adapter, type SetupInputRequest,
} from "@kulo/protocol";
import { FoldSection, FormField, SelectField, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { kuloRest as api } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId as genId, useKeyedAction as useAct } from "../../lib/async-hooks";
import { CapabilitySetupInputs, safeSetupInputError } from "./capability-setup-inputs";
import { FORMAT_ITEMS, splitTags, type ImageConfigurationCardProps as CardProps } from "./image-provider-picker";
import { actionBtn as btn, biOpts, CheckGroup, is409, Note, toggleSetItem, withDefaultOpt } from "./settings-shared-utils";

const FALLBACK_PROFILE: Profile = { formats: [], supportsEdit: false, maxReferences: 0 };
const CLEAR_MODEL = { modelId: "", imageProfile: undefined, defaults: {}, customAdapter: undefined };
const CUSTOM_ADAPTER: CustomImageAdapter = {
  auth: { type: "bearer" }, generate: { path: "images/generations", body: { model: "{{model}}", prompt: "{{prompt}}" } },
  response: { imagesPath: "data", base64Path: "b64_json" },
};
const IDLE_SYNC = { syncing: false, dirty: false, conflict: false };
const ADAPTERS: ReadonlyArray<readonly [Adapter, string, string?]> = [
  ["openai-image", "OpenAI Images"], ["gemini-image", "Gemini Images"],
  ["vertex-image", "Vertex AI Images"], ["custom-image", "自定义接口", "Custom API"],
];
const SOURCES = [
  ["existing", "使用现有连接", "Use existing connection"],
  ["api", "新增 API 连接", "New API connection"],
  ["subscription", "订阅授权", "Subscription authorization"],
] as const;
const BG_OPTS = [["auto", "自动", "Auto"], ["opaque", "不透明", "Opaque"], ["transparent", "透明", "Transparent"]] as const;
const USAGE_SW = [
  ["enabled", "启用模型", "Enable model", true], ["isDefault", "设为默认图像模型", "Set as default image model", false],
  ["allowTaskGeneration", "允许 Kulo 在任务中调用", "Allow Kulo to use in tasks", true],
] as const;
const actErr = (c: unknown) => formatRedactedError(c, t("操作失败，请重试。", "Action failed. Please retry."));
const sameOrigin = (a?: string, b?: string) => {
  try { return !!(a && b) && new URL(a).origin === new URL(b).origin; }
  catch { return false; }
};
const providerAdapter = (p?: Pick<Prov, "api">): Adapter =>
  p?.api === "google-vertex" ? "vertex-image" : p?.api === "google-generative-ai" ? "gemini-image" : "openai-image";
const defaultPreset = (ad: Adapter) => getPreset(ad, ad === "openai-image" ? "gpt-image-2.6-flare" : "gemini-nano-banana-2.1")!;
const officialOk = (ad: Adapter, url?: string) => ad === "gemini-image" || ad === "vertex-image" || sameOrigin(url, "https://api.openai.com");
const fromPreset = (pr: (typeof PRESETS)[number]) => ({ imageProfile: structuredClone(pr.profile), defaults: structuredClone(pr.defaults) });
const presetPatch = (cfg: ImgCfg, pr: (typeof PRESETS)[number], adapter: Adapter, baseUrl?: string): Partial<ImgCfg> => ({
  adapter, baseUrl, modelId: pr.modelId, customAdapter: undefined, ...fromPreset(pr),
  name: !cfg.name || cfg.name === PRESETS.find((i) => i.modelId === cfg.modelId)?.name ? pr.name : cfg.name,
});

export function createImageDraftConfig(ws: Ws): ImgCfg {
  const p = ws.imageSetup?.providers.find((i) => i.authType === "api_key" && i.authenticated && i.imageSupported && i.baseUrl);
  const adapter = providerAdapter(p);
  const pr = defaultPreset(adapter);
  const usePr = !p || officialOk(adapter, p.baseUrl);
  return {
    name: usePr ? pr.name : "", adapter, baseUrl: p?.baseUrl ?? pr.baseUrl, modelId: usePr ? pr.modelId : "",
    credentialProviderId: p?.id ?? null, enabled: true, allowTaskGeneration: true, maxOutputs: 1,
    ...(usePr ? fromPreset(pr) : { defaults: {} }),
  };
}

export function imageConfigFromCapability(ws: Ws, c: Cap): ImgCfg {
  const k = ws.connections.find((i) => i.id === c.connectionId);
  if (!k) throw new Error("图像服务连接不存在。");
  return {
    id: c.id, expectedRevision: c.revision, name: c.name, adapter: k.adapter, baseUrl: k.baseUrl,
    modelId: c.modelId, credentialProviderId: k.credentialProviderId, enabled: c.enabled,
    isDefault: c.isDefault, allowTaskGeneration: c.allowTaskGeneration, maxOutputs: c.maxOutputs,
    imageProfile: c.imageProfile, defaults: c.defaults, routing: c.routing, customAdapter: k.customAdapter,
  };
}

export function reloadImageDraftConfiguration(ws: Ws, d: Draft): ImgCfg {
  if (!d.config.id) return structuredClone(d.config);
  const cap = ws.capabilities.find((i) => i.id === d.config.id);
  if (!cap) throw new Error("此图像模型已被移除，请取消草稿后重新添加。");
  return cap.revision === d.config.expectedRevision ? structuredClone(d.config) : imageConfigFromCapability(ws, cap);
}

export function applyImageModelPreset(cfg: ImgCfg, modelId: string, keepEndpoint = false): ImgCfg {
  const pr = PRESETS.find((i) => i.modelId === modelId);
  if (!pr) return { ...cfg, modelId, imageProfile: undefined, defaults: {} };
  const kv = cfg.adapter === "vertex-image" && pr.adapter === "gemini-image";
  const url = keepEndpoint ? cfg.baseUrl : kv ? "https://aiplatform.googleapis.com/v1" : pr.baseUrl;
  return { ...cfg, ...presetPatch(cfg, pr, kv ? "vertex-image" : pr.adapter, url) };
}

export function mergeImageGenerationParameters(p: ImgParams, ch: Partial<ImgParams>): ImgParams {
  const n = { ...p, ...ch };
  const ok = (f?: string) => f === "png" || f === "webp";
  if (ch.format && n.background === "transparent" && !ok(ch.format)) n.background = "auto";
  if (n.background === "transparent" && !ok(n.format)) n.format = "png";
  if (n.format !== "gif") for (const k of ["frameCount", "frameDurationMs"] as const) delete n[k];
  if (n.format === "svg") n.count = 1;
  else for (const k of ["svgModel", "svgReasoning"] as const) delete n[k];
  if (n.format !== "jpeg" && n.format !== "webp") delete n.outputCompression;
  return n;
}

function ImageJsonField<T>(p: {
  label: string; value: T; onChange: (v: T) => void; disabled: boolean; onValid?: (ok: boolean) => void;
}) {
  const enc = JSON.stringify(p.value, null, 2);
  const [text, setText] = useState(enc);
  const [err, setErr] = useState<string>();
  const ref = useRef({ enc, onValid: p.onValid });
  ref.current.onValid = p.onValid;
  const setOk = (ok: boolean, msg?: string) => {
    setErr(msg);
    p.onValid?.(ok);
  };
  useEffect(() => () => ref.current.onValid?.(true), []);
  useEffect(() => {
    if (enc === ref.current.enc) return;
    ref.current.enc = enc;
    setText(enc);
    setOk(true);
  }, [enc]);
  const onEdit = (next: string) => {
    setText(next);
    try {
      const parsed = JSON.parse(next) as T;
      p.onChange(parsed);
      ref.current.enc = JSON.stringify(parsed, null, 2);
      setOk(true);
    } catch (c) {
      setOk(false, c instanceof SyntaxError ? t("JSON 格式无效", "Invalid JSON") : actErr(c));
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <FormField
        variant="primary" label={p.label} value={text} isDisabled={p.disabled} multiline
        spellCheck={false} autoComplete="off" inputClassName="min-h-28" onChange={onEdit}
      />
      {err && <Note tone="danger" alert>{err}</Note>}
    </div>
  );
}

export function ImageCapabilityFields(p: {
  config: ImgCfg; providers: Prov[]; onChange: (c: ImgCfg) => void; apiKey: string;
  onApiKeyChange: (v: string) => void; canKeepSavedKey?: boolean; disabled?: boolean;
  onValidityChange?: (ok: boolean, f?: string) => void;
}) {
  useI18n();
  const { config: cfg, providers, onChange, disabled = false } = p;
  const credId = cfg.credentialProviderId;
  const isCustom = cfg.adapter === "custom-image";
  const [src, setSrc] = useState<"existing" | "api" | "subscription">(credId ? "existing" : "api");
  const validRef = useRef(p.onValidityChange);
  validRef.current = p.onValidityChange;
  const hit = getPreset(cfg.adapter, cfg.modelId);
  const profile = cfg.imageProfile ?? hit?.profile;
  const params = cfg.defaults ?? {};
  const fmt = params.format;
  const patch = (ch: Partial<ImgCfg>) => onChange({ ...cfg, ...ch });
  const cSet = <K extends keyof ImgCfg>(k: K) => (v: ImgCfg[K]) => patch({ [k]: v });
  const updP = (ch: Partial<ImgParams>) => patch({ defaults: mergeImageGenerationParameters(params, ch) });
  const pSet = <K extends keyof ImgParams>(k: K) => (v: ImgParams[K]) => updP({ [k]: v });
  const updProf = (ch: Partial<Profile>, clear = false) =>
    patch({ imageProfile: { ...(profile ?? FALLBACK_PROFILE), ...ch }, ...(clear ? { defaults: {} } : {}) });
  const routing = (ch: Partial<NonNullable<ImgCfg["routing"]>>) => patch({ routing: { ...cfg.routing, ...ch } });
  const usable = (x: Prov) => x.authType === "api_key" && x.authenticated && (x.imageSupported || isCustom);
  useEffect(() => { if (credId) setSrc("existing"); }, [credId]);
  useEffect(() => { validRef.current?.(src === "api" || (src === "existing" && !!credId), "source"); }, [src, credId]);

  const selectProvider = (id: string) => {
    const pv = providers.find((i) => i.id === id);
    if (!pv?.baseUrl || !usable(pv)) return;
    p.onApiKeyChange("");
    if (isCustom) return patch({ credentialProviderId: id, baseUrl: pv.baseUrl });
    const ad = providerAdapter(pv);
    const pr = getPreset(ad, cfg.modelId) ?? (officialOk(ad, pv.baseUrl) ? defaultPreset(ad) : undefined);
    const keepName = PRESETS.some((i) => i.name === cfg.name) ? "" : cfg.name;
    patch(pr
      ? { credentialProviderId: id, ...presetPatch(cfg, pr, ad, pv.baseUrl) }
      : { adapter: ad, credentialProviderId: id, baseUrl: pv.baseUrl, ...CLEAR_MODEL, name: keepName });
  };
  const autoOpt = (v: string) => ({ value: v, label: v === "auto" ? t("自动", "Auto") : v });
  const grp = (z: string, e: string, body: ReactNode) => <div className="kulo-form-stack"><h3 className="kulo-group-title">{t(z, e)}</h3>{body}</div>;
  const sel = <T extends string>(z: string, e: string, val: T | null, options: readonly SelectOption<T>[], on: (v: T) => void) =>
    <SelectField variant="primary" label={t(z, e)} value={val} isDisabled={disabled} options={options} onChange={on} />;
  const opt = <T extends string = string>(
    label: string, val: T | undefined, items: readonly (T | { value: T; label: string })[],
    on: (v?: T) => void, defLabel = t("模型默认", "Model default"), key?: string,
  ) => (
    <SelectField
      key={key} variant="primary" label={label} value={val ?? "__default"} isDisabled={disabled}
      options={withDefaultOpt(defLabel, items)} onChange={(n) => on(n === "__default" ? undefined : (n as T))}
    />
  );
  const sw = (z: string, e: string, val: boolean, on: (v: boolean) => void) =>
    <SwitchRow key={e} layout="form" label={t(z, e)} isSelected={val} isDisabled={disabled} onChange={on} />;
  const num = (label: string, val: number | undefined, on: (v: number | undefined) => void, min = 1, max = 100, step = 1, key?: string) => (
    <NumberField
      key={key} className="kulo-form-field" variant="primary" value={val ?? NaN} minValue={min} maxValue={max} step={step}
      isDisabled={disabled} onChange={(n) => on(Number.isFinite(n) ? n : undefined)}
    >
      <Label>{label}</Label>
      <NumberField.Group><NumberField.DecrementButton /><NumberField.Input /><NumberField.IncrementButton /></NumberField.Group>
    </NumberField>
  );
  const txt = (
    label: string, val: string, on: (v: string) => void,
    extra?: { key?: string; placeholder?: string; type?: "text" | "url" | "password"; multiline?: boolean; required?: boolean },
  ) => (
    <FormField
      key={extra?.key} variant="primary" label={label} value={val} isDisabled={disabled} multiline={extra?.multiline}
      isRequired={extra?.required} placeholder={extra?.placeholder} type={extra?.type ?? "text"} spellCheck={false}
      autoComplete={extra?.type === "password" ? "new-password" : "off"}
      inputClassName={extra?.multiline ? "min-h-28" : undefined} onChange={on}
    />
  );
  const json = <T,>(z: string, e: string, field: string, val: T, on: (v: T) => void) =>
    <ImageJsonField label={t(z, e)} value={val} disabled={disabled} onValid={(ok) => p.onValidityChange?.(ok, field)} onChange={on} />;
  const customField = (f: ParamDef) => {
    const v = params.custom?.[f.key] ?? f.default;
    const set = (val: string | number | boolean | undefined) => {
      const custom = { ...params.custom };
      if (val === undefined) delete custom[f.key];
      else custom[f.key] = val;
      updP({ custom });
    };
    if (f.enum) {
      return opt(f.label, v === undefined ? undefined : String(v), f.enum.map(String),
        (n) => set(n === undefined ? undefined : f.enum!.find((i) => String(i) === n)), t("默认", "Default"), f.key);
    }
    if (f.type === "boolean") return <SwitchRow key={f.key} layout="form" label={f.label} isSelected={v === true} isDisabled={disabled} onChange={set} />;
    if (f.type === "number") return num(f.label, typeof v === "number" ? v : undefined, set, f.minimum ?? -1e6, f.maximum ?? 1e6, 1, f.key);
    return txt(f.label, typeof v === "string" ? v : "", set, { key: f.key, required: f.required });
  };

  const radio = (
    <RadioGroup
      aria-label={t("接入方式", "Connection method")} value={src} isDisabled={disabled} className="flex flex-wrap gap-3"
      onChange={(v) => {
        if (v !== "existing" && v !== "api" && v !== "subscription") return;
        setSrc(v);
        p.onApiKeyChange("");
        if (v === "api") patch({ credentialProviderId: null });
        else if (v === "existing") {
          const pv = providers.find(usable);
          if (pv) selectProvider(pv.id);
        }
      }}
    >
      {SOURCES.map(([id, z, e]) => (
        <Radio key={id} value={id}><Radio.Content><Radio.Control><Radio.Indicator /></Radio.Control>{t(z, e)}</Radio.Content></Radio>
      ))}
    </RadioGroup>
  );
  if (src === "subscription") {
    return (
      <div className="kulo-form-stack">
        {radio}
        <div className="flex flex-col gap-2" role="status">
          <p className="text-sm">{t("当前订阅授权未提供可接入的生图接口", "No image endpoint is available through current subscription authorization")}</p>
          {providers.filter((x) => x.authType === "oauth").map((x) => (
            <p key={x.id} className="break-words text-xs text-muted">{x.name} · {x.reason ?? t("此授权暂不支持生图", "Image generation is unavailable with this authorization")}</p>
          ))}
        </div>
      </div>
    );
  }
  const exactModel = PRESETS.some((i) => i.modelId === cfg.modelId);
  const q = cfg.modelId.toLowerCase();
  const modelOpts = exactModel ? PRESETS : PRESETS.filter((i) => !q || `${i.modelId} ${i.name}`.toLowerCase().includes(q));
  const singleOut = cfg.adapter === "gemini-image" || cfg.adapter === "vertex-image" || fmt === "svg";
  const pickModel = (id: string) => { if (id !== cfg.modelId) onChange(applyImageModelPreset(cfg, id, src === "existing")); };
  const advBody = profile && (
    <FoldSection title={t("高级设置", "Advanced settings")}>
      {profile.supportsComplexity && opt(t("规划复杂度", "Planning complexity"), params.complexity, ["low", "medium", "high"], pSet("complexity"))}
      {!!profile.thinkingLevels?.length && opt(t("思考强度", "Thinking level"), params.thinkingLevel, profile.thinkingLevels!, pSet("thinkingLevel"))}
      {profile.supportsGrounding && sw("搜索增强", "Search grounding", params.grounding ?? false, pSet("grounding"))}
      {(fmt === "jpeg" || fmt === "webp") && num(t("压缩质量（%）", "Compression quality (%)"), params.outputCompression ?? 100, pSet("outputCompression"), 0)}
      {fmt === "gif" && (
        <div className="kulo-form-grid">
          {num(t("帧数", "Frames"), params.frameCount ?? 9, pSet("frameCount"), 2, 16)}
          {num(t("帧间隔（毫秒）", "Frame duration (ms)"), params.frameDurationMs ?? 200, pSet("frameDurationMs"), 20, 655350, 10)}
        </div>
      )}
      {fmt === "svg" && (
        <>
          {txt(t("矢量创作模型（可选）", "SVG author model (optional)"), params.svgModel ?? "", (m) => updP({ svgModel: m || undefined, ...(m ? {} : { svgReasoning: undefined }) }))}
          {params.svgModel && opt(t("矢量思考强度", "SVG reasoning"), params.svgReasoning, ["none", "minimal", "low", "medium", "high", "xhigh", "max"], pSet("svgReasoning"))}
        </>
      )}
      {(profile.parameters ?? []).map(customField)}
      {json("能力与参数声明（JSON）", "Capability and parameter schema (JSON)", "profile", profile, (pr) => patch({ imageProfile: valProfile(pr) }))}
    </FoldSection>
  );

  return (
    <div className="kulo-form-stack">
      {radio}
      {src === "existing" && (
        <>
          {sel("服务连接", "Service connection", credId ?? null, providers.filter((x) => x.authType === "api_key").map((x) => ({ value: x.id, label: x.name, disabled: !usable(x) })), selectProvider)}
          {!providers.some(usable) && <Note tone="warning">{t("暂无可复用的 API 连接", "No reusable API connections")}</Note>}
        </>
      )}
      <ComboBox
        className="kulo-form-field" variant="primary" inputValue={cfg.modelId} selectedKey={exactModel ? cfg.modelId : null}
        allowsCustomValue menuTrigger="focus" defaultFilter={() => true} isDisabled={disabled} isRequired
        onInputChange={pickModel} onSelectionChange={(id) => { if (id !== null) pickModel(String(id)); }}
      >
        <Label>{t("图像模型", "Image model")}</Label>
        <ComboBox.InputGroup>
          <Input placeholder={t("选择预设或输入模型 ID", "Choose a preset or enter a model ID")} spellCheck={false} />
          <ComboBox.Trigger aria-label={t("展开图像模型预设", "Open image model presets")} />
        </ComboBox.InputGroup>
        <ComboBox.Popover>
          <ListBox renderEmptyState={() => <span className="p-3 text-sm text-muted">{t("使用输入的模型 ID", "Use the entered model ID")}</span>}>
            {modelOpts.map((pr) => (
              <ListBox.Item key={pr.modelId} id={pr.modelId} textValue={pr.modelId}>
                <span className="flex flex-col gap-1"><span>{pr.name}</span><span className="text-xs text-muted">{pr.modelId}</span></span>
                <ListBox.ItemIndicator />
              </ListBox.Item>
            ))}
          </ListBox>
        </ComboBox.Popover>
      </ComboBox>
      {txt(t("显示名称", "Display name"), cfg.name, cSet("name"), { required: true })}
      {src === "api" && (
        <>
          {txt(t("接口地址", "API URL"), cfg.baseUrl ?? "", cSet("baseUrl"), { type: "url", required: true })}
          {cfg.customAdapter?.auth.type !== "none" && txt("API Key", p.apiKey, p.onApiKeyChange, {
            type: "password", placeholder: p.canKeepSavedKey ? t("留空保留已保存的密钥", "Leave blank to keep the saved key") : t("输入 API Key", "Enter an API key"),
          })}
        </>
      )}
      {sel("接口协议", "API protocol", cfg.adapter, biOpts(ADAPTERS), (ad) => {
        const pr = getPreset(ad, cfg.modelId);
        patch({
          adapter: ad, defaults: pr?.defaults ?? {},
          imageProfile: pr?.profile ?? cfg.imageProfile ?? (ad === "custom-image" ? structuredClone(FALLBACK_PROFILE) : undefined),
          customAdapter: ad === "custom-image" ? cfg.customAdapter ?? structuredClone(CUSTOM_ADAPTER) : undefined,
        });
      })}
      {(isCustom || !hit) && grp("模型能力", "Model capabilities", (
        <>
          <CheckGroup label={t("输出格式", "Output formats")} value={(profile ?? FALLBACK_PROFILE).formats} items={FORMAT_ITEMS} variant="primary" disabled={disabled} onChange={(formats) => updProf({ formats }, true)} />
          {sw("支持图片编辑", "Supports image editing", profile?.supportsEdit ?? false, (supportsEdit) => updProf({ supportsEdit }))}
          {num(t("参考图上限", "Reference image limit"), profile?.maxReferences ?? 0, (n) => updProf({ maxReferences: n ?? 0 }), 0, 16)}
        </>
      ))}
      {profile && profile.formats.length > 0 && grp("默认生成参数", "Default generation parameters", (
        <>
          <div className="kulo-form-grid">
            {sel("输出格式", "Output format", fmt ?? profile.formats[0] ?? "png", profile.formats.map((f) => ({ value: f, label: f.toUpperCase() })), pSet("format"))}
            {num(t("图片数量", "Image count"), params.count ?? 1, pSet("count"), 1, singleOut ? 1 : cfg.maxOutputs ?? 1)}
            {!!profile.aspectRatios?.length && opt(t("画面比例", "Aspect ratio"), params.aspectRatio, profile.aspectRatios!.map(autoOpt), pSet("aspectRatio"), t("跟随任务", "Follow task"))}
            {!!profile.sizes?.length && txt(t("图片尺寸", "Image size"), params.size ?? "", (s) => updP({ size: s || undefined }), { placeholder: profile.sizes!.join(" / ") })}
            {!!profile.qualities?.length && sel("渲染质量", "Rendering quality", params.quality ?? "auto", profile.qualities!.map(autoOpt), pSet("quality"))}
            {profile.supportsTransparency && sel("背景", "Background", params.background ?? "auto", biOpts(BG_OPTS), pSet("background"))}
          </div>
          {advBody}
        </>
      ))}
      {isCustom && json("请求与响应映射（JSON）", "Request and response mapping (JSON)", "adapter", cfg.customAdapter ?? CUSTOM_ADAPTER, (a) => patch({ customAdapter: valAdapter(a) }))}
      {grp("使用规则", "Usage rules", (
        <>
          {USAGE_SW.map(([k, z, e, def]) => sw(z, e, cfg[k] ?? def, cSet(k)))}
          {num(t("单次图片上限", "Maximum images per job"), cfg.maxOutputs ?? 1, (n) => patch({ maxOutputs: n ?? 1 }), 1, 8)}
          {txt(t("适用任务", "Preferred tasks"), cfg.routing?.useCases?.join("、") ?? "", (v) => routing({ useCases: splitTags(v) }), {
            placeholder: t("产品图、文字排版、快速草稿", "Product images, typography, quick drafts"),
          })}
          {txt(t("调用偏好", "Model selection guidance"), cfg.routing?.instructions ?? "", (instructions) => routing({ instructions }), { multiline: true })}
        </>
      ))}
    </div>
  );
}

export function ImageCapabilityEditor(p: CardProps) {
  const inc = p.workspace.imageSetup?.draft;
  const mem = useRef<Draft | undefined>(undefined);
  if (inc?.clientId === p.clientId) mem.current = inc;
  const active = mem.current?.clientId === p.clientId ? mem.current : undefined;
  return active ? <SharedImageCapabilityEditor key={`${p.clientId}:${active.id}`} {...p} initial={active} /> : null;
}

function validateBeforeSave(c: ImgCfg, apiKey: string, keepKey: boolean) {
  if (!c.name.trim() || !c.modelId.trim()) throw new Error(t("请填写名称和模型 ID。", "Enter a name and model ID."));
  if (!c.credentialProviderId && !keepKey && c.customAdapter?.auth.type !== "none" && !apiKey.trim()) throw new Error(t("请填写 API Key。", "Enter an API key."));
  const pr = c.imageProfile ?? getPreset(c.adapter, c.modelId)?.profile;
  if (!pr) throw new Error(t("请声明此模型的图像能力。", "Declare this model’s image capabilities."));
  valProfile(pr);
  normParams(c.defaults ?? {}, pr, c.adapter);
  if (c.adapter === "custom-image") valAdapter(c.customAdapter!);
}

export function SharedImageCapabilityEditor({ workspace: ws, clientId: cid, connected, disabled = false, onChanged, onClose, initial }: CardProps & { initial: Draft }) {
  useI18n();
  const act = useAct();
  const m = act.mounted;
  const inc = ws.imageSetup?.draft;
  const [cfg, setCfg] = useState(() => structuredClone(initial.config));
  const [apiKey, setApiKey] = useState("");
  const [sync, setSync] = useState(IDLE_SYNC);
  const [invalid, setInvalid] = useState<Set<string>>(new Set());
  const [savedInput, setSavedInput] = useState<SetupInputRequest>();
  const st = useRef({ shared: initial, cur: cfg, loc: 0, per: 0, fly: null as Promise<Draft> | null }).current;
  const blocked = !connected || disabled || !!act.busy;
  const hasDraft = inc?.clientId === cid && inc.id === st.shared.id;
  const noSave = blocked || invalid.size > 0 || sync.conflict || !hasDraft;
  const capById = (id?: string) => ws.capabilities.find((c) => c.id === id);
  const savedConn = ws.connections.find((c) => c.id === capById(cfg.id)?.connectionId);
  const keepKey = !!(
    savedConn?.hasCredential && !savedConn.credentialProviderId && cfg.credentialProviderId !== null
    && savedConn.adapter === cfg.adapter && sameOrigin(savedConn.baseUrl, cfg.baseUrl)
  );
  const modelChanged = !!(inc?.config.id && capById(inc.config.id)?.revision !== inc.config.expectedRevision);
  const patchSync = (p: Partial<typeof sync>) => setSync((s) => ({ ...s, ...p }));
  const putDraft = (config: ImgCfg, expectedRevision: number) => api.updateImageDraft({ clientId: cid, config, expectedRevision });
  const adoptDraft = (next: Draft) => {
    st.shared = next;
    st.cur = structuredClone(next.config);
    setCfg(st.cur);
    act.setError(undefined);
  };
  const finish = (all?: boolean, close?: boolean) => {
    setApiKey("");
    setSync((s) => (all ? IDLE_SYNC : { ...s, dirty: false }));
    onChanged();
    if (close) onClose?.();
  };
  useEffect(() => { if (!connected) setApiKey(""); }, [connected]);
  useEffect(() => {
    if (!inc || inc.id !== st.shared.id || inc.revision <= st.shared.revision || st.fly) return;
    if (st.loc > st.per || invalid.has("profile") || invalid.has("adapter")) return patchSync({ conflict: true });
    adoptDraft(inc);
  }, [inc]);

  const flush = async (): Promise<Draft> => {
    if (st.fly) return st.fly;
    if (sync.conflict) throw new Error(t("草稿已在其他位置更新，请先载入最新草稿。", "The draft changed elsewhere. Load the latest draft first."));
    if (st.per >= st.loc) return st.shared;
    const job = (async () => {
      if (m.current) patchSync({ syncing: true });
      try {
        while (st.per < st.loc) {
          const v = st.loc;
          st.shared = await putDraft(structuredClone(st.cur), st.shared.revision);
          st.per = v;
        }
        if (m.current) {
          patchSync({ dirty: false });
          onChanged();
        }
        return st.shared;
      } catch (c) {
        if (m.current) {
          act.setError(actErr(c));
          if (is409(c)) patchSync({ conflict: true });
        }
        throw c;
      } finally {
        st.fly = null;
        if (m.current) patchSync({ syncing: false });
      }
    })();
    st.fly = job;
    return job;
  };
  const update = (next: ImgCfg) => {
    st.cur = next;
    ++st.loc;
    setCfg(next);
    patchSync({ dirty: true });
    act.setError(undefined);
    if (!blocked && !sync.conflict) void flush().catch(() => {});
  };
  const runBusy = (kind: "save" | "cancel" | "reload", fn: () => Promise<void>, secret = "") =>
    void act.run(kind, fn, {
      keepError: kind !== "save",
      onError: (_, c) => {
        act.setError(secret ? safeSetupInputError(c, secret) : actErr(c));
        if (kind === "save" && is409(c)) patchSync({ conflict: true });
      },
    });
  const save = () => {
    if (noSave) return;
    runBusy("save", async () => {
      const hasKey = !!apiKey.trim();
      validateBeforeSave(st.cur, apiKey, keepKey);
      if (hasKey && st.cur.credentialProviderId !== null) update({ ...st.cur, credentialProviderId: null });
      const draft = await flush();
      const res = await api.saveImageDraft({ clientId: cid, expectedRevision: draft.revision, commandId: genId("image-save") });
      if (m.current) setSavedInput(res.input);
      if (res.input && hasKey) await api.submitCapabilityInput(res.input.id, { clientId: cid, secret: apiKey });
      if (!m.current) return;
      const done = !res.input || hasKey;
      if (done) setSavedInput(undefined);
      finish(false, done);
    }, apiKey);
  };
  const cancel = () => !blocked && runBusy("cancel", async () => {
    if (st.fly) await st.fly.catch(() => undefined);
    if (hasDraft) await api.deleteImageDraft(cid, st.shared.revision);
    if (m.current) finish(true, true);
  });
  const reload = () => !blocked && inc && hasDraft && runBusy("reload", async () => {
    const next = modelChanged ? await putDraft(reloadImageDraftConfiguration(ws, inc), inc.revision) : inc;
    st.per = ++st.loc;
    adoptDraft(next);
    setInvalid(new Set());
    finish(true);
  });
  if (!hasDraft && !act.busy && !sync.syncing && !savedInput && !sync.dirty && !sync.conflict) return null;
  const heading = initial.config.id ? t("编辑图像模型", "Edit image model") : t("添加图像模型", "Add image model");

  return (
    <Card variant="secondary" className="min-w-0 gap-4 rounded-2xl p-4" aria-label={heading}>
      <Card.Header className="flex-row items-center justify-between gap-2">
        <Card.Title className="text-lg">{heading}</Card.Title>
        <Note>{sync.syncing ? t("同步草稿…", "Syncing draft…") : sync.dirty ? t("未同步", "Not synced") : t("草稿已同步", "Draft synced")}</Note>
      </Card.Header>
      <Card.Content className="flex min-w-0 flex-col gap-4">
        <ImageCapabilityFields
          config={cfg} apiKey={apiKey} canKeepSavedKey={keepKey} providers={ws.imageSetup?.providers ?? []}
          disabled={blocked || !!savedInput} onChange={update} onApiKeyChange={setApiKey}
          onValidityChange={(ok, f = "source") => toggleSetItem(setInvalid, f, !ok)}
        />
        {act.error && <Note tone="danger" alert>{act.error}</Note>}
        {!hasDraft && !act.busy && !savedInput && <Note tone="warning">{t("草稿已在其他位置保存或取消，当前未同步输入已保留。", "The draft was saved or cancelled elsewhere. Your unsynced input is preserved.")}</Note>}
        {sync.conflict && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Note tone="warning">{t("配置已在其他位置更新，当前输入已保留。", "Settings changed elsewhere. Your input is preserved.")}</Note>
            {hasDraft && btn(
              modelChanged ? t("载入最新模型配置", "Load latest model settings") : t("载入最新草稿", "Load latest draft"),
              reload, { variant: "secondary", isDisabled: blocked, isPending: act.busy === "reload" },
            )}
          </div>
        )}
        {savedInput && (
          <CapabilitySetupInputs
            inputs={[savedInput]} clientId={cid} connected={connected} envs={[]} onChanged={onChanged}
            onCompleted={() => {
              setSavedInput(undefined);
              onClose?.();
            }}
          />
        )}
      </Card.Content>
      <Card.Footer className="justify-end gap-2">
        <Button variant="tertiary" isDisabled={blocked} onPress={() => (savedInput ? onClose?.() : cancel())}>{savedInput ? t("关闭", "Close") : t("取消", "Cancel")}</Button>
        {!savedInput && <Button variant="primary" isPending={act.busy === "save"} isDisabled={noSave} onPress={save}>{t("保存模型", "Save model")}</Button>}
      </Card.Footer>
    </Card>
  );
}
