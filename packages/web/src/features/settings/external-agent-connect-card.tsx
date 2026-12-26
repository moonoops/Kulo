import { useEffect, useMemo, useState } from "react";
import { Button, Disclosure, ListBox, toast } from "@heroui/react";
import type {
  AcpRegistryTemplate, EnvNodeDescriptor, ExternalAgentKind, ExternalAgentQuickConnectRequest,
  ExternalAgentQuickConnectResult, ExternalAgentScanCandidate, ExternalAgentScanResult, ExternalClientConnection,
} from "@kulo/protocol";
import { orderDevices } from "../../components/device-identity";
import { AppModal, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { generateClientId, useAbortableResource, useAsyncAction, useCurrentDeviceId, useKeyedAction } from "../../lib/async-hooks";
import { connectDiscoveredAgent, useExternalAgentDiscovery } from "./external-agent-discovery";
import { ModelMark } from "./model-mark";
import { ActionCard } from "./model-selection-fields";
import { distinctLabels } from "./option-labels";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn, loadingRow, Note, statusChip } from "./settings-shared-utils";

export interface ExternalAgentConnectApi {
  scanExternalAgents: (body?: { envId?: string; kinds?: ExternalAgentKind[] }, options?: { signal?: AbortSignal }) => Promise<ExternalAgentScanResult>;
  connectExternalAgent: (body: ExternalAgentQuickConnectRequest & { clientId: string }) => Promise<ExternalAgentQuickConnectResult>;
  verifyExternalClient?: typeof kuloRest.verifyExternalClient;
  getAcpRegistryTemplates?: (options?: { refresh?: boolean; signal?: AbortSignal }) => Promise<{ templates: AcpRegistryTemplate[]; fetchedAt: number }>;
}

export interface ExternalAgentConnectCardProps {
  mode: "client" | "personal"; clientId: string; connected: boolean; disabled?: boolean;
  envs: EnvNodeDescriptor[]; existingClients?: readonly ExternalClientConnection[];
  currentDeviceId?: string; expectedRevision?: number; api?: ExternalAgentConnectApi;
  initialScan?: ExternalAgentScanResult; onClose?: () => void; onConnected?: (result: ExternalAgentQuickConnectResult) => void;
}
export interface ExternalAgentConnectModalProps extends Omit<ExternalAgentConnectCardProps, "mode" | "onClose"> {
  open: boolean; onClose: () => void;
}

