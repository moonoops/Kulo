import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Chip, Disclosure, Spinner } from "@heroui/react";
import type {
  AcpRegistryTemplate, EnvNodeDescriptor, ExternalAgentKind, ExternalAgentQuickConnectRequest,
  ExternalAgentQuickConnectResult, ExternalAgentScanCandidate, ExternalAgentScanResult,
} from "@kulo/protocol";
import { orderDevices } from "../../components/device-identity";
import { AppModal, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate, useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId, useAbortableResource, useAsyncAction, useCurrentDeviceId } from "../../lib/async-hooks";
import { ActionCard, FieldInput } from "./model-selection-fields";

export interface ExternalAgentConnectApi {
  scanExternalAgents: (body?: { envId?: string; kinds?: ExternalAgentKind[] }, options?: { signal?: AbortSignal }) => Promise<ExternalAgentScanResult>;
  connectExternalAgent: (body: ExternalAgentQuickConnectRequest & { clientId: string }) => Promise<ExternalAgentQuickConnectResult>;
  getAcpRegistryTemplates?: (options?: { refresh?: boolean; signal?: AbortSignal }) => Promise<{ templates: AcpRegistryTemplate[]; fetchedAt: number }>;
}

export interface ExternalAgentConnectCardProps {
  mode: "client" | "personal"; clientId: string; connected: boolean; disabled?: boolean;
  envs: EnvNodeDescriptor[]; currentDeviceId?: string; api?: ExternalAgentConnectApi;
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
  ["acp", "Custom ACP", undefined, "/opt/homebrew/bin/my-acp-agent"],
];
const metaForKind = (kind: ExternalAgentKind) => CLIENT_META.find(([k]) => k === kind);
const failMsg = () => translate("连接失败，请重试。", "Connection failed. Please retry.");
const EMPTY_MANUAL = { kind: "codex" as ExternalAgentKind, executable: "", agentRef: "", label: "", acpArgs: "", templateId: "" };
type ManualField = [keyof typeof EMPTY_MANUAL, string, string, boolean?, boolean?, boolean?];
const toGrokApp = (c?: ExternalAgentScanCandidate) => (c?.desktopAppInstalled ? { installed: true, version: c.version } : { installed: false });
const candidateKey = (c: Pick<ExternalAgentScanCandidate, "kind" | "envId">) => `${c.kind}:${c.envId}`;
const Tag = ({ color, children }: { color?: "success" | "warning"; children: string }) => (
  <Chip size="sm" variant="soft" color={color} className="shrink-0 whitespace-nowrap">{children}</Chip>
);

export function partitionExternalAgentScan(scan: ExternalAgentScanResult | undefined, currentDeviceId?: string) {
  const candidates = scan?.candidates ?? [];
  const onlineDevices = orderDevices((scan?.devices ?? []).filter((d) => d.online), { currentDeviceId, preferHub: true });
  const rawInstalled = candidates.filter((c) => c.installed);
  const installed = currentDeviceId
    ? rawInstalled.map((c, i) => ({ c, i }))
        .sort((a, b) => ((a.c.envId === currentDeviceId) !== (b.c.envId === currentDeviceId) ? (a.c.envId === currentDeviceId ? -1 : 1) : a.i - b.i))
        .map((e) => e.c)
    : rawInstalled;
  const connectable = installed.filter((c) => c.authenticated !== false && (!c.alreadyConnected || !c.connectedVerified));
  const installedKinds = new Set(installed.map((c) => c.kind));
  const missingLabels = [...new Set(candidates.filter((c) => !installedKinds.has(c.kind)).map((c) => c.label))];
  return { onlineDevices, multiDevice: onlineDevices.length > 1, installed, connectable, missingLabels };
}

export const formatMissingExternalAgentLabels = (missingLabels: readonly string[], t: (zh: string, en: string) => string): string =>
  missingLabels.length <= 3
    ? missingLabels.join(" · ")
    : `${missingLabels.slice(0, 3).join(" · ")} ${t(`等 ${missingLabels.length} 项`, `+${missingLabels.length - 3} more`)}`;

