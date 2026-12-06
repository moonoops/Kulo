import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Card, Chip, Disclosure, Input, Label, Spinner, TextField } from "@heroui/react";
import type {
  AcpRegistryTemplate, EnvNodeDescriptor, ExternalAgentKind, ExternalAgentQuickConnectRequest,
  ExternalAgentQuickConnectResult, ExternalAgentScanCandidate, ExternalAgentScanResult,
} from "@kulo/protocol";
import { orderDevices } from "../../components/device-identity";
import { AppModal, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate, useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId, useCurrentDeviceId } from "../../lib/async-hooks";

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
const errText = (e: unknown) => formatRedactedError(e, translate("连接失败，请重试。", "Connection failed. Please retry."));
const EMPTY_MANUAL = { kind: "codex" as ExternalAgentKind, executable: "", agentRef: "", label: "", acpArgs: "", templateId: "" };
const toGrokApp = (c?: ExternalAgentScanCandidate) => (c?.desktopAppInstalled ? { installed: true, version: c.version } : { installed: false });

export const externalAgentCandidateKey = (c: Pick<ExternalAgentScanCandidate, "kind" | "envId">): string => `${c.kind}:${c.envId}`;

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

export function formatMissingExternalAgentLabels(missingLabels: readonly string[], t: (zh: string, en: string) => string): string {
  return missingLabels.length <= 3
    ? missingLabels.join(" · ")
    : `${missingLabels.slice(0, 3).join(" · ")} ${t(`等 ${missingLabels.length} 项`, `+${missingLabels.length - 3} more`)}`;
}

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

function useEnvDevicePicker(connected: boolean, envs: readonly EnvNodeDescriptor[], currentDeviceId?: string, scan?: ExternalAgentScanResult) {
  const { deviceId: fetchedId } = useCurrentDeviceId({ enabled: connected && currentDeviceId === undefined && envs.length > 0 });
  const resolvedId = currentDeviceId ?? fetchedId ?? undefined;
  const part = useMemo(() => partitionExternalAgentScan(scan, resolvedId), [scan, resolvedId]);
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

function AgentInput({ label, value, onChange, variant, disabled, required, placeholder, type, code, onEnter }: {
  label: string; value: string; onChange: (v: string) => void; variant: "primary" | "secondary";
  disabled: boolean; required?: boolean; placeholder?: string; type?: "url"; code?: boolean; onEnter?: () => void;
}) {
  return (
    <TextField className="kulo-form-field" variant={variant === "primary" ? "primary" : "secondary"} isRequired={required} value={value} onChange={onChange} isDisabled={disabled}>
      <Label>{label}</Label>
      <Input
        type={type} placeholder={placeholder} autoComplete={code || type === "url" ? "off" : undefined}
        spellCheck={code || type === "url" ? false : undefined}
        onKeyDown={onEnter ? (e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); onEnter(); } } : undefined}
      />
    </TextField>
  );
}

