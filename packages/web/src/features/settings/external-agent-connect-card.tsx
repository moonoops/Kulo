import { useEffect, useMemo, useState } from "react";
import { Button, Disclosure } from "@heroui/react";
import type {
  AcpRegistryTemplate, EnvNodeDescriptor, ExternalAgentKind, ExternalAgentQuickConnectRequest,
  ExternalAgentQuickConnectResult, ExternalAgentScanCandidate, ExternalAgentScanResult, ExternalClientConnection,
} from "@kulo/protocol";
import { orderDevices } from "../../components/device-identity";
import { AppModal, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate, useI18n } from "../../kulo-i18n";
import { formatRedactedError, generateClientId, useAbortableResource, useAsyncAction, useCurrentDeviceId, useKeyedAction } from "../../lib/async-hooks";
import { ActionCard } from "./model-selection-fields";
import { distinctLabels } from "./option-labels";
import { actionBtn, loadingRow, Note, statusChip } from "./settings-shared-utils";

export interface ExternalAgentConnectApi {
  scanExternalAgents: (body?: { envId?: string; kinds?: ExternalAgentKind[] }, options?: { signal?: AbortSignal }) => Promise<ExternalAgentScanResult>;
  connectExternalAgent: (body: ExternalAgentQuickConnectRequest & { clientId: string }) => Promise<ExternalAgentQuickConnectResult>;
  getAcpRegistryTemplates?: (options?: { refresh?: boolean; signal?: AbortSignal }) => Promise<{ templates: AcpRegistryTemplate[]; fetchedAt: number }>;
}