export function parseAcpArgsInput(raw: string): string[] {
  const out: string[] = [];
  let cur = "", quote: "'" | '"' | null = null;
  for (const ch of raw) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function useEnvDevicePicker(connected: boolean, envs: readonly EnvNodeDescriptor[], currentDeviceId?: string, scan?: ExternalAgentScanResult | null) {
  const { deviceId: fetchedId } = useCurrentDeviceId({ enabled: connected && currentDeviceId === undefined && envs.length > 0 });
  const resolvedId = currentDeviceId ?? fetchedId ?? undefined;
  const part = useMemo(() => partitionExternalAgentScan(scan ?? undefined, resolvedId), [scan, resolvedId]);
  const devices = useMemo(() => (part.onlineDevices.length ? part.onlineDevices : orderDevices(
    envs.filter((e) => e.online && e.executionKind !== "native-device").map(({ id, name, online }) => ({ id, name, online })),
    { currentDeviceId: resolvedId, preferHub: true },
  )), [part.onlineDevices, envs, resolvedId]);
  const [selectedId, setSelectedId] = useState(() => devices[0]?.id ?? "");
  const [picked, setPicked] = useState(false);
  useEffect(() => {
    if (!devices.length) { if (selectedId) setSelectedId(""); return; }
    if (!devices.some((d) => d.id === selectedId) || (!picked && resolvedId && devices[0]!.id !== selectedId)) setSelectedId(devices[0]!.id);
  }, [devices, selectedId, picked, resolvedId]);
  return { ...part, devices, selectedId: selectedId || devices[0]?.id || "", pick: (id: string) => { setPicked(true); setSelectedId(id); } };
}

export function ExternalAgentConnectCard(props: ExternalAgentConnectCardProps) {
  return props.mode === "personal" ? <PersonalAgentConnectCard {...props} /> : <LocalClientConnectInner {...props} surface="card" />;
}

export function ExternalAgentConnectModal({ open, onClose, ...rest }: ExternalAgentConnectModalProps) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  return (
    <AppModal open={open} onClose={onClose} title={t("连接外部客户端", "Connect external client")} size="md" busy={busy}
      dialogClassName="w-full max-w-[560px] rounded-3xl" bodyClassName="scrollbar flex min-w-0 flex-col gap-3">
      {open && <LocalClientConnectInner {...rest} surface="overlay" onClose={onClose} onBusyChange={setBusy} />}
    </AppModal>
  );
}

function CandidateRow({
  c, multiDevice, rowError, scanning, connecting, blocked, singleConnectable, clientId, onScan, onConnect,
}: {
  c: ExternalAgentScanCandidate; multiDevice: boolean; rowError?: string; scanning: boolean;
  connecting: boolean; blocked: boolean; singleConnectable: boolean; clientId: string; onScan: () => void; onConnect: () => void;
}) {
  const { t } = useI18n();
  const isConn = c.alreadyConnected && c.connectedVerified, isPend = c.alreadyConnected && !c.connectedVerified, isUnauth = c.authenticated === false;
  const actAria = (zh: string, en: string) => t(`${zh} ${c.label}（${c.envName}）`, `${en} ${c.label} on ${c.envName}`);
  const meta = [
    multiDevice ? c.envName : "", c.version,
    isUnauth ? [t("未登录", "Not signed in"), metaForKind(c.kind)?.[2]].filter(Boolean).join(" · ") : "",
  ].filter(Boolean).join(" · ");

  return (
    <div className="kulo-settings-list-row">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="kulo-item-title break-words">{c.label}</span>
          {isUnauth && <Tag color="warning">{t("未登录", "Not signed in")}</Tag>}
          {isPend && !isUnauth && <Tag>{t("待验证", "Unverified")}</Tag>}
        </span>
        {meta && <span className="kulo-item-description break-words">{meta}</span>}
        {rowError && <span role="alert" className="break-words text-xs text-danger">{rowError}</span>}
      </div>
      {isConn ? <Tag color="success">{t("已连接", "Connected")}</Tag>
        : isUnauth ? (
          <Button size="sm" variant="secondary" className="shrink-0" isPending={scanning} isDisabled={blocked}
            aria-label={actAria("重新检测", "Re-check")} onPress={onScan}>{t("重试", "Retry")}</Button>
        ) : (
          <Button size="sm" variant={singleConnectable ? "primary" : "secondary"} className="shrink-0"
            aria-label={actAria("连接", "Connect")} isPending={connecting} isDisabled={blocked || !clientId} onPress={onConnect}>
            {rowError ? t("重试", "Retry") : isPend ? t("验证并启用", "Verify & enable") : t("连接", "Connect")}
          </Button>
        )}
    </div>
  );
}