const CLIENT_META: ReadonlyArray<readonly [ExternalAgentKind, string, string | undefined, string]> = [
  ["codex", "Codex", "codex login", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"],
  ["claude-code", "Claude Code", "claude auth login", "/Users/you/.local/bin/claude"],
  ["antigravity", "Antigravity", "agy acp --login", "/Applications/Gemini.app/Contents/Helpers/agy"],
  ["grok", "Grok Build", "grok login", "/Users/you/.grok/bin/grok"],
  ["cursor", "Cursor Agent", "cursor-agent login", "/Users/you/.local/bin/cursor-agent"],
  ["opencode", "OpenCode", "opencode auth login", "/Users/you/.opencode/bin/opencode"],
  ["gemini-cli", "Gemini CLI", "gemini", "/opt/homebrew/bin/gemini"],
  ["kiro", "Kiro CLI", "kiro-cli login", "/Users/you/.kiro/bin/kiro-cli"],
  ["copilot", "GitHub Copilot", "copilot login", "/opt/homebrew/bin/copilot"],
  ["dsh", "DeepSeek Harness", "dsh", "/usr/local/bin/dsh"],
  ["hermes", "Hermes Agent", undefined, "/Users/you/.local/bin/hermes-acp"],
  ["openclaw", "OpenClaw", undefined, "/opt/homebrew/bin/openclaw"],
  ["pi", "Pi", "pi auth login google-ai-ultra", "/Users/you/.local/bin/pi"],
  ["acp", "Custom ACP", undefined, "/opt/homebrew/bin/my-acp-agent"],
];
const metaForKind = (kind: ExternalAgentKind) => CLIENT_META.find(([k]) => k === kind);
const failMsg = () => translate("连接失败，请重试。", "Connection failed. Please retry.");
const EMPTY_MANUAL = { kind: "codex" as ExternalAgentKind, executable: "", agentRef: "", label: "", acpArgs: "", templateId: "" };
type ManualField = [keyof typeof EMPTY_MANUAL, string, string, boolean?, boolean?, boolean?];
const toGrokApp = (c?: ExternalAgentScanCandidate) => (c?.desktopAppInstalled ? { installed: true, version: c.version } : { installed: false });

export function parseAcpArgsInput(raw: string): string[] {
  const out: string[] = [];
  let cur = "", quote: "'" | '"' | null = null;
  for (const ch of raw) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function usePersonalDevicePicker(connected: boolean, envs: readonly EnvNodeDescriptor[], currentDeviceId?: string) {
  const { deviceId: fetchedId } = useCurrentDeviceId({ enabled: connected && currentDeviceId === undefined && envs.length > 0 });
  const resolvedId = currentDeviceId ?? fetchedId ?? undefined;
  const devices = useMemo(() => orderDevices(
    envs.filter((e) => e.online && e.executionKind !== "native-device"), { currentDeviceId: resolvedId, preferHub: true },
  ), [envs, resolvedId]);
  const [pickSt, setPickSt] = useState({ id: devices[0]?.id ?? "", picked: false });
  useEffect(() => {
    if (!devices.length) return setPickSt((c) => (c.id ? { ...c, id: "" } : c));
    if (!devices.some((d) => d.id === pickSt.id) || (!pickSt.picked && resolvedId && devices[0]!.id !== pickSt.id)) setPickSt((c) => ({ ...c, id: devices[0]!.id }));
  }, [devices, pickSt.id, pickSt.picked, resolvedId]);
  const labels = distinctLabels(devices, (d) => d.name, (d) => d.id);
  const deviceOptions = devices.map((d) => ({ value: d.id, label: labels.get(d.id)! }));
  return { devices, deviceOptions, selectedId: pickSt.id || devices[0]?.id || "", pick: (id: string) => setPickSt({ id, picked: true }) };
}

export function ExternalAgentConnectCard(props: ExternalAgentConnectCardProps) {
  return props.mode === "personal" ? <PersonalAgentConnectCard {...props} /> : <LocalClientConnectInner {...props} surface="card" />;
}

export function ExternalAgentConnectModal({ open, onClose, ...rest }: ExternalAgentConnectModalProps) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  return (
    <AppModal open={open} onClose={onClose} title={t("连接外部客户端", "Connect external client")} size="md" busy={busy}
      dialogClassName="w-full max-w-[480px]" bodyClassName="scrollbar flex min-w-0 flex-col gap-3">
      {open && <LocalClientConnectInner {...rest} surface="overlay" onClose={onClose} onBusyChange={setBusy} />}
    </AppModal>
  );
}

type ClientProps = Omit<ExternalAgentConnectCardProps, "mode"> & { surface: "card" | "overlay"; onBusyChange?: (busy: boolean) => void };
const emptyDraft = (deviceId: string) => ({ deviceId, selectedKind: "", manualOpen: false, manual: EMPTY_MANUAL });

function LocalClientConnectInner({
  surface, clientId, connected, disabled = false, envs, existingClients, currentDeviceId, expectedRevision,
  api = kuloRest, initialScan, onClose, onConnected, onBusyChange,
}: ClientProps) {
  const { t } = useI18n();
  const fieldVariant = surface === "overlay" ? "secondary" : "primary";
  const dev = useExternalAgentDiscovery({ envs, connected: connected && !disabled, api, initialScan, currentDeviceId });
  const [draft, setDraft] = useState(() => emptyDraft(dev.selectedId));
  const { selectedKind, manualOpen, manual } = draft;
  const act = useKeyedAction(failMsg());
  const installed = dev.candidates.filter(c => c.installed);
  const selected = installed.find(c => c.kind === selectedKind);
  const device = dev.devices.find(d => d.id === dev.selectedId);
  const mutating = Boolean(act.busy);
  const locked = !connected || disabled || mutating;
  const blocked = locked || !device?.online;
  const canConnect = Boolean(!blocked && !dev.loading && !dev.error && clientId && selected
    && selected.authenticated !== false && !selected.connectedVerified && selected.status === "supported");
  const isCustomAcp = manual.kind === "acp";
  const canSubmitManual = Boolean(!blocked && clientId && (!isCustomAcp || (manual.executable.trim() && manual.agentRef.trim())));
  const tplRes = useAbortableResource(
    (signal) => api.getAcpRegistryTemplates!({ signal }).then((r) => r.templates), [api],
    { enabled: manualOpen && isCustomAcp && connected && !disabled && Boolean(api.getAcpRegistryTemplates), initialData: [] },
  );
  const templates = tplRes.data ?? [];
  useSettingsPending(mutating);
  useEffect(() => {
    onBusyChange?.(mutating);
    return () => onBusyChange?.(false);
  }, [mutating, onBusyChange]);

  // Never carry a selected client or an executable path to another computer.
  if (dev.selectedId !== draft.deviceId) {
    setDraft(emptyDraft(dev.selectedId));
    act.setError(undefined);
  }
  function onSuccess(result: ExternalAgentQuickConnectResult) {
    onConnected?.(result);
    if (result.enabled && result.verificationLevel === "roundtrip") toast.success(t(`已连接 ${result.label}`, `Connected ${result.label}`));
    else toast.warning(t(`${result.label} 待验证`, `${result.label} needs verification`));
    if (surface === "overlay") return onClose?.();
    setDraft(emptyDraft(dev.selectedId));
    dev.rescan();
  }
  const patchManual = (p: Partial<typeof EMPTY_MANUAL>) => {
    setDraft(cur => ({ ...cur, manual: { ...cur.manual, ...p } }));
    act.setError(undefined);
  };
  function toggleManual(open: boolean) {
    dev.pick(dev.selectedId);
    setDraft(cur => ({ ...cur, manualOpen: open }));
    act.setError(undefined);
    if (!open || !selected || manual !== EMPTY_MANUAL) return;
    const count = existingClients?.filter(c => c.kind === selected.kind && c.envId === dev.selectedId).length ?? 0;
    patchManual({ kind: selected.kind, ...(selected.connectedVerified && {
      label: `${selected.label} ${Math.max(count, 1) + 1}`, executable: selected.executable ?? "",
    }) });
  }
  function submit() {
    if (!manualOpen) {
      if (selected && canConnect) void act.run("connect", () => connectDiscoveredAgent(api, clientId, selected, expectedRevision), { onSuccess });
      return;
    }
    if (!canSubmitManual) return;
    const args = isCustomAcp ? parseAcpArgsInput(manual.acpArgs) : [];
    const executable = manual.executable.trim(), agentRef = manual.agentRef.trim(), label = manual.label.trim();
    void act.run("manual", () => api.connectExternalAgent({
      clientId, kind: manual.kind, envId: dev.selectedId,
      ...(executable ? { executable } : {}), ...(agentRef ? { agentRef } : {}), ...(label ? { label } : {}),
      ...(isCustomAcp && args.length ? { acpArgs: args } : {}), ...(!isCustomAcp && !agentRef ? { createInstance: true } : {}),
      commandId: generateClientId("agent-manual"), runTest: true,
    }), { onSuccess });
  }

  const kindLabel = metaForKind(manual.kind)?.[1] ?? "Agent";
  const manualFields: ManualField[] = [
    ["label", isCustomAcp ? t("客户端名称", "Client name") : t("显示名称", "Display name"), isCustomAcp ? "Kimi Code" : `${kindLabel} 2`, false, false, false],
    ["agentRef", isCustomAcp ? t("客户端标识", "Client ID") : t("实例标识", "Instance ID"), isCustomAcp ? "kimi-code" : t("可选，留空自动编号", "Optional, auto-numbered"), isCustomAcp, true, false],
    ["executable", t("可执行文件绝对路径", "Executable path"), metaForKind(manual.kind)?.[3] ?? "/usr/local/bin/agent", isCustomAcp, true, true],
    ...(isCustomAcp ? [["acpArgs", t("启动参数", "Arguments"), "acp", false, true, true] as ManualField] : []),
  ];

  const body = (
    <div className="kulo-form-stack">
      {!!dev.devices.length && <SelectField label={t("设备", "Device")} variant={fieldVariant} value={dev.selectedId || null}
        isDisabled={locked} options={dev.deviceOptions} onChange={dev.pick} />}
      {!connected ? <StatusAlert status="warning">{t("与中枢连接已断开", "Disconnected from the hub")}</StatusAlert>
        : device && !device.online ? <Note>{t("设备离线", "Device offline")}</Note>
        : !manualOpen && <>
          {dev.loading && !installed.length && loadingRow(t("正在扫描…", "Scanning…"))}
          {dev.error && <StatusAlert status="danger">{dev.error}</StatusAlert>}
          {!dev.loading && !dev.error && !installed.length && <Note>{device
            ? t("未检测到已安装的客户端。", "No installed clients found.")
            : t("暂无可用电脑。", "No computers available.")}</Note>}
          {!!installed.length && <div className="kulo-form-field">
            <span className="text-foreground">{t("外部 Agent", "External Agent")}</span>
            <div className="kulo-list-surface scrollbar max-h-[min(40dvh,320px)] overflow-y-auto overscroll-contain">
              <ListBox aria-label={t("外部 Agent", "External Agent")} selectionMode="single" disallowEmptySelection
                selectedKeys={selected ? [selected.kind] : []} onSelectionChange={keys => {
                  if (locked || keys === "all" || !keys.size) return;
                  dev.pick(dev.selectedId);
                  setDraft({ ...emptyDraft(dev.selectedId), selectedKind: String([...keys][0]) });
                  act.setError(undefined);
                }}>
                {installed.map(c => {
                  const name = c.label || metaForKind(c.kind)?.[1] || c.kind;
                  const state = c.authenticated === false ? t("未登录", "Not signed in") : c.connectedVerified ? t("已连接", "Connected")
                    : c.alreadyConnected ? t("待验证", "Unverified") : c.status !== "supported" ? t("暂不支持", "Unsupported") : "";
                  return <ListBox.Item key={c.kind} id={c.kind} textValue={name} isDisabled={locked} aria-label={[name, state].filter(Boolean).join(" · ")}
                    className="aria-selected:bg-accent/10">
                    <ModelMark kind={c.kind} />
                    <span className="kulo-item-title min-w-0 flex-1 break-words">{name}</span>
                    {state && <span className={c.authenticated === false ? "text-xs text-warning-soft-foreground" : "kulo-item-description"}>{state}</span>}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>;
                })}
              </ListBox>
            </div>
            {selected?.authenticated === false && <Note tone="warning">{[
              t(`请在 ${device?.name} 登录 ${selected.label} 后重新扫描。`, `Sign in to ${selected.label} on ${device?.name}, then scan again.`),
              metaForKind(selected.kind)?.[2],
            ].filter(Boolean).join(" ")}</Note>}
          </div>}
        </>}
      {connected && device?.online && (
        <Disclosure isDisabled={locked} isExpanded={manualOpen} onExpandedChange={toggleManual} className="min-w-0">
          <Disclosure.Heading>
            <Disclosure.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 py-1 text-left text-sm text-muted">
              <span>{selected?.connectedVerified ? t("再添一个", "Add another") : t("手动指定客户端路径", "Custom client path")}</span>
              <Disclosure.Indicator className="shrink-0 text-muted" />
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Disclosure.Content>
            <Disclosure.Body className="kulo-form-stack pt-2">
              <SelectField label={t("客户端类型", "Client")} variant={fieldVariant} value={manual.kind} isDisabled={blocked}
                options={CLIENT_META.map(([kind, name]) => ({ value: kind, label: kind === "acp" ? t("自定义 ACP", name) : name }))}
                onChange={kind => { if (kind !== manual.kind) patchManual({ ...EMPTY_MANUAL, kind }); }} />
              {isCustomAcp && tplRes.error && <Note tone="danger" alert>{tplRes.error}</Note>}
              {isCustomAcp && templates.length > 0 && (
                <SelectField label={t("预设模板", "Template")} variant={fieldVariant} value={manual.templateId || null} isDisabled={blocked}
                  placeholder={t("选择 ACP Registry 模板（可选）", "Select ACP Registry template (optional)")}
                  options={templates.map((tpl) => ({ value: tpl.id, label: tpl.name }))}
                  onChange={(id) => {
                    const tpl = templates.find((i) => i.id === id);
                    patchManual({ templateId: id, ...(tpl ? { label: tpl.name, agentRef: tpl.id, acpArgs: tpl.suggestedArgs.join(" ") } : {}) });
                  }} />
              )}
              {manualFields.map(([key, label, placeholder, req, code, enter]) => (
                <FormField key={key} label={label} variant={fieldVariant} value={manual[key]} isDisabled={blocked}
                  isRequired={req} code={code} placeholder={placeholder} onChange={(v) => patchManual({ [key]: v })} onEnter={enter ? submit : undefined} />
              ))}
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>
      )}
      {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
    </div>
  );
  const actions = (
    <>
      {!manualOpen && <Button size="sm" variant="ghost" className="me-auto" isDisabled={locked || device?.online === false}
        isPending={dev.loading} onPress={() => { act.setError(undefined); dev.rescan(); }}>
        <KuloIcon name="refresh" size={16} />{t("重新扫描", "Scan again")}
      </Button>}
      {onClose && <Button size="sm" variant="tertiary" isDisabled={mutating} onPress={onClose}>{t("取消", "Cancel")}</Button>}
      <Button size="sm" variant="primary" isPending={mutating} isDisabled={!mutating && (manualOpen ? !canSubmitManual : !canConnect)} onPress={submit}>
        {act.error ? t("重试", "Retry") : manualOpen ? t("检测并连接", "Detect & connect")
          : selected?.alreadyConnected && !selected.connectedVerified && selected.authenticated !== false
            ? t("验证并启用", "Verify & enable") : t("连接", "Connect")}
      </Button>
    </>
  );
  if (surface === "overlay") return <>{body}<div className="mt-2 flex flex-wrap justify-end gap-2">{actions}</div></>;
  return <ActionCard title={t("连接 Agent 客户端", "Connect agent clients")} footer={actions}>{body}</ActionCard>;
}

function PersonalAgentConnectCard({
  clientId, connected, disabled = false, envs, currentDeviceId, api = kuloRest, initialScan, onClose, onConnected,
}: ExternalAgentConnectCardProps) {
  const { t } = useI18n();
  const dev = usePersonalDevicePicker(connected, envs, currentDeviceId);
  const [st, setSt] = useState({ cdpUrl: "", agentRef: "", savedLabel: undefined as string | undefined });

  const findGrok = (list?: ExternalAgentScanCandidate[]) => list?.find((i) => i.kind === "grok-bot" && i.envId === dev.selectedId);
  const initMatch = findGrok(initialScan?.candidates) ?? initialScan?.candidates.find((i) => i.kind === "grok-bot" && i.desktopAppInstalled);
  const grokRes = useAbortableResource(
    (signal) => api.scanExternalAgents({ envId: dev.selectedId, kinds: ["grok-bot"] }, { signal }).then((res) => toGrokApp(findGrok(res.candidates))).catch(() => ({ installed: false })),
    [api, dev.selectedId],
    { enabled: connected && !disabled && Boolean(dev.selectedId) && !initMatch, initialData: toGrokApp(initMatch) },
  );
  const grokApp = initMatch ? toGrokApp(initMatch) : (grokRes.data ?? { installed: false });

  const connectAction = useAsyncAction(async () => {
    setSt((c) => ({ ...c, savedLabel: undefined }));
    const res = await api.connectExternalAgent({
      clientId, kind: "grok-bot", envId: dev.selectedId, commandId: generateClientId("agent-personal"),
      runTest: false, experimental: true, cdpUrl: st.cdpUrl.trim(), agentRef: st.agentRef.trim(), label: st.agentRef.trim(),
    });
    setSt((c) => ({ ...c, savedLabel: res.label }));
    onConnected?.(res);
  }, { fallbackError: failMsg() });

  const blocked = !connected || disabled || connectAction.busy;
  const canSave = Boolean(!blocked && clientId && dev.selectedId && st.cdpUrl.trim() && st.agentRef.trim());
  return (
    <ActionCard
      title={t("连接 Personal Agent", "Connect personal agent")}
      footer={onClose && <Button size="sm" variant="tertiary" isDisabled={connectAction.busy} onPress={onClose}>{t("关闭", "Close")}</Button>}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="kulo-item-title">Grok Bot</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {grokApp.installed && statusChip(grokApp.version ? t(`已安装 ${grokApp.version}`, `Installed ${grokApp.version}`) : t("已安装", "Installed"), "success")}
          {statusChip(t("实验", "Experimental"), "warning")}
        </div>
      </div>
      <div className="kulo-form-stack">
        {dev.devices.length > 1 && (
          <SelectField label={t("所在设备", "Device")} variant="primary" value={dev.selectedId || null} isDisabled={blocked}
            options={dev.deviceOptions} onChange={dev.pick} />
        )}
        <FormField variant="primary" label={t("本机调试地址", "Local debug URL")} type="url" placeholder="http://127.0.0.1:9333/" value={st.cdpUrl} isDisabled={blocked || !dev.devices.length} onChange={(cdpUrl) => setSt((c) => ({ ...c, cdpUrl }))} />
        <FormField variant="primary" label={t("Bot 名称", "Bot name")} code value={st.agentRef} isDisabled={blocked || !dev.devices.length} onChange={(agentRef) => setSt((c) => ({ ...c, agentRef }))} />
        {!dev.devices.length && <p className="text-xs text-muted">{t("暂无在线电脑设备。", "No online computer devices.")}</p>}
        {connectAction.error && <Note tone="danger" alert>{connectAction.error}</Note>}
        {st.savedLabel && <Note>{t(`已保存「${st.savedLabel}」（停用状态）`, `Saved “${st.savedLabel}” (disabled)`)}</Note>}
        <div className="flex justify-end">
          {actionBtn(t("检查并保存", "Check and save"), () => void connectAction.run(), { variant: "secondary", isPending: connectAction.busy, isDisabled: !canSave })}
        </div>
      </div>
    </ActionCard>
  );
}
