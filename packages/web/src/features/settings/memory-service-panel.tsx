import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Disclosure, Input, Label, Spinner, Switch, TextField } from "@heroui/react";
import {
  redactSecrets, type HindsightAccessMode, type HindsightProbeResult, type KuloSettingsView,
  type MemoryConnectionUpdateRequest, type MemoryServiceSnapshot as Snap, type ProviderCatalogItem,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SecretField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId, usePolling } from "../../lib/async-hooks";
import { BuiltinMemorySection } from "./builtin-memory-section";
import { safeSetupInputError } from "./capability-setup-inputs";
import { MemoryModelFields } from "./memory-model-fields";
import {
  fetchMemoryProviders, memoryEvents, publishMemoryService,
  requestMemoryAssistantPrefill, requestMemoryService, takePendingMemoryConnectionFocus,
} from "./memory-service-events";
import {
  buildMemoryServicePrefillPrompt, formatEmbeddingsModelLabel, formatRerankerModelLabel,
  formatUnderstandingModelLabel, initialMemoryModelsDraft, kuloMemoryConnections, type MemoryModelsDraft,
} from "./memory-service-models";
import { SettingsList, SettingsSaveBar, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn, checkItem, FormField, focusLater, onSubmitForm, statusChip, useDirtyEffect, useKeyedAction } from "./settings-shared-utils";

type MemoryBlock = KuloSettingsView["blocks"]["memory"];
type MemAction = "probe" | "save" | "reload" | "enabled" | "knowledge";
const INCOMPLETE = new Set(["failed", "installing", "verifying"]);
const connEq = (a: MemoryConnectionDraft, b: MemoryConnectionDraft) => JSON.stringify({ ...a, enabled: b.enabled }) === JSON.stringify(b);
const fmtErr = (c: unknown, zh: string, en: string) => formatRedactedError(c, t(zh, en));

export interface MemoryConnectionDraft {
  enabled: boolean; endpoint: string; endpoints: string[]; accessMode: HindsightAccessMode;
  privateBank: string; sharedBank: string; routerApiKey: string; workerApiKey: string;
  clearRouterApiKey: boolean; clearWorkerApiKey: boolean;
}
export interface MemoryConnectionEditor {
  revision: number; base: MemoryConnectionDraft; draft: MemoryConnectionDraft; conflict: boolean;
}
export function memoryConnectionEditor(block: MemoryBlock): MemoryConnectionEditor {
  const v = block.value;
  const draft: MemoryConnectionDraft = {
    enabled: v.enabled, endpoint: v.endpoint, endpoints: [...v.endpoints], accessMode: v.accessMode ?? "kulo",
    privateBank: v.banks.private, sharedBank: v.banks.shared,
    routerApiKey: "", workerApiKey: "", clearRouterApiKey: false, clearWorkerApiKey: false,
  };
  return { revision: block.revision, base: draft, draft, conflict: false };
}
export const memoryConnectionDirty = (e: MemoryConnectionEditor) => !connEq(e.draft, e.base);
export const reconcileMemoryConnection = (e: MemoryConnectionEditor, block: MemoryBlock): MemoryConnectionEditor =>
  block.revision <= e.revision ? e : memoryConnectionDirty(e) ? { ...e, conflict: true } : memoryConnectionEditor(block);
export function acknowledgeMemoryEnabled(e: MemoryConnectionEditor, block: MemoryBlock, expectedRev: number): MemoryConnectionEditor {
  if (e.conflict || e.revision !== expectedRev || block.revision !== expectedRev + 1) return reconcileMemoryConnection(e, block);
  if (!connEq(memoryConnectionEditor(block).base, e.base)) return reconcileMemoryConnection(e, block);
  const { enabled } = block.value;
  return { ...e, revision: block.revision, base: { ...e.base, enabled }, draft: { ...e.draft, enabled } };
}
export const setSavedMemoryEnabled = (block: MemoryBlock, enabled: boolean) =>
  kuloRest.setMemoryEnabled({ enabled, expectedRevision: block.revision });
export const setSavedMemoryKnowledgeGuidance = (block: MemoryBlock, enabled: boolean) =>
  kuloRest.setMemoryKnowledgeGuidance({ enabled, expectedRevision: block.revision });
