import { useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { Button, Checkbox, CheckboxGroup, Input, Label, NumberField, TextField } from "@heroui/react";
import { redactSecrets as redact, type CapabilitiesWorkspaceSnapshot as Ws, type ImageModelCandidate as Cand, type ImageModelDiscovery as Disc, type MediaOutputFormat as Fmt } from "@kulo/protocol";
import { SelectField } from "../../components/ui-primitives";
import { kuloRest as api } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId as genId } from "../../lib/async-hooks";
import { ActionCard } from "./model-selection-fields";
import { actionBtn as btn, checkItem, FormField, useKeyedAction as useAct } from "./settings-shared-utils";

export interface ImageConfigurationCardProps {
  workspace: Ws; clientId: string; connected: boolean; disabled?: boolean; onChanged: () => void; onClose?: () => void;
}
type FBase = { label: string; disabled?: boolean };
const NOTE_CLS = {
  muted: "text-xs text-muted",
  warning: "break-words text-xs text-warning",
  danger: "break-words text-xs text-danger",
} as const;
const IMAGE_FORMATS: Fmt[] = ["png", "jpeg", "webp", "gif", "svg"];
export const FORMAT_ITEMS = IMAGE_FORMATS.map((id) => ({ id, label: id.toUpperCase() }));
export const biOpts = <T extends string>(xs: ReadonlyArray<readonly [T, string, string?]>) =>
  xs.map(([value, z, e]) => ({ value, label: e ? t(z, e) : z }));
export const cloneJson = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export const splitTags = (v: string) => v.split(/[,，、\n]/).map((i) => i.trim()).filter(Boolean);
export const imageCommandId = (op: string) => genId(`image-${op}`);
export const imageActionError = (c: unknown) =>
  redact(c instanceof Error ? c.message : t("操作失败，请重试。", "Action failed. Please retry."));

export const toggleSet = (set: Dispatch<SetStateAction<Set<string>>>, id: string, on: boolean) => set((p) => {
  const n = new Set(p);
  if (on) n.add(id);
  else n.delete(id);
  return n;
});

export const Note = ({ tone = "muted", alert, children }: { tone?: keyof typeof NOTE_CLS; alert?: boolean; children: ReactNode }) => (
  <p className={NOTE_CLS[tone]} role={alert ? "alert" : "status"}>{children}</p>
);

export const ConflictRow = ({ text, action }: { text: string; action?: ReactNode }) => (
  <div className="flex flex-wrap items-center justify-between gap-2"><Note tone="warning">{text}</Note>{action}</div>
);

export const ImageText = (p: FBase & {
  value: string; onChange: (v: string) => void; multiline?: boolean; required?: boolean; placeholder?: string; type?: "text" | "url" | "password";
}) => (
  <FormField
    variant="primary" label={p.label} value={p.value} onChange={p.onChange} isDisabled={p.disabled} multiline={p.multiline}
    isRequired={p.required} placeholder={p.placeholder} type={p.type ?? "text"} spellCheck={false}
    autoComplete={p.type === "password" ? "new-password" : "off"} inputClassName={p.multiline ? "min-h-28" : undefined}
  />
);

export const ImageNumber = (p: FBase & {
  value: number | undefined; onChange: (v: number | undefined) => void; minimum?: number; maximum?: number; step?: number;
}) => (
  <NumberField
    className="kulo-form-field" variant="primary" value={p.value ?? NaN} minValue={p.minimum ?? 1}
    maxValue={p.maximum ?? 100} step={p.step ?? 1} isDisabled={p.disabled}
    onChange={(n) => p.onChange(Number.isFinite(n) ? n : undefined)}
  >
    <Label>{p.label}</Label>
    <NumberField.Group><NumberField.DecrementButton /><NumberField.Input /><NumberField.IncrementButton /></NumberField.Group>
  </NumberField>
);

