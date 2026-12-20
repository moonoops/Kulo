import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Tabs } from "@heroui/react";
import {
  redactSecrets as redact, type CapabilitiesWorkspaceSnapshot as Ws,
  type EnvNodeDescriptor as Env, type KuloSettingsView as Settings, type SettingsAssistantContext as Ctx,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, SelectField, SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { kuloRest as api } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { generateClientId as genId, useDirtyEffect, useKeyedAction as useAct } from "../../lib/async-hooks";
import { CAPABILITY_VIEWS, capabilityTargetView, hasToolOptions, type CapabilityView } from "./capability-views";
import { ComputerUseModule } from "./computer-use-module";
import { CapRow, ImageCapabilitiesPanel } from "./image-capabilities-panel";
import { TabStrip } from "./model-selection-fields";
import { SearchModule } from "./search-module";
import { SettingsSection } from "./settings-layout";
import { actionBtn as btn, emptyTableState as emptyState, modalFooter as mFooter, onSubmitForm as onForm, TableCols } from "./settings-shared-utils";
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
  section?: "capabilities" | "toolOptions" | "skills"; onOpenAdvanced?: () => void;
  envs: Env[]; target?: CapabilityTarget; view?: CapabilityView; onViewChange?: (v: CapabilityView) => void;
  voiceSettingsRequested?: boolean; onRequest: CapabilityAssistantRequest; onRefresh: () => void;
  onDirtyChange?: (dirty: boolean) => void; onOpenModels?: () => void;
}) {
  useI18n();
  const { snapshot: ws, connected, envs, target, onRequest, onRefresh, error, loading, onOpenModels } = p;
  const cid = p.clientId ?? "";
  const reqOff = !!p.requestsDisabled;
  const flowFormId = useId();
  const [localView, setLocalView] = useState<CapabilityView>(() => (p.voiceSettingsRequested ? "voice" : capabilityTargetView(target, ws) ?? "image"));
  const view = p.view ?? localView;
  const simple = p.section === "capabilities";
  const views = CAPABILITY_VIEWS.filter(({ id }) => p.section === "skills" ? id === "skills"
    : p.section === "toolOptions" ? hasToolOptions(id) : !simple || id !== "skills");
  const [dirtyMap, setDirtyMap] = useState<Record<string, boolean>>({});
  const [flowEnv, setFlowEnv] = useState<string | null>(null);
  const flow = useAct(t("连接 Google Flow 失败，请重试。", "Failed to connect Google Flow. Please retry."));
  const flowBtn = useRef<HTMLButtonElement>(null);
  const flowBusy = !!flow.busy;
  const flowOff = !connected || flowBusy || !cid;
  const open = flowEnv !== null;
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

  const flowDevs = envs.filter((e) => e.online && e.executionKind !== "native-device" && e.capabilities.includes("flow-browser"));
  const connectFlow = (envId: string) => {
    if (!connected || !cid) return;
    void flow.run("flow", async () => {
      const res = await api.connectGoogleFlow({ clientId: cid, envId, commandId: genId("flow") });
      if (!flow.mounted.current) return;
      setFlowEnv(null);
      onRefresh();
      onRequest({ kind: "capability", id: res.capability.id });
    });
  };
  const startFlow = () => {
    if (flowOff) return;
    flow.setError(undefined);
    if (!flowDevs.length) return flow.setError(t("暂无支持 Google Flow 的在线电脑设备。", "No online computer supports Google Flow."));
    if (flowDevs.length === 1) return connectFlow(flowDevs[0]!.id);
    setFlowEnv(flowDevs[0]!.id);
  };
  const mark = (k: string) => (v: boolean) => setDirtyMap((c) => (!!c[k] === v ? c : { ...c, [k]: v }));
  const base = { connected, disabled: reqOff, onRefresh };
  const panels: Record<CapabilityView, ReactNode> = {
    image: (
      <ImageCapabilitiesPanel
        simple={simple} workspace={ws} clientId={cid} loading={loading} error={error}
        target={target} onRequest={onRequest} onOpenModels={onOpenModels} {...base}
      />
    ),
    voice: <VoiceModule simple={simple} connected={connected} settings={p.settings} disabled={reqOff} onDirtyChange={mark("voice")} onOpenModels={onOpenModels} />,
    video: (
      <SettingsSection
        title={t("视频连接", "Video connections")}
        action={btn(t("连接 Google Flow", "Connect Google Flow"), startFlow, {
          variant: "secondary", btnRef: flowBtn, isPending: flowBusy && !open, isDisabled: flowOff,
        })}
      >
        {flow.error && !open && <StatusAlert status="danger">{flow.error}</StatusAlert>}
        <SettingsTable
          ariaLabel={t("视频连接列表", "Video connections")} className="kulo-capabilities-table"
          emptyState={emptyState({ hasData: !!ws, connected, error, emptyLabel: t("尚未连接 Google Flow", "Google Flow is not connected") })}
          columns={<TableCols cols={[
            ["name", t("连接", "Connection"), "primary", true], ["details", t("设备", "Device"), "detail"],
            ["status", t("状态", "Status"), "status"], ["actions", t("操作", "Actions"), "actions"],
          ]} />}
        >
          {(ws?.capabilities ?? []).filter((c) => c.kind === "video").map((cap) => {
            const conn = ws?.connections.find((i) => i.id === cap.connectionId);
            const isFlow = conn?.adapter === "flow-browser";
            const dev = isFlow ? envs.find((e) => e.id === conn.browserEnvId)?.name ?? conn.browserEnvId : undefined;
            return (
              <CapRow
                key={cap.id} cap={cap} detail={dev ?? "—"} target={target}
                sub={isFlow ? t("Google Flow · 会员网页", "Google Flow · subscription website") : cap.modelId}
                err={cap.error ? redact(cap.error) : undefined} disabled={!connected || reqOff} onRequest={onRequest}
              />
            );
          })}
        </SettingsTable>
      </SettingsSection>
    ),
    search: <SearchModule simple={simple} snapshot={ws?.search} onDirtyChange={mark("search")} {...base} />,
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
  if (p.section === "skills") return <>{alerts}{panels.skills}</>;
  return (
    <section className="@container flex min-w-0 flex-col gap-6" aria-label={t("工具技能", "Tools and skills")}>
      <TabStrip<CapabilityView>
        rootClass="flex min-w-0 flex-col gap-6" selectedKey={view} ariaLabel={t("工具技能视图", "Tools and skills views")}
        items={views.map(({ id, label, englishLabel }) => ({ id, label: t(label, englishLabel) }))}
        onChange={(next) => { if (next !== view) nav.navigate(() => selectView(next)); }}
      >
        {alerts}
        {views.map(({ id }) => <Tabs.Panel key={id} id={id}>{panels[id]}</Tabs.Panel>)}
      </TabStrip>
      {simple && p.onOpenAdvanced && hasToolOptions(view) &&
        <div>{btn(t("工具参数", "Tool settings"), p.onOpenAdvanced, { variant: "secondary" })}</div>}
      <AppModal
        open={open} onClose={() => { if (!flowBusy) setFlowEnv(null); }} busy={flowBusy} size="sm"
        title={t("连接 Google Flow", "Connect Google Flow")} returnFocusTo={flowBtn} bodyClassName="flex min-w-0 flex-col gap-4"
        footer={mFooter({
          formId: flowFormId, confirmLabel: t("连接", "Connect"), busy: flowBusy, pending: flowBusy,
          confirmDisabled: !connected || flowBusy || !flowEnv, onCancel: () => setFlowEnv(null),
        })}
      >
        <form id={flowFormId} className="kulo-form-stack" onSubmit={onForm(() => { if (flowEnv) connectFlow(flowEnv); })}>
          <SelectField
            label={t("选择设备", "Choose device")} value={flowEnv || null} isDisabled={flowBusy}
            options={flowDevs.map((e) => ({ value: e.id, label: e.name }))} onChange={setFlowEnv}
          />
          {flow.error && <StatusAlert status="danger">{flow.error}</StatusAlert>}
        </form>
      </AppModal>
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