export function createMemoryConnectionRequest(d: MemoryConnectionDraft, expectedRevision: number): MemoryConnectionUpdateRequest {
  const routerApiKey = d.routerApiKey.trim();
  const workerApiKey = d.workerApiKey.trim();
  return {
    expectedRevision, enabled: d.enabled,
    connection: {
      endpoint: d.endpoint.trim(), endpoints: d.endpoints.map((v) => v.trim()).filter(Boolean),
      accessMode: d.accessMode, banks: { private: d.privateBank.trim(), shared: d.sharedBank.trim() },
    },
    ...(routerApiKey ? { routerApiKey } : {}), ...(workerApiKey && d.accessMode !== "private-only" ? { workerApiKey } : {}),
    ...(d.clearRouterApiKey ? { clearRouterApiKey: true } : {}), ...(d.clearWorkerApiKey ? { clearWorkerApiKey: true } : {}),
  };
}
function sameOrigins(d: MemoryConnectionDraft, saved: MemoryBlock["value"]): boolean {
  const norm = (list: string[]) => [...new Set(list.map((v) => new URL(v.trim()).origin))].sort().join("\n");
  try { return norm([d.endpoint, ...d.endpoints.filter((v) => v.trim())]) === norm([saved.endpoint, ...saved.endpoints]); }
  catch { return false; }
}

export interface MemoryConnectionFormProps {
  settings: KuloSettingsView; snapshot: Snap | null; providers?: ProviderCatalogItem[];
  editor: MemoryConnectionEditor; modelsDraft?: MemoryModelsDraft; modelsError?: string; modelsBusy?: boolean;
  activeStage?: string; savedMemory?: MemoryBlock; pending?: MemAction; loading?: boolean; connected?: boolean;
  error?: string; enabledError?: string; probe?: HindsightProbeResult; headingLevel?: 2 | 3;
  onChange: (draft: MemoryConnectionDraft) => void; onModelsChange?: (draft: MemoryModelsDraft) => void;
  onLocalDeploy?: () => void; onLocalConfigure?: () => void; onLocalUninstall?: () => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void; onEnabledChange: (enabled: boolean) => void;
  onEnabledRetry?: () => void; onKnowledgeGuidanceChange?: (enabled: boolean) => void;
  onProbe: () => void; onDiscard: () => void; onReload: () => void; onRetry?: () => void;
}