export function ExternalAgentConnectCard(props: ExternalAgentConnectCardProps) {
  return props.mode === "personal" ? <PersonalAgentConnectCard {...props} /> : <LocalClientConnectCard {...props} />;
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

function LocalClientConnectCard(props: ExternalAgentConnectCardProps) {
  const { t } = useI18n();
  const title = t("连接 Agent 客户端", "Connect agent clients");
  return (
    <Card variant="secondary" className="min-w-0 gap-3 rounded-2xl p-4" aria-label={title}>
      <Card.Header><Card.Title className="text-sm">{title}</Card.Title></Card.Header>
      <LocalClientConnectInner {...props} surface="card" />
    </Card>
  );
}

function CandidateRow({
  c, multiDevice, rowError, scanning, connecting, blocked, singleConnectable, clientId, onScan, onConnect,
}: {
  c: ExternalAgentScanCandidate; multiDevice: boolean; rowError?: string; scanning: boolean;
  connecting: boolean; blocked: boolean; singleConnectable: boolean; clientId: string;
  onScan: () => void; onConnect: () => void;
}) {
  const { t } = useI18n();
  const isConn = c.alreadyConnected && c.connectedVerified;
  const isPend = c.alreadyConnected && !c.connectedVerified;
  const isUnauth = c.authenticated === false;
  const meta = [
    multiDevice ? c.envName : "", c.version,
    isUnauth ? [t("未登录", "Not signed in"), metaForKind(c.kind)?.[2]].filter(Boolean).join(" · ") : "",
  ].filter(Boolean).join(" · ");

  return (
    <div className="kulo-settings-list-row">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="kulo-item-title break-words">{c.label}</span>
          {isUnauth && <Chip size="sm" variant="soft" color="warning" className="shrink-0 whitespace-nowrap">{t("未登录", "Not signed in")}</Chip>}
          {isPend && !isUnauth && <Chip size="sm" variant="soft" className="shrink-0 whitespace-nowrap">{t("待验证", "Unverified")}</Chip>}
        </span>
        {meta && <span className="kulo-item-description break-words">{meta}</span>}
        {rowError && <span role="alert" className="break-words text-xs text-danger">{rowError}</span>}
      </div>
      {isConn ? <Chip size="sm" variant="soft" color="success" className="shrink-0 whitespace-nowrap">{t("已连接", "Connected")}</Chip>
        : isUnauth ? (
          <Button size="sm" variant="secondary" className="shrink-0" isPending={scanning} isDisabled={blocked}
            aria-label={t(`重新检测 ${c.label}（${c.envName}）`, `Re-check ${c.label} on ${c.envName}`)} onPress={onScan}>
            {t("重试", "Retry")}
          </Button>
        ) : (
          <Button size="sm" variant={singleConnectable ? "primary" : "secondary"} className="shrink-0"
            aria-label={t(`连接 ${c.label}（${c.envName}）`, `Connect ${c.label} on ${c.envName}`)}
            isPending={connecting} isDisabled={blocked || !clientId} onPress={onConnect}>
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

  const [scan, setScan] = useState<ExternalAgentScanResult | undefined>(initialScan);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string>();
  const [connectingKey, setConnectingKey] = useState<string | null>(null);
  const [connectingAll, setConnectingAll] = useState(false);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [connectedCount, setConnectedCount] = useState(0);
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState(EMPTY_MANUAL);
  const [templates, setTemplates] = useState<AcpRegistryTemplate[]>([]);
  const [manualConnecting, setManualConnecting] = useState(false);
  const [manualError, setManualError] = useState<string>();

  const refs = useRef({ mounted: true, abort: null as AbortController | null, scanned: Boolean(initialScan), registry: false }).current;
  useEffect(() => { refs.mounted = true; return () => { refs.mounted = false; refs.abort?.abort(); }; }, []);

  useEffect(() => {
    if (manual.kind !== "acp" || !connected || disabled || refs.registry || !api.getAcpRegistryTemplates) return;
    refs.registry = true;
    const ctrl = new AbortController();
    void api.getAcpRegistryTemplates({ signal: ctrl.signal }).then((r) => { if (!ctrl.signal.aborted && refs.mounted) setTemplates(r.templates); }).catch(() => {});
    return () => ctrl.abort();
  }, [manual.kind, connected, disabled, api]);

  const runScan = useCallback(async () => {
    if (!connected || disabled) return;
    refs.abort?.abort();
    const ctrl = new AbortController();
    refs.abort = ctrl;
    setScanning(true);
    setScanError(undefined);
    try {
      const next = await api.scanExternalAgents({}, { signal: ctrl.signal });
      if (refs.mounted && !ctrl.signal.aborted) { setScan(next); setRowErrors({}); }
    } catch (e) { if (refs.mounted && !ctrl.signal.aborted) setScanError(errText(e)); }
    finally { if (refs.mounted && refs.abort === ctrl) setScanning(false); }
  }, [api, connected, disabled]);

  useEffect(() => { if (!refs.scanned && connected && !disabled) { refs.scanned = true; void runScan(); } }, [connected, disabled, runScan]);

  const dev = useEnvDevicePicker(connected, envs, currentDeviceId, scan);
  const { onlineDevices, multiDevice, installed, connectable, missingLabels } = dev;
  const mutating = connectingAll || connectingKey !== null || manualConnecting;
  const blocked = !connected || disabled || scanning || mutating;
  useEffect(() => { onBusyChange?.(mutating); return () => onBusyChange?.(false); }, [mutating, onBusyChange]);

  const connectCandidate = async (c: ExternalAgentScanCandidate) => {
    const key = externalAgentCandidateKey(c);
    setConnectingKey(key);
    setRowErrors((p) => { if (!(key in p)) return p; const n = { ...p }; delete n[key]; return n; });
    try {
      const res = await api.connectExternalAgent({ clientId, kind: c.kind, envId: c.envId, commandId: generateClientId("agent-connect"), runTest: true });
      if (!refs.mounted) return;
      setScan((p) => p ? {
        ...p,
        candidates: p.candidates.map((i) => externalAgentCandidateKey(i) === key ? {
          ...i, authenticated: i.authenticated === false ? true : i.authenticated, alreadyConnected: true,
          connectedClientId: res.clientId, connectedVerified: res.verificationLevel === "roundtrip",
          ...(res.version ? { version: res.version } : {}),
        } : i),
      } : p);
      setConnectedCount((n) => n + 1);
      onConnected?.(res);
    } catch (e) { if (refs.mounted) setRowErrors((p) => ({ ...p, [key]: errText(e) })); }
    finally { if (refs.mounted) setConnectingKey(null); }
  };

  const isCustomAcp = manual.kind === "acp";
  const canSubmitManual = Boolean(!blocked && clientId && dev.selectedId && manual.executable.trim() && (!isCustomAcp || manual.agentRef.trim()));
  const patchManual = (p: Partial<typeof EMPTY_MANUAL>) => { setManual((cur) => ({ ...cur, ...p })); setManualError(undefined); };

  const connectManual = async () => {
    if (!canSubmitManual) return;
    setManualConnecting(true); setManualError(undefined);
    try {
      const args = isCustomAcp ? parseAcpArgsInput(manual.acpArgs) : [];
      const res = await api.connectExternalAgent({
        clientId, kind: manual.kind, envId: dev.selectedId, executable: manual.executable.trim(),
        ...(isCustomAcp ? { agentRef: manual.agentRef.trim() } : {}),
        ...(isCustomAcp && args.length ? { acpArgs: args } : {}),
        ...(isCustomAcp && manual.label.trim() ? { label: manual.label.trim() } : {}),
        commandId: generateClientId("agent-manual"), runTest: true,
      });
      if (!refs.mounted) return;
      setManual((p) => ({ ...EMPTY_MANUAL, kind: p.kind })); setManualOpen(false);
      setConnectedCount((n) => n + 1); onConnected?.(res); void runScan();
    } catch (e) { if (refs.mounted) setManualError(errText(e)); }
    finally { if (refs.mounted) setManualConnecting(false); }
  };

  const body = (
    <>
      {scanning && !scan && <div className="flex items-center gap-2 text-sm text-muted" role="status"><Spinner size="sm" /><span>{t("正在检测可连接的本地客户端…", "Scanning local agent clients…")}</span></div>}
      {scanError && <StatusAlert status="danger">{scanError}</StatusAlert>}
      {scan && !onlineDevices.length && <p className="text-sm text-muted">{t("暂无在线电脑设备。", "No online computer devices.")}</p>}
      {scan && onlineDevices.length > 0 && !installed.length && !scanning && <p className="text-sm text-muted">{t("未检测到已安装的本地客户端。", "No installed local clients found.")}</p>}
      {installed.length > 0 && (
        <div className="kulo-list-surface scrollbar max-h-96 overflow-y-auto" role="group" aria-label={t("已检测到的本地客户端", "Detected local clients")}>
          {installed.map((c) => {
            const key = externalAgentCandidateKey(c);
            return (
              <CandidateRow key={key} c={c} multiDevice={multiDevice} rowError={rowErrors[key]} scanning={scanning}
                connecting={connectingKey === key} blocked={blocked} singleConnectable={connectable.length === 1}
                clientId={clientId} onScan={() => void runScan()} onConnect={() => { if (!blocked && clientId) void connectCandidate(c); }} />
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
                  options={dev.devices.map((d) => ({ value: d.id, label: d.name }))} onChange={(id) => { dev.pick(id); setManualError(undefined); }} />
              )}
              {isCustomAcp && templates.length > 0 && (
                <SelectField label={t("预设模板", "Template")} variant={fieldVariant} value={manual.templateId || null} isDisabled={blocked}
                  placeholder={t("选择 ACP Registry 模板（可选）", "Select ACP Registry template (optional)")}
                  options={templates.map((tpl) => ({ value: tpl.id, label: tpl.name }))}
                  onChange={(id) => { const tpl = templates.find((i) => i.id === id); patchManual({ templateId: id, ...(tpl ? { label: tpl.name, agentRef: tpl.id, acpArgs: tpl.suggestedArgs.join(" ") } : {}) }); }} />
              )}
              {isCustomAcp && (
                <>
                  <AgentInput label={t("客户端名称", "Client name")} variant={fieldVariant} value={manual.label} disabled={blocked} placeholder="Kimi Code" onChange={(label) => patchManual({ label })} />
                  <AgentInput label={t("客户端标识", "Client ID")} variant={fieldVariant} value={manual.agentRef} disabled={blocked} required code placeholder="kimi-code" onChange={(agentRef) => patchManual({ agentRef })} />
                </>
              )}
              <AgentInput label={t("可执行文件绝对路径", "Executable path")} variant={fieldVariant} value={manual.executable} disabled={blocked} code
                placeholder={metaForKind(manual.kind)?.[3] ?? "/usr/local/bin/agent"} onChange={(executable) => patchManual({ executable })} onEnter={() => void connectManual()} />
              {isCustomAcp && (
                <AgentInput label={t("启动参数", "Arguments")} variant={fieldVariant} value={manual.acpArgs} disabled={blocked} code placeholder="acp"
                  onChange={(acpArgs) => patchManual({ acpArgs })} onEnter={() => void connectManual()} />
              )}
              {manualError && <p role="alert" className="break-words text-xs text-danger">{manualError}</p>}
              <div className="flex justify-end">
                <Button size="sm" variant="secondary" isPending={manualConnecting} isDisabled={!canSubmitManual} onPress={() => void connectManual()}>{t("检测并连接", "Detect & connect")}</Button>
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
      <Button size="sm" variant="ghost" isPending={scanning} isDisabled={!connected || disabled || mutating} onPress={() => void runScan()}>{t("重新扫描", "Scan again")}</Button>
      {connectable.length > 1 && (
        <Button size="sm" variant="primary" isPending={connectingAll} isDisabled={blocked || !clientId} onPress={async () => {
          if (blocked || !clientId) return;
          setConnectingAll(true);
          try { for (const c of connectable) { if (!refs.mounted) break; await connectCandidate(c); } }
          finally { if (refs.mounted) setConnectingAll(false); }
        }}>{t(`全部连接（${connectable.length}）`, `Connect all (${connectable.length})`)}</Button>
      )}
    </>
  );

  return surface === "overlay"
    ? <>{body}<div className="mt-2 flex flex-wrap justify-end gap-2">{actions}</div></>
    : <><Card.Content className="flex min-w-0 flex-col gap-3">{body}</Card.Content><Card.Footer className="flex-wrap justify-end gap-2">{actions}</Card.Footer></>;
}

function PersonalAgentConnectCard({
  clientId, connected, disabled = false, envs, currentDeviceId, api = kuloRest, initialScan, onClose, onConnected,
}: ExternalAgentConnectCardProps) {
  const { t } = useI18n();
  const dev = useEnvDevicePicker(connected, envs, currentDeviceId);
  const [cdpUrl, setCdpUrl] = useState("");
  const [agentRef, setAgentRef] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [savedLabel, setSavedLabel] = useState<string>();
  const [grokApp, setGrokApp] = useState(() => toGrokApp(initialScan?.candidates.find((i) => i.kind === "grok-bot" && i.desktopAppInstalled)));
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const blocked = !connected || disabled || busy;
  useEffect(() => {
    if (!connected || disabled || !dev.selectedId) return;
    const initMatch = initialScan?.candidates.find((i) => i.kind === "grok-bot" && i.envId === dev.selectedId);
    if (initMatch) { setGrokApp(toGrokApp(initMatch)); return; }
    const ctrl = new AbortController();
    void api.scanExternalAgents({ envId: dev.selectedId, kinds: ["grok-bot"] }, { signal: ctrl.signal })
      .then((res) => { if (mounted.current && !ctrl.signal.aborted) setGrokApp(toGrokApp(res.candidates.find((i) => i.kind === "grok-bot" && i.envId === dev.selectedId))); })
      .catch(() => { if (mounted.current && !ctrl.signal.aborted) setGrokApp({ installed: false }); });
    return () => ctrl.abort();
  }, [connected, disabled, dev.selectedId, api, initialScan]);

  const connectGrok = async () => {
    if (blocked || !clientId || !dev.selectedId || !cdpUrl.trim() || !agentRef.trim()) return;
    setBusy(true); setError(undefined); setSavedLabel(undefined);
    try {
      const res = await api.connectExternalAgent({
        clientId, kind: "grok-bot", envId: dev.selectedId, commandId: generateClientId("agent-personal"),
        runTest: false, experimental: true, cdpUrl: cdpUrl.trim(), agentRef: agentRef.trim(),
      });
      if (!mounted.current) return;
      setSavedLabel(res.label); onConnected?.(res);
    } catch (e) { if (mounted.current) setError(errText(e)); }
    finally { if (mounted.current) setBusy(false); }
  };

  const title = t("连接 Personal Agent", "Connect personal agent");
  return (
    <Card variant="secondary" className="min-w-0 gap-3 rounded-2xl p-4" aria-label={title}>
      <Card.Header><Card.Title className="text-sm">{title}</Card.Title></Card.Header>
      <Card.Content className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="kulo-item-title">Grok Bot</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {grokApp.installed && (
              <Chip size="sm" variant="soft" color="success">{grokApp.version ? t(`已安装 ${grokApp.version}`, `Installed ${grokApp.version}`) : t("已安装", "Installed")}</Chip>
            )}
            <Chip size="sm" variant="soft" color="warning">{t("实验", "Experimental")}</Chip>
          </div>
        </div>
        <div className="kulo-form-stack">
          {dev.devices.length > 1 && (
            <SelectField label={t("所在设备", "Device")} variant="primary" value={dev.selectedId || null} isDisabled={blocked}
              options={dev.devices.map((d) => ({ value: d.id, label: d.name }))} onChange={dev.pick} />
          )}
          <AgentInput label={t("本机调试地址", "Local debug URL")} variant="primary" type="url" placeholder="http://127.0.0.1:9333/" value={cdpUrl} disabled={blocked || !dev.devices.length} onChange={setCdpUrl} />
          <AgentInput label={t("Bot 名称", "Bot name")} variant="primary" code value={agentRef} disabled={blocked || !dev.devices.length} onChange={setAgentRef} />
          {!dev.devices.length && <p className="text-xs text-muted">{t("暂无在线电脑设备。", "No online computer devices.")}</p>}
          {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
          {savedLabel && <p role="status" className="text-xs text-muted">{t(`已保存「${savedLabel}」（停用状态）`, `Saved “${savedLabel}” (disabled)`)}</p>}
          <div className="flex justify-end">
            <Button size="sm" variant="secondary" isPending={busy} isDisabled={blocked || !clientId || !dev.selectedId || !cdpUrl.trim() || !agentRef.trim()} onPress={() => void connectGrok()}>
              {t("检查并保存", "Check and save")}
            </Button>
          </div>
        </div>
      </Card.Content>
      {onClose && <Card.Footer className="flex-wrap justify-end gap-2"><Button size="sm" variant="tertiary" isDisabled={busy} onPress={onClose}>{t("关闭", "Close")}</Button></Card.Footer>}
    </Card>
  );
}
