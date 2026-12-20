import { useEffect, useState } from "react";
import { Button, Table } from "@heroui/react";
import type { ImageIntent, ImagePreference as Pref, ImageRoutingRule as Rule, ImageRoutingSettings as Routing } from "@kulo/protocol";
import { FormField, SelectField, SettingsTable, SwitchRow } from "../../components/ui-primitives";
import { kuloRest as api } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId as genId, useKeyedAction as useAct } from "../../lib/async-hooks";
import { FORMAT_ITEMS, splitTags, type ImageConfigurationCardProps as CardProps } from "./image-provider-picker";
import { ActionCard } from "./model-selection-fields";
import { imageModelOptions } from "./option-labels";
import { actionBtn as btn, biOpts, CheckGroup, Note, TableCols, td, withDefaultOpt } from "./settings-shared-utils";

export const DEFAULT_IMAGE_ROUTING: Routing = { mode: "auto", preference: "balanced", instructions: "", rules: [] };
const PREFS: ReadonlyArray<readonly [Pref, string, string]> = [
  ["balanced", "均衡", "Balanced"], ["speed", "速度优先", "Prefer speed"],
  ["quality", "质量优先", "Prefer quality"], ["cost", "成本优先", "Prefer lower cost"],
];
const INTENTS: ReadonlyArray<readonly [ImageIntent, string, string]> = [
  ["generate", "生图", "Generate"], ["edit", "图片编辑", "Edit"],
  ["animate", "动图", "Animation"], ["vector", "矢量图", "Vector"],
];