export function MemoryConnectionForm(p: MemoryConnectionFormProps) {
  useI18n();
  const { settings, snapshot, editor, pending, onChange } = p;
  const saved = p.savedMemory ?? settings.blocks.memory;
  const connected = p.connected ?? true;
  const level = p.headingLevel ?? 2;
  const { draft } = editor;
  const patchDraft = (patch: Partial<MemoryConnectionDraft>) => onChange({ ...draft, ...patch });
  const focusRef = useRef<HTMLElement | null>(null);
  const busy = Boolean(pending);
  const disabled = !connected || (snapshot?.jobs.some((j) => j.status === "running") ?? false);
  const reusable = sameOrigins(draft, saved.value);
  const activeConn = snapshot && snapshot.revision >= saved.revision ? snapshot.connection : saved.value;
  const enabled = activeConn.enabled;
  const conns = useMemo(() => kuloMemoryConnections(settings, p.providers), [settings, p.providers]);
  const models = useMemo(
    () => p.modelsDraft ?? initialMemoryModelsDraft(snapshot ?? undefined, settings, p.providers),
    [p.modelsDraft, snapshot, settings, p.providers],
  );
  const phase = snapshot?.phase;
  const isFailed = phase === "failed";
  const isInst = phase === "installing" || phase === "verifying";
  const hasInstall = Boolean(snapshot?.installed) || isFailed || isInst;
  const isReady = Boolean(snapshot?.installed) && !isFailed && !isInst;
  const statusLabel = isFailed ? t("部署失败", "Deployment failed")
    : phase === "installing" ? t("部署中", "Deploying")
      : phase === "verifying" ? t("验证中", "Verifying")
        : snapshot?.running ? t("运行中", "Running") : t("已停止", "Stopped");
  const addrs = [draft.endpoint, ...draft.endpoints];
  const setAddrs = (next: string[]) => patchDraft({ endpoint: next[0] ?? "", endpoints: next.slice(1) });
  useEffect(() => {
    if (pending || !focusRef.current || document.activeElement !== document.body) return;
    focusRef.current.focus();
    focusRef.current = null;
  }, [pending]);
  const track = (fn?: (v: boolean) => void) => (v: boolean) => {
    focusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    fn?.(v);
  };
  const retryBtn = (fn?: () => void, isDisabled = busy) => fn && actionBtn(t("重试", "Retry"), fn, { variant: "secondary", isDisabled });
  const localBtn = (
    show: boolean, variant: "secondary" | "danger", label: string, fn: (() => void) | undefined,
    op: "deploy" | "configure" | "uninstall", isPending?: boolean,
  ) => show && (
    <Button
      type="button" variant={variant} isPending={isPending} isDisabled={disabled || Boolean(p.modelsBusy)}
      onPress={() => (fn ? fn() : requestMemoryService(op))}
    >
      {label}
    </Button>
  );
  const details = isReady && snapshot ? [
    snapshot.model && [t("理解模型", "Understanding model"), formatUnderstandingModelLabel(snapshot.model, conns)],
    snapshot.embeddings && [t("向量模型", "Embedding model"), formatEmbeddingsModelLabel(snapshot.embeddings)],
    snapshot.reranker && [t("重排模型", "Rerank model"), formatRerankerModelLabel(snapshot.reranker)],
  ].filter((x): x is [string, string] => Boolean(x)) : [];
  const secrets = [
    [t("密钥", "API key"), "routerApiKey", "clearRouterApiKey", reusable && saved.hasRouterApiKey],
    [t("公开目录密钥", "Public directory API key"), "workerApiKey", "clearWorkerApiKey", reusable && saved.hasWorkerApiKey],
  ] as const;
  const banks = [[t("隐私记忆库名", "Private memory bank"), "privateBank"], [t("共享记忆库名", "Shared memory bank"), "sharedBank"]] as const;

  return (
    <div className="kulo-settings-form gap-7" aria-busy={busy || undefined}>
      <div inert={busy || undefined}>
        <SettingsSection
          headingLevel={level} title={t("长期记忆", "Long-term memory")}
          status={statusChip(enabled ? t("已启用", "Enabled") : t("未启用", "Disabled"), enabled ? "success" : "default")}
          action={
            <div className="flex items-center gap-2">
              {pending === "enabled" && <Spinner size="sm" aria-label={t("保存启用状态", "Saving enabled state")} />}
              <Switch aria-label={t("启用长期记忆", "Enable long-term memory")} isSelected={enabled} isDisabled={disabled} onChange={track(p.onEnabledChange)}>
                <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
              </Switch>
            </div>
          }
        >
          <SettingsList label={t("长期记忆选项", "Long-term memory options")}>
            <SwitchRow
              label={t("知识整理指引", "Knowledge organization guide")} ariaLabel={t("启用知识整理指引", "Enable knowledge organization guide")}
              isSelected={enabled && Boolean(activeConn.knowledgeGuidanceEnabled)} isDisabled={disabled || !enabled || !p.onKnowledgeGuidanceChange}
              isPending={pending === "knowledge"} onChange={track(p.onKnowledgeGuidanceChange)}
            />
          </SettingsList>
        </SettingsSection>
      </div>
      {p.enabledError && <StatusAlert status="danger" action={retryBtn(p.onEnabledRetry, busy || !connected)}>{p.enabledError}</StatusAlert>}
      <form className="kulo-settings-form gap-4" aria-label={t("长期记忆连接设置", "Long-term memory connection settings")} onSubmit={p.onSave}>
        <div inert={busy || undefined}>
          <SettingsSection headingLevel={level} title={t("连接配置", "Connection settings")}>
            <div className="kulo-form-stack">
              <div className="kulo-form-stack" role="group" aria-label={t("Hindsight 地址", "Hindsight URLs")}>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-medium text-foreground">{t("Hindsight 地址", "Hindsight URLs")}</span>
                  <Button type="button" variant="tertiary" size="sm" isDisabled={disabled || addrs.length >= 9} onPress={() => setAddrs([...addrs, ""])}>
                    {t("添加备用地址", "Add backup URL")}
                  </Button>
                </div>
                {addrs.map((addr, i) => (
                  <div key={i} className="kulo-field-action-row">
                    <TextField
                      isRequired type="url" value={addr} isDisabled={disabled} fullWidth variant="secondary"
                      className="kulo-form-field flex-1" onChange={(v) => setAddrs(addrs.map((a, idx) => (idx === i ? v : a)))}
                    >
                      <Label className="text-muted">{i === 0 ? t("主地址", "Primary URL") : t(`备用地址 ${i}`, `Backup URL ${i}`)}</Label>
                      <Input className="kulo-field-action-input" placeholder="http://127.0.0.1:8888" spellCheck={false} />
                    </TextField>
                    {i > 0 && (
                      <Button
                        type="button" variant="tertiary" size="sm" className="kulo-field-action-button" isDisabled={disabled}
                        aria-label={t(`删除备用地址 ${i}`, `Delete backup URL ${i}`)} onPress={() => setAddrs(addrs.filter((_, idx) => idx !== i))}
                      >{t("删除", "Delete")}</Button>
                    )}
                  </div>
                ))}
              </div>
              <div className="kulo-form-grid">
                {secrets.map(([label, k, ck, hasSaved]) => (
                  <SecretField
                    key={k} label={label} value={draft[k]} hasSaved={hasSaved} cleared={draft[ck]} isDisabled={disabled}
                    autoComplete="new-password" placeholder={t("输入密钥", "Enter API key")} onChange={(v) => patchDraft({ [k]: v, [ck]: false })}
                    onClear={() => patchDraft({ [k]: "", [ck]: true })} onUndoClear={() => patchDraft({ [ck]: false })}
                  />
                ))}
              </div>
              <div className="kulo-form-grid">
                {banks.map(([label, k]) => (
                  <FormField key={k} label={label} value={draft[k]} onChange={(v) => patchDraft({ [k]: v })} isRequired isDisabled={disabled} spellCheck={false} />
                ))}
              </div>
            </div>
          </SettingsSection>
        </div>
        {editor.conflict && (
          <StatusAlert status="warning" action={actionBtn(t("加载最新配置", "Load latest settings"), p.onReload, { variant: "secondary", isDisabled: busy })}>
            {t("连接配置已更新，当前草稿尚未保存。", "Connection settings changed. Your draft has not been saved.")}
          </StatusAlert>
        )}
        <div className="flex min-w-0 flex-col gap-3">
          <div className="kulo-settings-actions">
            <Button
              type="button" size="sm" variant="ghost" className="relative" aria-label={t("测试连接", "Test connection")}
              isDisabled={disabled || editor.conflict || (busy && pending !== "probe")} isPending={pending === "probe"} onPress={p.onProbe}
            >
              <span className={pending === "probe" ? "invisible" : undefined}>{t("测试连接", "Test connection")}</span>
              {pending === "probe" && <Spinner size="sm" color="current" className="absolute" aria-label={t("正在测试连接", "Testing connection")} />}
            </Button>
            {p.loading && <Spinner size="sm" aria-label={t("读取记忆服务", "Loading memory service")} />}
          </div>
          {p.error && <StatusAlert status="danger" action={retryBtn(p.onRetry)}>{p.error}</StatusAlert>}
          {!p.error && p.probe && (
            <StatusAlert status="success" role="status">
              {p.probe.isolationVerified
                ? t("连接与权限隔离检查通过", "Connection and access isolation verified")
                : t("主脑私库连接正常", "Private memory bank connected")}
            </StatusAlert>
          )}
        </div>
        <SettingsSaveBar
          dirty={memoryConnectionDirty(editor)} busy={busy} saving={pending === "save"} disabled={disabled || editor.conflict}
          onDiscard={p.onDiscard} stateLabel={t("连接配置未保存", "Connection settings unsaved")}
          saveLabel={saved.value.enabled ? t("验证并保存", "Verify and save") : t("保存连接配置", "Save connection settings")}
        />
      </form>
      {(snapshot?.platform !== "win32" || hasInstall) && (
        <div inert={busy || undefined}>
          <SettingsSection headingLevel={level} title={t("本机服务", "Local service")}>
            {hasInstall && snapshot && (
              <dl className="mb-5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-3 text-sm">
                <dt className="text-muted">{t("部署设备", "Deployment device")}</dt>
                <dd className="break-words">{snapshot.deviceName}</dd>
                <dt className="text-muted">{t("服务状态", "Service status")}</dt>
                <dd className={isFailed ? "text-danger" : undefined}>{statusLabel}{isReady && snapshot.version ? ` · ${snapshot.version}` : ""}</dd>
                {details.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted">{k}</dt><dd className="break-all">{v}</dd></div>)}
              </dl>
            )}
            <MemoryModelFields
              draft={models} connections={conns} disabled={disabled || Boolean(p.modelsBusy)} layout="settings"
              hasError={Boolean(p.modelsError)} onChange={(next) => p.onModelsChange?.(next)}
            />
            {p.modelsError && <StatusAlert status="danger" className="mt-4">{p.modelsError}</StatusAlert>}
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {localBtn(!hasInstall || isFailed, "secondary",
                isFailed ? t("重新部署", "Retry deployment") : t("在本机配置 Hindsight", "Set up Hindsight locally"), p.onLocalDeploy, "deploy")}
              {localBtn(isReady, "secondary", t("配置本机模型", "Configure local model"), p.onLocalConfigure, "configure")}
              {localBtn(hasInstall, "danger",
                isReady ? t("卸载本机服务", "Uninstall local service") : t("清理未完成安装", "Clean up incomplete install"),
                p.onLocalUninstall, "uninstall", p.modelsBusy)}
              {p.activeStage && (
                <div className="flex items-center gap-2 text-xs text-muted" role="status">
                  <Spinner size="sm" aria-label={t("记忆服务处理中", "Memory service is processing")} /><span>{p.activeStage}</span>
                </div>
              )}
            </div>
          </SettingsSection>
        </div>
      )}
    </div>
  );
}

export function MemoryServicePanel({ settings, connected = true, onSettingsUpdated, onDirtyChange, onBusyChange }: {
  settings: KuloSettingsView; connected?: boolean; onSettingsUpdated: (settings: KuloSettingsView) => void;
  onDirtyChange?: (dirty: boolean) => void; onBusyChange?: (busy: boolean) => void;
}) {
  useI18n();
  const clientId = useRef(generateClientId("memory-panel")).current;
  const act = useKeyedAction();
  const pending = act.busy as MemAction | undefined;
  const [svc, setSvc] = useState<{ snap: Snap | null; providers?: ProviderCatalogItem[]; loading: boolean }>({ snap: null, loading: false });
  const [savedMem, setSavedMem] = useState(settings.blocks.memory);
  const [conn, setConn] = useState<{
    editor: MemoryConnectionEditor; error?: string; loadError?: string; probe?: HindsightProbeResult;
  }>(() => ({ editor: memoryConnectionEditor(settings.blocks.memory) }));
  const [local, setLocal] = useState<{ draft: MemoryModelsDraft; dirty: boolean; busy: boolean; error?: string }>(() => ({
    draft: initialMemoryModelsDraft(undefined, settings), dirty: false, busy: false,
  }));
  const [uninstall, setUninstall] = useState({ open: false, deleteData: false, jobId: null as string | null });
  const [builtinBusy, setBuiltinBusy] = useState(false);
  const [expanded, setExpanded] = useState(() => Boolean(settings.blocks.memory.value.enabled));
  const [enabledErr, setEnabledErr] = useState<{
    msg: string; retry: { kind: "enabled" | "knowledge"; enabled: boolean; rev: number } | "sync";
  }>();
  const [tick, setTick] = useState(0);
  const formRef = useRef<HTMLDivElement>(null);
  const ref = useRef({
    saved: savedMem, settings, providers: svc.providers, onUpdated: onSettingsUpdated,
    uninstallId: null as string | null, lastOk: undefined as string | undefined, lastRev: settings.blocks.memory.revision,
  });
  Object.assign(ref.current, { settings, providers: svc.providers, onUpdated: onSettingsUpdated, uninstallId: uninstall.jobId });
  const patchSvc = useCallback((p: Partial<typeof svc>) => setSvc((s) => ({ ...s, ...p })), []);
  const patchConn = useCallback((p: Partial<typeof conn>) => setConn((c) => ({ ...c, ...p })), []);
  const patchLocal = useCallback((p: Partial<typeof local>) => setLocal((l) => ({ ...l, ...p })), []);
  const patchUn = useCallback((p: Partial<typeof uninstall>) => setUninstall((u) => ({ ...u, ...p })), []);
  const busy = Boolean(pending) || local.busy || builtinBusy;
  const bump = () => setTick((v) => v + 1);
  const loadErr = (c: unknown) => fmtErr(c, "读取配置失败", "Failed to load settings");
  useSettingsPending(pending === "save" || pending === "enabled" || pending === "knowledge" || local.busy);
  useDirtyEffect(memoryConnectionDirty(conn.editor), onDirtyChange);
  useDirtyEffect(busy, onBusyChange);

  const remember = useCallback((block: MemoryBlock) => {
    if (block.revision < ref.current.saved.revision) return;
    ref.current.saved = block;
    setSavedMem(block);
  }, []);
  const syncHub = useCallback(async (hardReset = false) => {
    const latest = await kuloRest.getSettings();
    remember(latest.blocks.memory);
    setConn((c) => (hardReset
      ? { editor: memoryConnectionEditor(latest.blocks.memory) }
      : { ...c, editor: reconcileMemoryConnection(c.editor, latest.blocks.memory) }));
    ref.current.onUpdated(latest);
    setEnabledErr(undefined);
  }, [remember]);
  useEffect(() => {
    remember(settings.blocks.memory);
    setConn((c) => ({ ...c, editor: reconcileMemoryConnection(c.editor, settings.blocks.memory), probe: undefined }));
  }, [settings.blocks.memory.revision, remember]);

  const applySnap = useCallback((next: Snap, catalog?: ProviderCatalogItem[]) => {
    const r = ref.current;
    setSvc((s) => ({ ...s, snap: s.snap && s.snap.revision > next.revision ? s.snap : next, ...(catalog ? { providers: catalog } : {}) }));
    patchConn({ loadError: undefined });
    const computed = initialMemoryModelsDraft(next, r.settings, catalog ?? r.providers);
    setLocal((l) => (l.dirty ? l : { ...l, draft: computed }));
    if (r.uninstallId) {
      const j = next.jobs.find((i) => i.id === r.uninstallId);
      if (!j || ["succeeded", "rejected", "failed"].includes(j.status)) {
        r.uninstallId = null;
        patchUn({ jobId: null });
        if (j?.status === "failed") patchLocal({ error: redactSecrets(j.error ?? t("卸载未完成，请重试。", "Uninstall did not finish. Try again.")) });
      }
    }
    const ok = next.jobs.findLast((j) => j.status === "succeeded");
    if ((ok && ok.id !== r.lastOk) || next.revision > Math.max(r.saved.revision, r.lastRev)) {
      if (ok) r.lastOk = ok.id;
      r.lastRev = Math.max(r.lastRev, next.revision);
      void syncHub().catch(() => {});
    }
  }, [syncHub, patchConn, patchLocal, patchUn]);

  useEffect(() => {
    if (!connected) return;
    let alive = true;
    patchSvc({ loading: true });
    void Promise.all([kuloRest.getMemoryService(clientId), fetchMemoryProviders()]).then(([next, cat]) => {
      if (!alive) return;
      if (cat) ref.current.providers = cat;
      applySnap(next, cat);
    }, (c) => { if (alive) patchConn({ loadError: fmtErr(c, "读取服务失败", "Failed to load service") }); })
      .finally(() => { if (alive) patchSvc({ loading: false }); });
    return () => { alive = false; };
  }, [connected, settings.blocks.memory.revision, settings.blocks.model.revision, tick, clientId, applySnap, patchSvc, patchConn]);

  const activeUn = uninstall.jobId ? svc.snap?.jobs.find((j) => j.id === uninstall.jobId && j.status === "running") : undefined;
  const hasWork = Boolean(activeUn) || (svc.snap?.jobs.some((j) => j.clientId === clientId && j.status === "running") ?? false);
  usePolling(() => kuloRest.getMemoryService(clientId).then((n) => applySnap(n)).catch(() => {}), 1_500, { enabled: connected && hasWork, pauseWhenHidden: false });
  useEffect(() => {
    if (savedMem.value.enabled || svc.snap?.installed || INCOMPLETE.has(svc.snap?.phase ?? "")) setExpanded(true);
  }, [savedMem.value.enabled, svc.snap?.installed, svc.snap?.phase]);
  useEffect(() => {
    const focus = () => {
      takePendingMemoryConnectionFocus();
      setExpanded(true);
      focusLater(() => focusLater(() => {
        const el = formRef.current?.querySelector<HTMLInputElement>('input[type="url"]');
        (el ?? formRef.current)?.scrollIntoView({ block: "center" });
        el?.focus();
      }));
    };
    if (takePendingMemoryConnectionFocus()) focus();
    const offChanged = memoryEvents.on("changed", (n) => applySnap(n));
    const offFocus = memoryEvents.on("focus", focus);
    return () => {
      offChanged();
      offFocus();
    };
  }, [applySnap]);

  const run = (op: MemAction, fn: () => Promise<void>) => { if (connected) void act.run(op, fn, { onError: () => {} }); };
  const toggleFlag = (kind: "enabled" | "knowledge", val: boolean) => {
    if (svc.snap?.jobs.some((j) => j.status === "running")) return;
    run(kind, async () => {
      const saved = ref.current.saved;
      let committed = false;
      try {
        const s = kind === "enabled" ? await setSavedMemoryEnabled(saved, val) : await setSavedMemoryKnowledgeGuidance(saved, val);
        committed = true;
        const nextBlock = { ...saved, revision: s.revision, value: s.connection };
        remember(nextBlock);
        setConn((c) => ({ ...c, editor: acknowledgeMemoryEnabled(c.editor, nextBlock, saved.revision), loadError: undefined }));
        patchSvc({ snap: s });
        publishMemoryService(s);
        await syncHub();
        bump();
      } catch (c) {
        const msg = kind === "enabled" ? fmtErr(c, "更新启用状态失败", "Failed to update enabled state")
          : fmtErr(c, "更新知识整理指引失败", "Failed to update knowledge guide setting");
        const isConflict = c instanceof KuloApiError && c.code === "memory_revision_conflict";
        setEnabledErr({
          msg: committed ? t(`设置已更新，读取最新配置失败：${msg}`, `Setting updated; failed to load settings: ${msg}`) : msg,
          retry: committed || isConflict ? "sync" : { kind, enabled: val, rev: saved.revision },
        });
      }
    });
  };
  const submit = (probeOnly: boolean) => {
    if (conn.editor.conflict) return;
    run(probeOnly ? "probe" : "save", async () => {
      const draft = { ...conn.editor.draft, enabled: ref.current.saved.value.enabled };
      try {
        const req = createMemoryConnectionRequest(draft, conn.editor.revision);
        const res = probeOnly ? await kuloRest.probeMemoryConnection(req) : await kuloRest.saveMemoryConnection(req);
        patchSvc({ snap: res.service });
        if (!probeOnly) {
          remember(res.settings.blocks.memory);
          setEnabledErr(undefined);
          onSettingsUpdated(res.settings);
          publishMemoryService(res.service);
        }
        setConn((c) => ({ editor: probeOnly ? c.editor : memoryConnectionEditor(res.settings.blocks.memory), probe: res.probe }));
      } catch (c) {
        let msg = safeSetupInputError(c, draft.routerApiKey);
        if (draft.workerApiKey) msg = msg.split(draft.workerApiKey).join(t("[已隐藏]", "[redacted]"));
        patchConn({ error: msg, probe: undefined });
      }
    });
  };
  const prefillLocal = (operation: "deploy" | "configure") => {
    if (local.busy || !connected) return;
    patchLocal({ error: undefined });
    try {
      requestMemoryAssistantPrefill(buildMemoryServicePrefillPrompt({
        operation, retry: operation === "deploy" && svc.snap?.phase === "failed",
        deviceName: svc.snap?.deviceName, draft: local.draft, connections: kuloMemoryConnections(settings, svc.providers),
      }));
    } catch (c) { patchLocal({ error: fmtErr(c, "请检查本机模型配置。", "Check the local model settings.") }); }
  };
  const uninstallLocal = async (deleteData: boolean) => {
    if (local.busy || !connected) return;
    patchLocal({ busy: true, error: undefined });
    try {
      const cur = svc.snap ?? await kuloRest.getMemoryService(clientId);
      const commandId = generateClientId("memory");
      const next = await kuloRest.prepareMemoryService({ commandId, clientId, expectedRevision: cur.revision, operation: "uninstall", deleteData });
      const created = next.jobs.find((j) => j.id === commandId);
      const finalSnap = created?.status === "awaiting-confirmation"
        ? await kuloRest.decideMemoryService(created.id, { clientId, decision: "confirm" }) : next;
      const nextJobId = created?.status === "awaiting-confirmation" ? created.id : null;
      ref.current.uninstallId = nextJobId;
      setUninstall({ open: false, deleteData: false, jobId: nextJobId });
      applySnap(finalSnap);
      publishMemoryService(finalSnap);
    } catch (c) { patchLocal({ error: fmtErr(c, "准备操作失败", "Failed to prepare operation") }); }
    finally { patchLocal({ busy: false }); }
  };
  const isIncomplete = INCOMPLETE.has(svc.snap?.phase ?? "");
  const confirmLabel = isIncomplete
    ? (uninstall.deleteData ? t("清理并删除数据", "Clean up and delete data") : t("清理并保留数据", "Clean up and keep data"))
    : (uninstall.deleteData ? t("卸载并删除数据", "Uninstall and delete data") : t("卸载并保留数据", "Uninstall and keep data"));

  return (
    <div ref={formRef} className="kulo-settings-form gap-7">
      <BuiltinMemorySection connected={connected} hindsightEnabled={savedMem.value.enabled} onBusyChange={setBuiltinBusy} />
      <Disclosure isExpanded={expanded} onExpandedChange={setExpanded} className="min-w-0">
        <Disclosure.Heading level={2}>
          <Disclosure.Trigger className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-3 rounded-xl py-2 text-left">
            <span className="kulo-section-title">{t("Hindsight 记忆服务（高级）", "Hindsight memory service (Advanced)")}</span>
            <Disclosure.Indicator />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="pt-4">
            <MemoryConnectionForm
              headingLevel={3} settings={settings} savedMemory={savedMem} snapshot={svc.snap} providers={svc.providers}
              editor={conn.editor} modelsDraft={local.draft} modelsError={local.error} modelsBusy={local.busy}
              activeStage={activeUn?.stage} pending={pending} loading={svc.loading} connected={connected}
              error={conn.error ?? conn.loadError} enabledError={enabledErr?.msg} probe={conn.probe}
              onEnabledChange={(v) => toggleFlag("enabled", v)} onKnowledgeGuidanceChange={(v) => toggleFlag("knowledge", v)}
              onEnabledRetry={enabledErr ? () => {
                if (enabledErr.retry !== "sync" && enabledErr.retry.rev === ref.current.saved.revision) {
                  return toggleFlag(enabledErr.retry.kind, enabledErr.retry.enabled);
                }
                run("enabled", () => syncHub().then(bump, (c) => setEnabledErr({ msg: loadErr(c), retry: "sync" })));
              } : undefined}
              onChange={(draft) => setConn((c) => ({ ...c, editor: { ...c.editor, draft }, error: undefined, probe: undefined }))}
              onModelsChange={(draft) => patchLocal({ draft, dirty: true, error: undefined })}
              onLocalDeploy={() => prefillLocal("deploy")} onLocalConfigure={() => prefillLocal("configure")}
              onLocalUninstall={() => patchUn({ open: true, deleteData: false })}
              onSave={onSubmitForm(() => submit(false))} onProbe={() => submit(true)}
              onDiscard={() => setConn({ editor: memoryConnectionEditor(ref.current.saved) })}
              onReload={() => run("reload", () => syncHub(true).then(bump, (c) => patchConn({ error: loadErr(c) })))}
              onRetry={!conn.error && conn.loadError ? bump : undefined}
            />
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
      <ConfirmDialog
        open={uninstall.open} isPending={local.busy} confirmLabel={confirmLabel}
        title={isIncomplete
          ? t("清理未完成的本机 Hindsight 安装？", "Clean up incomplete local Hindsight install?")
          : t("卸载本机 Hindsight？", "Uninstall local Hindsight?")}
        description={
          <div className="space-y-3">
            {svc.snap?.deviceName && <p>{svc.snap.deviceName}</p>}
            {checkItem({
              isSelected: uninstall.deleteData, isDisabled: local.busy, onChange: (deleteData) => patchUn({ deleteData }),
              children: t("同时删除记忆数据", "Also delete memory data"),
            })}
          </div>
        }
        onCancel={() => { if (!local.busy) patchUn({ open: false }); }} onConfirm={() => void uninstallLocal(uninstall.deleteData)}
      />
    </div>
  );
}
