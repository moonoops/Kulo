import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Label, Popover, Separator, Spinner, Switch, Tooltip } from "@heroui/react";
import type { KuloSettingsView, MainBrainConfig } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, useAsyncAction } from "../../lib/async-hooks";
import {
  buildMainModelChangePatch, buildMainProviderChangePatch, buildMainThinkingChangePatch,
  resolveActiveMainModelSelection, withMainBrainProviderGroup,
} from "../settings/main-brain-provider-options";
import { ModelSelectionFields } from "../settings/model-selection-fields";
import { buildProviderModelGroups, effortLabel } from "../settings/settings-helpers";
import { useProviderCatalog } from "../settings/use-provider-catalog";
import { ErrAlert, focusEl, icon } from "./topic-row";

type Patch = Omit<Partial<KuloSettingsView["blocks"]["model"]["value"]>, "mainBrain"> & { mainBrain?: MainBrainConfig | null };

export function ConversationModelSettings(p: {
  settings: KuloSettingsView | null; onSettingsUpdated: (settings: KuloSettingsView) => void;
  showProcess: boolean; onShowProcessChange: (show: boolean) => void;
}) {
  const { t, language } = useI18n();
  const [open, setOpen] = useState(false);
  const { providers, loading, error: cErr, refresh } = useProviderCatalog(p.settings);
  const dlg = useRef<HTMLElement>(null);
  const blk = p.settings?.blocks.model;
  const save = useAsyncAction(async (patch: Patch) => {
    if (blk) p.onSettingsUpdated((await kuloRest.saveSettingsBlock("model", blk.revision, { ...blk.value, ...patch })).settings);
  }, { fallbackError: t("切换模型设置失败", "Failed to change model settings") });
  useEffect(() => { if (!save.busy && open) focusEl(dlg.current, true); }, [save.busy, open]);
  const lErr = cErr ? formatRedactedError(cErr, t("加载模型连接失败", "Failed to load model connections")) : undefined;
  const grps = useMemo(
    () => (blk ? withMainBrainProviderGroup(buildProviderModelGroups(blk.value, providers), p.settings?.externalClients, blk.value.mainBrain) : []),
    [blk, providers, p.settings?.externalClients, language],
  );
  const act = blk ? resolveActiveMainModelSelection(blk.value) : { providerId: "", modelId: "", thinkingLevel: "medium" as const, isMainBrain: false };
  const mdl = grps.find((g) => g.providerId === act.providerId)?.models.find((m) => m.id === act.modelId);
  const nm = mdl?.name?.trim() || act.modelId.trim();
  const sum = nm ? [nm, effortLabel(act.thinkingLevel, mdl)].filter(Boolean).join(" · ") : "";
  const lbl = t("模型选择", "Model selection");
  const apply = (x: Patch | null) => { if (x) void save.run(x); };
  const onProv = (next: string) => {
    if (!blk) return;
    const patch = buildMainProviderChangePatch(blk.value, next, grps, p.settings?.externalClients);
    if (patch) void save.run(patch as Patch);
    else save.setError(t("Antigravity 客户端尚未同步可用模型，请先在智能体页面刷新验证。", "No models discovered on the Antigravity client yet. Refresh it in Agents first."));
  };
  const body = (
    <Popover.Dialog ref={dlg} className="kulo-compact-fields outline-none">
      <div className="flex items-center justify-between gap-2">
        <Popover.Heading className="text-sm font-semibold text-foreground">{lbl}</Popover.Heading>
        {save.busy && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}
      </div>
      <ModelSelectionFields layout="compact" groups={grps} providerId={act.providerId} modelId={act.modelId} thinkingLevel={act.thinkingLevel}
        isDisabled={!blk || save.busy} isLoading={loading} onProviderChange={onProv}
        onModelChange={(id) => blk && apply(buildMainModelChangePatch(blk.value, id, grps) as Patch | null)}
        onThinkingChange={(lvl) => blk && apply(buildMainThinkingChangePatch(blk.value, lvl) as Patch)} />
      {(save.error || lErr) && <ErrAlert msg={save.error || lErr} retry={!save.error ? () => void refresh() : undefined} />}
      <Separator />
      <Switch className="w-full" isSelected={p.showProcess} onChange={p.onShowProcessChange}>
        <Switch.Content className="kulo-compact-row kulo-compact-row--toggle">
          <Label className="text-sm text-foreground">{t("显示执行过程", "Show execution process")}</Label><Switch.Control><Switch.Thumb /></Switch.Control>
        </Switch.Content>
      </Switch>
    </Popover.Dialog>
  );
  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Tooltip delay={350} isDisabled={open}>
        <Button isIconOnly variant="ghost" aria-label={sum ? `${lbl} · ${sum}` : lbl}>{icon("token", 18)}</Button>
        <Tooltip.Content placement="top">{sum || lbl}</Tooltip.Content>
      </Tooltip>
      <Popover.Content placement="top start" className="w-[360px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">{body}</Popover.Content>
    </Popover>
  );
}