export function moveImageRoutingRule(rules: Rule[], id: string, dir: -1 | 1): Rule[] {
  const i = rules.findIndex((r) => r.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= rules.length) return rules;
  const next = [...rules];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

export function ImageRoutingEditor({ workspace: ws, connected, disabled = false, onChanged, onClose }: CardProps) {
  useI18n();
  const act = useAct();
  const init = () => ({ cfg: structuredClone(ws.imageRouting ?? DEFAULT_IMAGE_ROUTING), rev: ws.revision, dirty: false, edit: undefined as string | undefined });
  const [st, setSt] = useState(init);
  const { cfg, rev, dirty, edit } = st;
  const stale = ws.revision !== rev;
  const blocked = !connected || disabled || !!act.busy;
  const { records: caps } = imageModelOptions(ws);
  const prefs = biOpts(PREFS);
  const intents = INTENTS.map(([id, z, e]) => ({ id, label: t(z, e) }));
  const update = (next: Routing, nextEdit?: string | null) => {
    setSt((s) => ({ ...s, cfg: next, dirty: true, edit: nextEdit === undefined ? s.edit : nextEdit ?? undefined }));
    act.setError(undefined);
  };
  const cSet = <K extends keyof Routing>(k: K) => (v: Routing[K]) => update({ ...cfg, [k]: v });
  const reset = () => {
    setSt(init());
    act.setError(undefined);
  };
  useEffect(() => { if (!dirty && stale) reset(); }, [ws.imageRouting, ws.revision, dirty, stale]);
  const save = () => {
    if (blocked || !dirty) return;
    void act.run("save", async () => {
      await api.saveImageRouting(cfg, rev, genId("image-routing"));
      setSt((s) => ({ ...s, dirty: false }));
      onChanged();
      onClose?.();
    });
  };
  const rule = cfg.rules.find((r) => r.id === edit);
  const rPatch = (p: Partial<Rule>) => rule && update({ ...cfg, rules: cfg.rules.map((i) => (i.id === rule.id ? { ...rule, ...p } : i)) });
  const rSet = <K extends keyof Rule>(k: K) => (v: Rule[K]) => rPatch({ [k]: v });
  const move = (id: string, dir: -1 | 1) => () => update({ ...cfg, rules: moveImageRoutingRule(cfg.rules, id, dir) });
  const match = (r: Rule) => [
    ...(r.intents ?? []).map((id) => intents.find((i) => i.id === id)?.label ?? id),
    ...(r.formats ?? []).map((f) => f.toUpperCase()), ...(r.keywords ?? []),
  ].join(" · ") || t("所有任务", "All tasks");
  const addRule = () => {
    const id = genId("image-rule");
    const capId = caps.find((i) => i.enabled)?.id ?? caps[0]!.id;
    update({ ...cfg, rules: [...cfg.rules, { id, name: t("新规则", "New rule"), capabilityId: capId, enabled: true }] }, id);
  };
  const actBtn = (zh: string, en: string, aZh: string, aEn: string, fn: () => void, off?: boolean) => (
    <Button key={en} size="sm" variant="ghost" aria-label={t(aZh, aEn)} isDisabled={blocked || off} onPress={fn}>
      {t(zh, en)}
    </Button>
  );
  const footer = (
    <>
      {onClose && <Button variant="tertiary" isDisabled={!!act.busy} onPress={onClose}>{t("关闭", "Close")}</Button>}
      <Button variant="primary" isPending={!!act.busy} isDisabled={blocked || !dirty || stale} onPress={save}>
        {t("保存规则", "Save rules")}
      </Button>
    </>
  );

  return (
    <ActionCard title={t("调用规则", "Selection rules")} ariaLabel={t("图像模型调用规则", "Image model selection rules")} footer={footer}>
      <SelectField
        variant="primary" label={t("模型选择", "Model selection")} value={cfg.mode} isDisabled={blocked} onChange={cSet("mode")}
        options={[
          { value: "auto", label: t("由 Kulo 自动判断", "Let Kulo choose") },
          { value: "default", label: t("始终使用默认模型", "Always use the default model") },
        ]}
      />
      <SelectField
        variant="primary" label={t("默认偏好", "Default preference")} value={cfg.preference}
        isDisabled={blocked || cfg.mode !== "auto"} options={prefs} onChange={cSet("preference")}
      />
      <FormField
        variant="primary" label={t("选择偏好", "Selection guidance")} value={cfg.instructions} isDisabled={blocked}
        multiline spellCheck={false} inputClassName="min-h-28" onChange={cSet("instructions")}
        placeholder={t("例如：文字较多的海报优先用 Sunburst", "For example: prefer Sunburst for posters with lots of text")}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="kulo-group-title">{t("指定规则", "Specific rules")}</h3>
        {btn(t("添加规则", "Add rule"), addRule, { isDisabled: blocked || !caps.length || cfg.mode !== "auto" })}
      </div>
      {cfg.rules.length > 0 && (
        <SettingsTable
          ariaLabel={t("图像调用规则列表", "Image selection rule list")} wide
          columns={<TableCols cols={[
            ["rule", t("规则", "Rule"), "primary", true], ["model", t("模型", "Model"), "primary"],
            ["matches", t("匹配", "Matches"), "detail"], ["actions", t("操作", "Actions"), "actions"],
          ]} />}
        >
          {cfg.rules.map((r, idx) => (
            <Table.Row key={r.id} id={r.id} textValue={r.name}>
              {td("primary", (
                <div className="kulo-settings-table-stack">
                  <span className="kulo-item-title">{r.name}</span>
                  {!r.enabled && <span className="kulo-item-description">{t("已停用", "Disabled")}</span>}
                </div>
              ))}
              {td("primary", (
                <span className="break-words text-sm">{caps.find((c) => c.id === r.capabilityId)?.name ?? t("模型已移除", "Model removed")}</span>
              ))}
              {td("detail", <span className="break-words text-sm text-muted">{match(r)}</span>)}
              {td("actions", (
                <div className="kulo-settings-table-action-group">
                  {actBtn("编辑", "Edit", `编辑规则${r.name}`, `Edit rule ${r.name}`,
                    () => setSt((s) => ({ ...s, edit: s.edit === r.id ? undefined : r.id })))}
                  {actBtn("上移", "Up", `上移规则${r.name}`, `Move rule ${r.name} up`, move(r.id, -1), idx === 0)}
                  {actBtn("下移", "Down", `下移规则${r.name}`, `Move rule ${r.name} down`, move(r.id, 1), idx === cfg.rules.length - 1)}
                  {actBtn("移除", "Remove", `移除规则${r.name}`, `Remove rule ${r.name}`,
                    () => update({ ...cfg, rules: cfg.rules.filter((i) => i.id !== r.id) }, edit === r.id ? null : undefined))}
                </div>
              ))}
            </Table.Row>
          ))}
        </SettingsTable>
      )}
      {rule && (
        <div className="kulo-form-stack rounded-xl bg-surface-secondary p-4" aria-label={t("编辑调用规则", "Edit selection rule")}>
          <FormField variant="primary" label={t("规则名称", "Rule name")} value={rule.name} isDisabled={blocked} spellCheck={false} onChange={rSet("name")} />
          <SelectField
            variant="primary" label={t("使用模型", "Use model")} value={rule.capabilityId}
            isDisabled={blocked} options={caps.map((c) => ({ value: c.id, label: c.name }))} onChange={rSet("capabilityId")}
          />
          <CheckGroup label={t("任务类型", "Task type")} value={rule.intents ?? []} items={intents} disabled={blocked} onChange={rSet("intents")} />
          <FormField
            variant="primary" label={t("关键词", "Keywords")} value={rule.keywords?.join("、") ?? ""}
            isDisabled={blocked} spellCheck={false} onChange={(v) => rPatch({ keywords: splitTags(v) })}
          />
          <CheckGroup label={t("输出格式", "Output formats")} value={rule.formats ?? []} disabled={blocked} items={FORMAT_ITEMS} onChange={rSet("formats")} />
          <SelectField
            variant="primary" label={t("任务偏好", "Task preference")} value={rule.preference ?? "__default"}
            isDisabled={blocked} options={withDefaultOpt(t("不限", "Any"), prefs)}
            onChange={(n) => rSet("preference")(n === "__default" ? undefined : (n as Pref))}
          />
          <SwitchRow layout="form" label={t("启用规则", "Enable rule")} isSelected={rule.enabled} isDisabled={blocked} onChange={rSet("enabled")} />
        </div>
      )}
      {act.error && <Note tone="danger" alert>{act.error}</Note>}
      {dirty && stale && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Note tone="warning">{t("图像配置已有更新，当前修改已保留。", "Image settings changed elsewhere. Your edits are preserved.")}</Note>
          {btn(t("载入最新规则", "Load latest rules"), reset, { variant: "secondary" })}
        </div>
      )}
    </ActionCard>
  );
}