export const ImageCheckGroup = <T extends string>(p: FBase & {
  value: T[]; items: readonly { id: T; label: string }[]; variant?: "primary" | "secondary"; onChange: (v: T[]) => void;
}) => (
  <CheckboxGroup className="kulo-form-field" value={p.value} isDisabled={p.disabled} onChange={(v) => p.onChange(v as T[])}>
    <Label>{p.label}</Label>
    <div className="flex flex-wrap gap-3">{p.items.map((i) => checkItem({ key: i.id, value: i.id, variant: p.variant, children: i.label }))}</div>
  </CheckboxGroup>
);

export const OptSelect = <T extends string = string>(p: FBase & {
  value?: T; defaultLabel: string; items: readonly (T | { value: T; label: string })[]; onChange: (v?: T) => void;
}) => (
  <SelectField
    variant="primary" label={p.label} value={p.value ?? "__default"} isDisabled={p.disabled}
    options={[{ value: "__default", label: p.defaultLabel }, ...p.items.map((i) => (typeof i === "string" ? { value: i, label: i } : i))]}
    onChange={(n) => p.onChange(n === "__default" ? undefined : (n as T))}
  />
);

export const selectableImageCandidateIds = (disc: Disc, sel: Iterable<string>) => {
  const ok = new Set(disc.candidates.filter((c) => !c.alreadyAdded && !c.needsConfiguration).map((c) => c.id));
  return [...new Set(sel)].filter((id) => ok.has(id));
};

export async function prepareImageCandidateDraft(ws: Ws, clientId: string, c: Cand) {
  if (ws.imageSetup?.draft?.clientId === clientId) throw new Error(t("请先保存或取消当前图像草稿。", "Save or cancel the current image draft first."));
  const { adapter, modelId, name, baseUrl, providerId, imageProfile, defaults, customAdapter } = c;
  return api.updateImageDraft({
    clientId,
    config: { adapter, modelId, name, baseUrl, credentialProviderId: providerId, imageProfile, defaults, customAdapter, enabled: true, maxOutputs: 1, allowTaskGeneration: true },
  });
}

export const ImageProviderPicker = (props: ImageConfigurationCardProps) => <OwnedPicker key={props.clientId} {...props} />;