export interface ExternalAgentConnectCardProps {
  mode: "client" | "personal"; clientId: string; connected: boolean; disabled?: boolean;
  envs: EnvNodeDescriptor[]; existingClients?: readonly ExternalClientConnection[];
  currentDeviceId?: string; api?: ExternalAgentConnectApi;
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
const candidateKey = (c: Pick<ExternalAgentScanCandidate, "kind" | "envId">) => `${c.kind}:${c.envId}`;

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

function useEnvDevicePicker(connected: boolean, envs: readonly EnvNodeDescriptor[], currentDeviceId?: string, scan?: ExternalAgentScanResult | null) {
  const { deviceId: fetchedId } = useCurrentDeviceId({ enabled: connected && currentDeviceId === undefined && envs.length > 0 });
  const resolvedId = currentDeviceId ?? fetchedId ?? undefined;
  const part = useMemo(() => partitionExternalAgentScan(scan ?? undefined, resolvedId), [scan, resolvedId]);
  const devices = useMemo(() => (part.onlineDevices.length ? part.onlineDevices : orderDevices(
    envs.filter((e) => e.online && e.executionKind !== "native-device").map(({ id, name, online }) => ({ id, name, online })),
    { currentDeviceId: resolvedId, preferHub: true },
  )), [part.onlineDevices, envs, resolvedId]);
  const [pickSt, setPickSt] = useState({ id: devices[0]?.id ?? "", picked: false });
  useEffect(() => {
    if (!devices.length) return setPickSt((c) => (c.id ? { ...c, id: "" } : c));
    if (!devices.some((d) => d.id === pickSt.id) || (!pickSt.picked && resolvedId && devices[0]!.id !== pickSt.id)) setPickSt((c) => ({ ...c, id: devices[0]!.id }));
  }, [devices, pickSt.id, pickSt.picked, resolvedId]);
  const labels = distinctLabels(devices, (d) => d.name, (d) => d.id);
  const deviceOptions = devices.map((d) => ({ value: d.id, label: labels.get(d.id)! }));
  return { ...part, devices, labels, deviceOptions, selectedId: pickSt.id || devices[0]?.id || "", pick: (id: string) => setPickSt({ id, picked: true }) };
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
  c, device, multiDevice, rowError, scanning, connecting, blocked, singleConnectable, clientId, onScan, onConnect, onAddAnother,
}: {
  c: ExternalAgentScanCandidate; device: string; multiDevice: boolean; rowError?: string; scanning: boolean;
  connecting: boolean; blocked: boolean; singleConnectable: boolean; clientId: string;
  onScan: () => void; onConnect: () => void; onAddAnother?: () => void;
}) {
  const { t } = useI18n();
  const isConn = c.alreadyConnected && c.connectedVerified, isPend = c.alreadyConnected && !c.connectedVerified, isUnauth = c.authenticated === false;
  const displayLabel = c.label || metaForKind(c.kind)?.[1] || c.kind;
  const actAria = (zh: string, en: string) => t(`${zh} ${displayLabel}（${device}）`, `${en} ${displayLabel} on ${device}`);
  const meta = [
    multiDevice ? device : "", c.version,
    isUnauth ? [t("未登录", "Not signed in"), metaForKind(c.kind)?.[2]].filter(Boolean).join(" · ") : "",
  ].filter(Boolean).join(" · ");

  return (
    <div className="kulo-settings-list-row">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="kulo-item-title break-words">{displayLabel}</span>
          {isUnauth && statusChip(t("未登录", "Not signed in"), "warning")}
          {isPend && !isUnauth && statusChip(t("待验证", "Unverified"))}
        </span>
        {meta && <span className="kulo-item-description break-words">{meta}</span>}
        {rowError && <Note tone="danger" alert>{rowError}</Note>}
      </div>
      {isConn ? (
        <div className="flex shrink-0 items-center gap-1.5">
          {statusChip(t("已连接", "Connected"), "success")}
          {onAddAnother && (
            <Button size="sm" variant="ghost" className="shrink-0" isDisabled={blocked || !clientId}
              aria-label={actAria("再添一个", "Add another")} onPress={onAddAnother}>
              {t("再添一个", "Add another")}
            </Button>
          )}
        </div>
      ) : isUnauth ? (
          <Button size="sm" variant="secondary" className="shrink-0" isPending={scanning} isDisabled={blocked} aria-label={actAria("重新检测", "Re-check")} onPress={onScan}>{t("重试", "Retry")}</Button>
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
  surface, clientId, connected, disabled = false, envs, existingClients, currentDeviceId,
  api = kuloRest, initialScan, onClose, onConnected, onBusyChange,
}: Omit<ExternalAgentConnectCardProps, "mode"> & { surface: "card" | "overlay"; onBusyChange?: (busy: boolean) => void }) {
  const { t } = useI18n();
  const fieldVariant = surface === "overlay" ? "secondary" : "primary";
  const [st, setSt] = useState({ rowErrors: {} as Record<string, string>, connectedCount: 0, manualOpen: false, manual: EMPTY_MANUAL });
  const act = useKeyedAction(failMsg());
  const { rowErrors, connectedCount, manualOpen, manual } = st;
  const patchSt = (p: Partial<typeof st> | ((c: typeof st) => typeof st)) => setSt((c) => (typeof p === "function" ? p(c) : { ...c, ...p }));

  const scanRes = useAbortableResource(
    (signal) => api.scanExternalAgents({}, { signal }), [api],
    { enabled: !initialScan && connected && !disabled, initialData: initialScan ?? null, fallbackError: failMsg(), onSuccess: () => patchSt({ rowErrors: {} }) },
  );
  const tplRes = useAbortableResource(
    (signal) => api.getAcpRegistryTemplates!({ signal }).then((r) => r.templates), [api],
    { enabled: manual.kind === "acp" && connected && !disabled && Boolean(api.getAcpRegistryTemplates), initialData: [] },
  );
  const scan = scanRes.data, templates = tplRes.data ?? [], runScan = () => { if (connected && !disabled) void scanRes.reload(); };
  const dev = useEnvDevicePicker(connected, envs, currentDeviceId, scan);
  const { onlineDevices, multiDevice, installed, connectable, missingLabels } = dev;
  const isCustomAcp = manual.kind === "acp", mutating = Boolean(act.busy), blocked = !connected || disabled || scanRes.loading || mutating;
  useEffect(() => {
    onBusyChange?.(mutating);
    return () => onBusyChange?.(false);
  }, [mutating, onBusyChange]);

  const connectOne = async (c: ExternalAgentScanCandidate) => {
    const key = candidateKey(c);
    patchSt((cur) => {
      if (!(key in cur.rowErrors)) return cur;
      const next = { ...cur.rowErrors };
      delete next[key];
      return { ...cur, rowErrors: next };
    });
    try {
      const res = await api.connectExternalAgent({ clientId, kind: c.kind, envId: c.envId, commandId: generateClientId("agent-connect"), runTest: true });
      if (!act.mounted.current) return;
      scanRes.setData((p) => (p ? {
        ...p,
        candidates: p.candidates.map((i) => (candidateKey(i) === key ? {
          ...i, authenticated: i.authenticated === false ? true : i.authenticated, alreadyConnected: true,
          connectedClientId: res.clientId, connectedVerified: res.verificationLevel === "roundtrip", ...(res.version ? { version: res.version } : {}),
        } : i)),
      } : p));
      patchSt((cur) => ({ ...cur, connectedCount: cur.connectedCount + 1 }));
      onConnected?.(res);
    } catch (e) { if (act.mounted.current) patchSt((cur) => ({ ...cur, rowErrors: { ...cur.rowErrors, [key]: formatRedactedError(e, failMsg()) } })); }
  };

  const canSubmitManual = Boolean(
    !blocked && clientId && dev.selectedId
    && (!isCustomAcp || (manual.executable.trim() && manual.agentRef.trim())),
  );
  const patchManual = (p: Partial<typeof EMPTY_MANUAL>) => {
    patchSt((cur) => ({ ...cur, manual: { ...cur.manual, ...p } }));
    act.setError(undefined);
  };
  const openAddAnother = (c: ExternalAgentScanCandidate) => {
    const displayLabel = c.label || metaForKind(c.kind)?.[1] || c.kind;
    const sameCount = Math.max(existingClients?.filter((x) => x.kind === c.kind && x.envId === c.envId).length ?? 0, 1);
    dev.pick(c.envId);
    patchSt((cur) => ({
      ...cur,
      manualOpen: true,
      manual: {
        ...EMPTY_MANUAL,
        kind: c.kind,
        label: `${displayLabel} ${sameCount + 1}`,
        executable: c.executable ?? "",
      },
    }));
    act.setError(undefined);
  };
  const submitManual = () => {
    if (!canSubmitManual) return;
    void act.run("manual", async () => {
      const args = isCustomAcp ? parseAcpArgsInput(manual.acpArgs) : [];
      const executable = manual.executable.trim();
      const agentRef = manual.agentRef.trim();
      const label = manual.label.trim();
      const res = await api.connectExternalAgent({
        clientId, kind: manual.kind, envId: dev.selectedId,
        ...(executable ? { executable } : {}),
        ...(agentRef ? { agentRef } : {}),
        ...(label ? { label } : {}),
        ...(isCustomAcp && args.length ? { acpArgs: args } : {}),
        ...(!isCustomAcp && !agentRef ? { createInstance: true } : {}),
        commandId: generateClientId("agent-manual"), runTest: true,
      });
      patchSt((cur) => ({ ...cur, manual: { ...EMPTY_MANUAL, kind: cur.manual.kind }, manualOpen: false, connectedCount: cur.connectedCount + 1 }));
      onConnected?.(res);
      runScan();
    });
  };

  const kindLabel = metaForKind(manual.kind)?.[1] ?? "Agent";
  const manualFields: ManualField[] = [
    ["label", isCustomAcp ? t("客户端名称", "Client name") : t("显示名称", "Display name"), isCustomAcp ? "Kimi Code" : `${kindLabel} 2`, false, false, false],
    ["agentRef", isCustomAcp ? t("客户端标识", "Client ID") : t("实例标识", "Instance ID"), isCustomAcp ? "kimi-code" : t("可选，留空自动编号", "Optional, auto-numbered"), isCustomAcp, true, false],
    ["executable", t("可执行文件绝对路径", "Executable path"), metaForKind(manual.kind)?.[3] ?? "/usr/local/bin/agent", isCustomAcp, true, true],
    ...(isCustomAcp ? [["acpArgs", t("启动参数", "Arguments"), "acp", false, true, true] as ManualField] : []),
  ];

  const body = (
    <>
      {scanRes.loading && !scan && loadingRow(t("正在检测可连接的本地客户端…", "Scanning local agent clients…"))}
      {scanRes.error && <StatusAlert status="danger">{scanRes.error}</StatusAlert>}
      {scan && !onlineDevices.length && <p className="text-sm text-muted">{t("暂无在线电脑设备。", "No online computer devices.")}</p>}
      {scan && onlineDevices.length > 0 && !installed.length && !scanRes.loading && <p className="text-sm text-muted">{t("未检测到已安装的本地客户端。", "No installed local clients found.")}</p>}
      {installed.length > 0 && (
        <div className="kulo-list-surface scrollbar max-h-96 overflow-y-auto" role="group" aria-label={t("已检测到的本地客户端", "Detected local clients")}>
          {installed.map((c) => {
            const key = candidateKey(c);
            return (
              <CandidateRow key={key} c={c} device={dev.labels.get(c.envId) || c.envName || c.envId} multiDevice={multiDevice}
                rowError={rowErrors[key]} scanning={scanRes.loading}
                connecting={act.busy === `one:${key}`} blocked={blocked} singleConnectable={connectable.length === 1}
                clientId={clientId} onScan={runScan}
                onAddAnother={() => openAddAnother(c)}
                onConnect={() => { if (!blocked && clientId) void act.run(`one:${key}`, () => connectOne(c), { keepError: true }); }} />
            );
          })}
        </div>
      )}
      {scan && onlineDevices.length > 0 && missingLabels.length > 0 && (
        <p className="text-xs text-muted">{t("未检测到：", "Not detected: ")}{formatMissingExternalAgentLabels(missingLabels, t)}</p>
      )}
      {connectedCount > 0 && <Note>{t(`已连接 ${connectedCount} 个客户端`, `Connected ${connectedCount} client(s)`)}</Note>}
      {dev.devices.length > 0 && (
        <Disclosure isExpanded={manualOpen} onExpandedChange={(open) => patchSt({ manualOpen: open })} className="min-w-0">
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
                  options={dev.deviceOptions}
                  onChange={(id) => {
                    dev.pick(id);
                    act.setError(undefined);
                  }} />
              )}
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
                  isRequired={req} code={code} placeholder={placeholder} onChange={(v) => patchManual({ [key]: v })} onEnter={enter ? submitManual : undefined} />
              ))}
              {act.error && <Note tone="danger" alert>{act.error}</Note>}
              <div className="flex justify-end">
                {actionBtn(t("检测并连接", "Detect & connect"), submitManual, { variant: "secondary", isPending: act.busy === "manual", isDisabled: !canSubmitManual })}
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
      {actionBtn(t("重新扫描", "Scan again"), runScan, { isPending: scanRes.loading, isDisabled: !connected || disabled || mutating })}
      {connectable.length > 1 && actionBtn(t(`全部连接（${connectable.length}）`, `Connect all (${connectable.length})`), () => {
        if (!blocked && clientId) void act.run("all", async () => {
          for (const c of connectable) {
            if (!act.mounted.current) break;
            await connectOne(c);
          }
        }, { keepError: true });
      }, { variant: "primary", isPending: act.busy === "all", isDisabled: blocked || !clientId })}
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
