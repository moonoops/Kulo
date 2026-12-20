import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Tabs } from "@heroui/react";
import {
  redactSecrets as redact, type CapabilitiesWorkspaceSnapshot as Ws,
  type EnvNodeDescriptor as Env, type KuloSettingsView as Settings, type SettingsAssistantContext as Ctx,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useDirtyEffect } from "../../lib/async-hooks";
import { CAPABILITY_VIEWS, capabilityTargetView, type CapabilityView } from "./capability-views";
import { ComputerUseModule } from "./computer-use-module";
import { ImageCapabilitiesPanel } from "./image-capabilities-panel";
import { TabStrip } from "./model-selection-fields";
import { SearchModule } from "./search-module";
import { actionBtn as btn } from "./settings-shared-utils";
import { SkillsModule } from "./skills-module";
import { useSettingsNavigation } from "./use-settings-navigation";
import { VoiceModule } from "./voice-module";

export { capabilityStatusLabel } from "./capability-views";
export { skillStatusLabel } from "./skills-module";
export type CapabilityTarget = NonNullable<Ctx["target"]>;
export type CapabilityAssistantRequest = (target?: CapabilityTarget, prompt?: string) => void;

export function CapabilitiesModule(p: {
  snapshot: Ws | null; settings?: Settings | null; loading: boolean; error: string | null;
  connected: boolean; clientId?: string; requestsDisabled?: boolean; localHost?: boolean;
  envs: Env[]; target?: CapabilityTarget; view?: CapabilityView; onViewChange?: (v: CapabilityView) => void;
  voiceSettingsRequested?: boolean; onRequest: CapabilityAssistantRequest; onRefresh: () => void;
  onDirtyChange?: (dirty: boolean) => void; onOpenModels?: () => void;
}) {
  useI18n();
  const { snapshot: ws, connected, envs, target, onRequest, onRefresh, error, loading, onOpenModels } = p;
  const cid = p.clientId ?? "";
  const reqOff = !!p.requestsDisabled;
  const [localView, setLocalView] = useState<CapabilityView>(() => (p.voiceSettingsRequested ? "voice" : capabilityTargetView(target, ws) ?? "image"));
  const view = p.view ?? localView;
  const [dirtyMap, setDirtyMap] = useState<Record<string, boolean>>({});
  const nav = useSettingsNavigation(Object.values(dirtyMap).some(Boolean));
  useDirtyEffect(Object.values(dirtyMap).some(Boolean), p.onDirtyChange);
  const onViewChange = p.onViewChange;
  const selectView = useCallback((next: CapabilityView) => {
    setLocalView(next);
    onViewChange?.(next);
  }, [onViewChange]);
  const targetView = capabilityTargetView(target, ws);
  const curView = useRef(view);
  curView.current = view;
  useEffect(() => { if (p.voiceSettingsRequested && !p.view) selectView("voice"); }, [p.voiceSettingsRequested, p.view, selectView]);
  useEffect(() => { if (targetView && targetView !== curView.current) nav.navigate(() => selectView(targetView)); }, [target?.kind, target?.id, targetView, selectView]);

  const mark = (k: string) => (v: boolean) => setDirtyMap((c) => (!!c[k] === v ? c : { ...c, [k]: v }));
  const base = { connected, disabled: reqOff, onRefresh };
  const panels: Record<CapabilityView, ReactNode> = {
    image: (
      <ImageCapabilitiesPanel
        workspace={ws} clientId={cid} loading={loading} error={error}
        target={target} onRequest={onRequest} onOpenModels={onOpenModels} {...base}
      />
    ),
    voice: <VoiceModule connected={connected} settings={p.settings} disabled={reqOff} onDirtyChange={mark("voice")} onOpenModels={onOpenModels} />,
    search: <SearchModule snapshot={ws?.search} onDirtyChange={mark("search")} {...base} />,
    computer: (
      <ComputerUseModule
        state={ws ? { revision: ws.revision, computerUse: ws.computerUse ?? { browserEnabled: true, desktopEnabled: true } } : null}
        envs={envs} {...base}
      />
    ),
    skills: (
      <SkillsModule
        snapshot={ws ? { revision: ws.skillRevision, skills: ws.skills } : null}
        localHost={p.localHost} onRequest={onRequest} onDirtyChange={mark("skills")} {...base}
      />
    ),
  };

  const alerts = <>
    {error && (
      <StatusAlert
        status="danger" title={ws ? t("刷新失败", "Refresh failed") : t("加载失败", "Failed to load")}
        action={btn(t("重试", "Retry"), onRefresh, { variant: "secondary", isDisabled: !connected || loading })}
      >
        {redact(error)}
      </StatusAlert>
    )}
    {!connected && <StatusAlert status="warning">{t("与中枢连接已断开", "Disconnected from hub")}</StatusAlert>}
  </>;
  return (
    <section className="@container flex min-w-0 flex-col gap-6" aria-label={t("工具技能", "Tools and skills")}>
      <TabStrip<CapabilityView>
        rootClass="flex min-w-0 flex-col gap-6" selectedKey={view} ariaLabel={t("工具技能视图", "Tools and skills views")}
        items={CAPABILITY_VIEWS.map(({ id, label, englishLabel }) => ({ id, label: t(label, englishLabel) }))}
        onChange={(next) => { if (next !== view) nav.navigate(() => selectView(next)); }}
      >
        {alerts}
        {CAPABILITY_VIEWS.map(({ id }) => <Tabs.Panel key={id} id={id}>{panels[id]}</Tabs.Panel>)}
      </TabStrip>
      <ConfirmDialog
        open={nav.needsConfirmation} title={t("放弃未保存的修改？", "Discard unsaved changes?")}
        confirmLabel={t("放弃修改", "Discard changes")} cancelLabel={t("继续编辑", "Keep editing")} status="warning" onCancel={nav.cancel}
        onConfirm={() => {
          setDirtyMap({});
          nav.discard();
        }}
      />
    </section>
  );
}