function LocalClientConnectInner({
  surface, clientId, connected, disabled = false, envs, currentDeviceId,
  api = kuloRest, initialScan, onClose, onConnected, onBusyChange,
}: Omit<ExternalAgentConnectCardProps, "mode"> & { surface: "card" | "overlay"; onBusyChange?: (busy: boolean) => void }) {
  const { t } = useI18n();
  const fieldVariant = surface === "overlay" ? "secondary" : "primary";

  const [connectingKey, setConnectingKey] = useState<string | null>(null);
  const [connectingAll, setConnectingAll] = useState(false);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [connectedCount, setConnectedCount] = useState(0);
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState(EMPTY_MANUAL);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const scanRes = useAbortableResource(
    (signal) => api.scanExternalAgents({}, { signal }), [api],
    { enabled: !initialScan && connected && !disabled, initialData: initialScan ?? null, fallbackError: failMsg(), onSuccess: () => setRowErrors({}) },
  );
  const tplRes = useAbortableResource(
    (signal) => api.getAcpRegistryTemplates!({ signal }).then((r) => r.templates), [api],
    { enabled: manual.kind === "acp" && connected && !disabled && Boolean(api.getAcpRegistryTemplates), initialData: [] },
  );
  const scan = scanRes.data, templates = tplRes.data ?? [];
  const runScan = () => { if (connected && !disabled) void scanRes.reload(); };

  const dev = useEnvDevicePicker(connected, envs, currentDeviceId, scan);
  const { onlineDevices, multiDevice, installed, connectable, missingLabels } = dev;
  const isCustomAcp = manual.kind === "acp";

  const manualAction = useAsyncAction(async () => {
    const args = isCustomAcp ? parseAcpArgsInput(manual.acpArgs) : [];
    const res = await api.connectExternalAgent({
      clientId, kind: manual.kind, envId: dev.selectedId, executable: manual.executable.trim(),
      ...(isCustomAcp ? { agentRef: manual.agentRef.trim() } : {}),
      ...(isCustomAcp && args.length ? { acpArgs: args } : {}),
      ...(isCustomAcp && manual.label.trim() ? { label: manual.label.trim() } : {}),
      commandId: generateClientId("agent-manual"), runTest: true,
    });
    setManual((p) => ({ ...EMPTY_MANUAL, kind: p.kind })); setManualOpen(false);
    setConnectedCount((n) => n + 1); onConnected?.(res); runScan();
  }, { fallbackError: failMsg() });

  const mutating = connectingAll || connectingKey !== null || manualAction.busy;
  const blocked = !connected || disabled || scanRes.loading || mutating;
  useEffect(() => { onBusyChange?.(mutating); return () => onBusyChange?.(false); }, [mutating, onBusyChange]);

  const connectCandidate = async (c: ExternalAgentScanCandidate) => {
    const key = candidateKey(c);
    setConnectingKey(key);
    setRowErrors((p) => { if (!(key in p)) return p; const n = { ...p }; delete n[key]; return n; });
    try {
      const res = await api.connectExternalAgent({ clientId, kind: c.kind, envId: c.envId, commandId: generateClientId("agent-connect"), runTest: true });
      if (!mountedRef.current) return;
      scanRes.setData((p) => (p ? {
        ...p,
        candidates: p.candidates.map((i) => (candidateKey(i) === key ? {
          ...i, authenticated: i.authenticated === false ? true : i.authenticated, alreadyConnected: true,
          connectedClientId: res.clientId, connectedVerified: res.verificationLevel === "roundtrip", ...(res.version ? { version: res.version } : {}),
        } : i)),
      } : p));
      setConnectedCount((n) => n + 1); onConnected?.(res);
    } catch (e) { if (mountedRef.current) setRowErrors((p) => ({ ...p, [key]: formatRedactedError(e, failMsg()) })); }
    finally { if (mountedRef.current) setConnectingKey(null); }
  };

  const canSubmitManual = Boolean(!blocked && clientId && dev.selectedId && manual.executable.trim() && (!isCustomAcp || manual.agentRef.trim()));
  const patchManual = (p: Partial<typeof EMPTY_MANUAL>) => { setManual((cur) => ({ ...cur, ...p })); manualAction.clearError(); };
  const submitManual = () => { if (canSubmitManual) void manualAction.run(); };

  const manualFields: ManualField[] = [
    ...(isCustomAcp ? [
      ["label", t("客户端名称", "Client name"), "Kimi Code"] as ManualField,
      ["agentRef", t("客户端标识", "Client ID"), "kimi-code", true, true] as ManualField,
    ] : []),
    ["executable", t("可执行文件绝对路径", "Executable path"), metaForKind(manual.kind)?.[3] ?? "/usr/local/bin/agent", false, true, true],
    ...(isCustomAcp ? [["acpArgs", t("启动参数", "Arguments"), "acp", false, true, true] as ManualField] : []),
  ];

  const body = (
    <>
      {scanRes.loading && !scan && <div className="flex items-center gap-2 text-sm text-muted" role="status"><Spinner size="sm" /><span>{t("正在检测可连接的本地客户端…", "Scanning local agent clients…")}</span></div>}
      {scanRes.error && <StatusAlert status="danger">{scanRes.error}</StatusAlert>}
      {scan && !onlineDevices.length && <p className="text-sm text-muted">{t("暂无在线电脑设备。", "No online computer devices.")}</p>}
      {scan && onlineDevices.length > 0 && !installed.length && !scanRes.loading && <p className="text-sm text-muted">{t("未检测到已安装的本地客户端。", "No installed local clients found.")}</p>}
      {installed.length > 0 && (
        <div className="kulo-list-surface scrollbar max-h-96 overflow-y-auto" role="group" aria-label={t("已检测到的本地客户端", "Detected local clients")}>
          {installed.map((c) => {
            const key = candidateKey(c);
            return (
              <CandidateRow key={key} c={c} multiDevice={multiDevice} rowError={rowErrors[key]} scanning={scanRes.loading}
                connecting={connectingKey === key} blocked={blocked} singleConnectable={connectable.length === 1}
                clientId={clientId} onScan={runScan} onConnect={() => { if (!blocked && clientId) void connectCandidate(c); }} />
            );
          })}
        </div>
      )}
      {scan && onlineDevices.length > 0 && missingLabels.length > 0 && (
        <p className="text-xs text-muted">{t("未检测到：", "Not detected: ")}{formatMissingExternalAgentLabels(missingLabels, t)}</p>
      )}
      {connectedCount > 0 && <p role="status" className="text-xs text-muted">{t(`已连接 ${connectedCount} 个客户端`, `Connected ${connectedCount} client(s)`)}</p>}
      {dev.devices.length > 0 && (
        <Disclosure isExpanded={manualOpen} onExpandedChange={setManualOpen} className="min-w-0">
          <Disclosure.Heading>
            <Disclosure.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl py-1 text-left text-xs text-muted">
              <span>{t("手动指定客户端路径", "Custom client path")}</span><Disclosure.Indicator className="shrink-0 text-muted" />
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Disclosure.Content>
            <Disclosure.Body className="kulo-form-stack pt-2">
              <SelectField label={t("客户端类型", "Client")} variant={fieldVariant} value={manual.kind} isDisabled={blocked}
                options={CLIENT_META.map(([kind, name]) => ({ value: kind, label: kind === "acp" ? t("自定义 ACP", name) : name }))} onChange={(kind) => patchManual({ kind })} />
              {dev.devices.length > 1 && (
                <SelectField label={t("所在设备", "Device")} variant={fieldVariant} value={dev.selectedId || null} isDisabled={blocked}
                  options={dev.devices.map((d) => ({ value: d.id, label: d.name }))} onChange={(id) => { dev.pick(id); manualAction.clearError(); }} />
              )}
              {isCustomAcp && templates.length > 0 && (
                <SelectField label={t("预设模板", "Template")} variant={fieldVariant} value={manual.templateId || null} isDisabled={blocked}
                  placeholder={t("选择 ACP Registry 模板（可选）", "Select ACP Registry template (optional)")}
                  options={templates.map((tpl) => ({ value: tpl.id, label: tpl.name }))}
                  onChange={(id) => { const tpl = templates.find((i) => i.id === id); patchManual({ templateId: id, ...(tpl ? { label: tpl.name, agentRef: tpl.id, acpArgs: tpl.suggestedArgs.join(" ") } : {}) }); }} />
              )}
              {manualFields.map(([key, label, placeholder, req, code, enter]) => (
                <FieldInput key={key} label={label} variant={fieldVariant} value={manual[key]} disabled={blocked}
                  required={req} code={code} placeholder={placeholder} onChange={(v) => patchManual({ [key]: v })} onEnter={enter ? submitManual : undefined} />
              ))}
              {manualAction.error && <p role="alert" className="break-words text-xs text-danger">{manualAction.error}</p>}
              <div className="flex justify-end">
                <Button size="sm" variant="secondary" isPending={manualAction.busy} isDisabled={!canSubmitManual} onPress={submitManual}>{t("检测并连接", "Detect & connect")}</Button>
              </div>
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>
      )}
    </>
  );

  const actions = (
    <>
      {onClose && <Button size="sm" variant="tertiary" isDisabled={mutating} onPress={onClose}>{t("关闭", "Close")}</Button>}
      <Button size="sm" variant="ghost" isPending={scanRes.loading} isDisabled={!connected || disabled || mutating} onPress={runScan}>{t("重新扫描", "Scan again")}</Button>
      {connectable.length > 1 && (
        <Button size="sm" variant="primary" isPending={connectingAll} isDisabled={blocked || !clientId} onPress={async () => {
          if (blocked || !clientId) return;
          setConnectingAll(true);
          try { for (const c of connectable) { if (!mountedRef.current) break; await connectCandidate(c); } }
          finally { if (mountedRef.current) setConnectingAll(false); }
        }}>{t(`全部连接（${connectable.length}）`, `Connect all (${connectable.length})`)}</Button>
      )}
    </>
  );

  if (surface === "overlay") return <>{body}<div className="mt-2 flex flex-wrap justify-end gap-2">{actions}</div></>;
  return <ActionCard title={t("连接 Agent 客户端", "Connect agent clients")} footer={actions}>{body}</ActionCard>;
}