function OwnedPicker({ workspace: ws, clientId: cid, connected, disabled = false, onChanged, onClose }: ImageConfigurationCardProps) {
  useI18n();
  const inc = ws.imageSetup?.discovery;
  const [disc, setDisc] = useState(inc?.clientId === cid ? inc : undefined);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const [autoUse, setAutoUse] = useState(true);
  const [res, setRes] = useState<{ errs: string[]; added?: number }>({ errs: [] });
  const act = useAct();
  const { busy, mounted: m } = act;
  const booted = useRef(false);
  const blocked = !connected || disabled || !!busy || !cid;
  const run = (k: string, fn: () => Promise<unknown>) => {
    if (blocked) return;
    void act.run(k, async () => {
      await fn();
      if (m.current) onChanged();
    });
  };
  useEffect(() => { if (inc?.clientId === cid) setDisc((p) => (!p || inc.createdAt >= p.createdAt ? inc : p)); }, [inc, cid]);

  const search = () => run("discover", async () => {
    setRes({ errs: [] });
    const next = await api.discoverImageModels(cid);
    if (!m.current) return;
    setDisc(next);
    setSel(new Set());
  });
  useEffect(() => {
    if (disc || !connected || !cid || disabled || booted.current) return;
    booted.current = true;
    search();
  }, [connected, cid, disabled, disc]);

  const term = q.trim().toLocaleLowerCase();
  const list = (disc?.candidates ?? []).filter((c) => !term || `${c.name} ${c.modelId} ${c.providerName}`.toLocaleLowerCase().includes(term));
  const ids = disc ? selectableImageCandidateIds(disc, sel) : [];
  const importSel = () => {
    if (!disc || !ids.length) return;
    run("import", async () => {
      setRes((p) => ({ ...p, errs: [] }));
      const out = await api.importImageModels({
        clientId: cid, discoveryId: disc.id, candidateIds: ids, commandId: imageCommandId("import"), allowTaskGeneration: autoUse,
      });
      if (!m.current) return;
      const fail = new Set(out.errors.map((i) => i.candidateId));
      const ok = new Set(ids.filter((id) => !fail.has(id)));
      setDisc({ ...disc, candidates: disc.candidates.map((c) => (ok.has(c.id) ? { ...c, alreadyAdded: true } : c)) });
      setSel(new Set(ids.filter((id) => fail.has(id))));
      setRes({
        errs: out.errors.map((i) => `${disc.candidates.find((c) => c.id === i.candidateId)?.name ?? t("图像模型", "Image model")}：${redact(i.error)}`),
        added: new Set(out.added.map((c) => `${c.connectionId}:${c.modelId}`)).size,
      });
    });
  };
  const footer = (
    <>
      {onClose && <Button variant="tertiary" size="sm" isDisabled={!!busy} onPress={onClose}>{t("关闭", "Close")}</Button>}
      {btn(t("重新搜索", "Search again"), search, { isPending: busy === "discover", isDisabled: blocked })}
      {btn(t(`添加所选（${ids.length}）`, `Add selected (${ids.length})`), importSel, { variant: "primary", isPending: busy === "import", isDisabled: blocked || !ids.length })}
    </>
  );

  return (
    <ActionCard title={t("选择图像模型", "Choose image models")} footer={footer} ariaLabel={t("从已有供应商添加图像模型", "Add image models from existing providers")}>
      <TextField className="kulo-context-field" variant="primary" value={q} onChange={setQ} isDisabled={busy === "import"}>
        <Label className="sr-only">{t("搜索图像模型", "Search image models")}</Label>
        <Input type="search" placeholder={t("搜索模型或供应商", "Search models or providers")} />
      </TextField>
      {busy === "discover" && <Note>{t("正在读取供应商模型…", "Reading provider models…")}</Note>}
      {disc && busy !== "discover" && !list.length && (
        <p className="text-sm">{disc.candidates.length ? t("没有匹配的模型", "No matching models") : t("未发现可添加的图像模型", "No image models found")}</p>
      )}
      <div className="scrollbar flex max-h-96 min-w-0 flex-col gap-2 overflow-y-auto" role="group" aria-label={t("可添加的图像模型", "Available image models")}>
        {list.map((c) => {
          const needCfg = !!c.needsConfiguration;
          const tag = c.alreadyAdded ? t("已添加", "Added") : needCfg ? t("需配置接口", "Configure API") : "";
          return (
            <div key={c.id} className="flex min-w-0 items-start gap-2">
              <Checkbox
                className="min-w-0 flex-1" variant="primary" isSelected={sel.has(c.id) && !needCfg}
                isDisabled={blocked || c.alreadyAdded || needCfg} onChange={(on) => toggleSet(setSel, c.id, on)}
              >
                <Checkbox.Content className="items-start">
                  <Checkbox.Control className="mt-1"><Checkbox.Indicator /></Checkbox.Control>
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="kulo-item-title break-words">{c.name}</span>
                    <span className="kulo-item-description break-words">{[c.providerName, c.modelId, tag].filter(Boolean).join(" · ")}</span>
                    {needCfg && c.configurationReason && <span className="text-xs text-muted">{redact(c.configurationReason)}</span>}
                  </span>
                </Checkbox.Content>
              </Checkbox>
              {needCfg && !c.alreadyAdded && btn(
                t("配置", "Configure"), () => run("configure", () => prepareImageCandidateDraft(ws, cid, c)),
                { variant: "secondary", ariaLabel: t(`配置${c.name}`, `Configure ${c.name}`), isDisabled: blocked },
              )}
            </div>
          );
        })}
      </div>
      {checkItem({ variant: "primary", isSelected: autoUse, onChange: setAutoUse, isDisabled: blocked, children: t("允许 Kulo 按需调用所选模型", "Allow Kulo to use selected models as needed") })}
      {disc?.errors.map((f) => <Note key={f.providerId} tone="warning">{f.providerName}：{redact(f.error)}</Note>)}
      {[...(act.error ? [act.error] : []), ...res.errs].map((m) => <Note key={m} tone="danger" alert>{m}</Note>)}
      {!!res.added && <Note>{t(`已添加 ${res.added} 个图像模型`, `Added ${res.added} image models`)}</Note>}
    </ActionCard>
  );
}
