import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Label, Popover, Separator, Spinner, Switch, Tooltip } from "@heroui/react";
import type { KuloSettingsView, MainBrainConfig } from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import {
  buildMainModelChangePatch, buildMainProviderChangePatch, buildMainThinkingChangePatch,
  resolveActiveMainModelSelection, withMainBrainProviderGroup,
} from "../settings/main-brain-provider-options";
import { ModelSelectionFields } from "../settings/model-selection-fields";
import { buildProviderModelGroups, effortLabel } from "../settings/settings-helpers";
import { useProviderCatalog } from "../settings/use-provider-catalog";

type ModelBlockPatch = Omit<Partial<KuloSettingsView["blocks"]["model"]["value"]>, "mainBrain"> & { mainBrain?: MainBrainConfig | null };

export function ConversationModelSettings(p: {
  settings: KuloSettingsView | null; onSettingsUpdated: (settings: KuloSettingsView) => void;
  showProcess: boolean; onShowProcessChange: (show: boolean) => void;
}) {
  const { t, language } = useI18n();
  const [open, setOpen] = useState(false);
  const { providers, loading, error: catalogError, refresh } = useProviderCatalog(p.settings);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!saving && open && document.activeElement === document.body) dialogRef.current?.focus({ preventScroll: true });
  }, [saving, open]);

  const loadError = catalogError ? (catalogError instanceof Error ? catalogError.message : t("加载模型连接失败", "Failed to load model connections")) : undefined;
  const block = p.settings?.blocks.model;
  const groups = useMemo(
    () => (block ? withMainBrainProviderGroup(buildProviderModelGroups(block.value, providers), p.settings?.externalClients, block.value.mainBrain) : []),
    [block, providers, p.settings?.externalClients, language],
  );
  const active = block ? resolveActiveMainModelSelection(block.value) : { providerId: "", modelId: "", thinkingLevel: "medium" as const, isMainBrain: false };
  const activeModel = groups.find((g) => g.providerId === active.providerId)?.models.find((m) => m.id === active.modelId);
  const modelName = activeModel?.name?.trim() || active.modelId.trim();
  const effort = modelName ? effortLabel(active.thinkingLevel, activeModel) : "";
  const summary = modelName ? (effort ? `${modelName} · ${effort}` : modelName) : "";
  const baseLabel = t("模型选择", "Model selection");

  const save = async (patch: ModelBlockPatch) => {
    if (!block || saving) return;
    setSaving(true);
    setSaveError(undefined);
    try {
      const result = await kuloRest.saveSettingsBlock("model", block.revision, { ...block.value, ...patch });
      p.onSettingsUpdated(result.settings);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t("切换模型设置失败", "Failed to change model settings"));
    } finally {
      setSaving(false);
    }
  };

  const handleProviderChange = (next: string) => {
    if (!block) return;
    const patch = buildMainProviderChangePatch(block.value, next, groups, p.settings?.externalClients);
    if (!patch) {
      setSaveError(t("Antigravity 客户端尚未同步可用模型，请先在智能体页面刷新验证。", "No models discovered on the Antigravity client yet. Refresh it in Agents first."));
      return;
    }
    void save(patch as ModelBlockPatch);
  };

  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Tooltip delay={350} isDisabled={open}>
        <Button isIconOnly variant="ghost" aria-label={summary ? `${baseLabel} · ${summary}` : baseLabel}><KuloIcon name="token" size={18} /></Button>
        <Tooltip.Content placement="top">{summary || baseLabel}</Tooltip.Content>
      </Tooltip>
      <Popover.Content placement="top start" className="w-[360px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">
        <Popover.Dialog ref={dialogRef} className="kulo-compact-fields outline-none">
          <div className="flex items-center justify-between gap-2">
            <Popover.Heading className="text-sm font-semibold text-foreground">{baseLabel}</Popover.Heading>
            {saving && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}
          </div>
          <ModelSelectionFields
            layout="compact" groups={groups} providerId={active.providerId} modelId={active.modelId} thinkingLevel={active.thinkingLevel}
            isDisabled={!block || saving} isLoading={loading} onProviderChange={handleProviderChange}
            onModelChange={(id) => {
              const patch = block ? buildMainModelChangePatch(block.value, id, groups) : null;
              if (patch) void save(patch as ModelBlockPatch);
            }}
            onThinkingChange={(level) => { if (block) void save(buildMainThinkingChangePatch(block.value, level) as ModelBlockPatch); }}
          />
          {(saveError || loadError) && (
            <StatusAlert status="danger" action={!saveError ? <Button size="sm" variant="ghost" onPress={() => void refresh()}>{t("重试", "Retry")}</Button> : undefined}>
              {saveError || loadError}
            </StatusAlert>
          )}
          <Separator />
          <Switch className="w-full" isSelected={p.showProcess} onChange={p.onShowProcessChange}>
            <Switch.Content className="kulo-compact-row kulo-compact-row--toggle">
              <Label className="text-sm text-foreground">{t("显示执行过程", "Show execution process")}</Label>
              <Switch.Control><Switch.Thumb /></Switch.Control>
            </Switch.Content>
          </Switch>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