function PersonalAgentConnectCard({
  clientId, connected, disabled = false, envs, currentDeviceId, api = kuloRest, initialScan, onClose, onConnected,
}: ExternalAgentConnectCardProps) {
  const { t } = useI18n();
  const dev = useEnvDevicePicker(connected, envs, currentDeviceId);
  const [cdpUrl, setCdpUrl] = useState("");
  const [agentRef, setAgentRef] = useState("");
  const [savedLabel, setSavedLabel] = useState<string>();

  const findGrok = (list?: ExternalAgentScanCandidate[]) => list?.find((i) => i.kind === "grok-bot" && i.envId === dev.selectedId);
  const initMatch = findGrok(initialScan?.candidates) ?? initialScan?.candidates.find((i) => i.kind === "grok-bot" && i.desktopAppInstalled);
  const grokRes = useAbortableResource(
    (signal) => api.scanExternalAgents({ envId: dev.selectedId, kinds: ["grok-bot"] }, { signal }).then((res) => toGrokApp(findGrok(res.candidates))).catch(() => ({ installed: false })),
    [api, dev.selectedId],
    { enabled: connected && !disabled && Boolean(dev.selectedId) && !initMatch, initialData: toGrokApp(initMatch) },
  );
  const grokApp = initMatch ? toGrokApp(initMatch) : (grokRes.data ?? { installed: false });

  const connectAction = useAsyncAction(async () => {
    setSavedLabel(undefined);
    const res = await api.connectExternalAgent({
      clientId, kind: "grok-bot", envId: dev.selectedId, commandId: generateClientId("agent-personal"),
      runTest: false, experimental: true, cdpUrl: cdpUrl.trim(), agentRef: agentRef.trim(),
    });
    setSavedLabel(res.label); onConnected?.(res);
  }, { fallbackError: failMsg() });

  const blocked = !connected || disabled || connectAction.busy;
  const canSave = Boolean(!blocked && clientId && dev.selectedId && cdpUrl.trim() && agentRef.trim());
  return (
    <ActionCard
      title={t("连接 Personal Agent", "Connect personal agent")}
      footer={onClose && <Button size="sm" variant="tertiary" isDisabled={connectAction.busy} onPress={onClose}>{t("关闭", "Close")}</Button>}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="kulo-item-title">Grok Bot</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {grokApp.installed && <Tag color="success">{grokApp.version ? t(`已安装 ${grokApp.version}`, `Installed ${grokApp.version}`) : t("已安装", "Installed")}</Tag>}
          <Tag color="warning">{t("实验", "Experimental")}</Tag>
        </div>
      </div>
      <div className="kulo-form-stack">
        {dev.devices.length > 1 && (
          <SelectField label={t("所在设备", "Device")} variant="primary" value={dev.selectedId || null} isDisabled={blocked}
            options={dev.devices.map((d) => ({ value: d.id, label: d.name }))} onChange={dev.pick} />
        )}
        <FieldInput label={t("本机调试地址", "Local debug URL")} type="url" placeholder="http://127.0.0.1:9333/" value={cdpUrl} disabled={blocked || !dev.devices.length} onChange={setCdpUrl} />
        <FieldInput label={t("Bot 名称", "Bot name")} code value={agentRef} disabled={blocked || !dev.devices.length} onChange={setAgentRef} />
        {!dev.devices.length && <p className="text-xs text-muted">{t("暂无在线电脑设备。", "No online computer devices.")}</p>}
        {connectAction.error && <p role="alert" className="break-words text-xs text-danger">{connectAction.error}</p>}
        {savedLabel && <p role="status" className="text-xs text-muted">{t(`已保存「${savedLabel}」（停用状态）`, `Saved “${savedLabel}” (disabled)`)}</p>}
        <div className="flex justify-end">
          <Button size="sm" variant="secondary" isPending={connectAction.busy} isDisabled={!canSave} onPress={() => void connectAction.run()}>{t("检查并保存", "Check and save")}</Button>
        </div>
      </div>
    </ActionCard>
  );
}
