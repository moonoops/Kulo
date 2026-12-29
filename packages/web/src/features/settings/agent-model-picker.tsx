import { useLayoutEffect, useRef, useState } from "react";
import { Button, ListBox, SearchField, Spinner } from "@heroui/react";
import { GridList, GridListItem } from "react-aria-components";
import {
  AUTO_SCAN_EXTERNAL_AGENT_KINDS, EXTERNAL_CHAT_KINDS, MAIN_BRAIN_SUPPORTED_KINDS, externalClientConnectionId, externalClientDisplayName,
  type EnvNodeDescriptor, type ExternalAgentKind, type ExternalAgentScanCandidate, type ExternalClientConnection, type KuloSettingsView,
} from "@kulo/protocol";
import { AppModal, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { generateClientId, useKeyedAction } from "../../lib/async-hooks";
import { specialistClients } from "../collaboration/workspace-agents";
import { connectDiscoveredAgent, useExternalAgentDiscovery, verifyConnectedAgent } from "./external-agent-discovery";
import type { chatModelPicker } from "./main-brain-provider-options";
import { ModelMark } from "./model-mark";
import { distinctLabels } from "./option-labels";
import type { ProviderModelGroup } from "./settings-helpers";
import { useSettingsPending } from "./settings-save-activity";
import { Note, loadingRow } from "./settings-shared-utils";
import "./agent-model-picker.css";

export const choiceId = (provider: string, model: string) => JSON.stringify([provider, model]);
const chatKinds = new Set<ExternalAgentKind>(EXTERNAL_CHAT_KINDS);
const primaryKinds: ExternalAgentKind[] = [...MAIN_BRAIN_SUPPORTED_KINDS];
const scannable = AUTO_SCAN_EXTERNAL_AGENT_KINDS.filter(kind => chatKinds.has(kind));
const piOnly: ExternalAgentKind[] = ["pi"];

type Picker = ReturnType<typeof chatModelPicker>;
interface Props {
  settings: KuloSettingsView; envs: EnvNodeDescriptor[]; picker: Picker; selectedKey: string | null;
  onSettingsUpdated: (view: KuloSettingsView) => void; onClose: () => void; onSelect: (key: string) => void;
  disabled: boolean; specialist?: boolean; loading: boolean; catalogError: boolean; refresh: () => Promise<void>;
  followPrimary?: { disabled: boolean };
}
interface Source {
  id: string; label: string; accountLabel?: string; kind?: ExternalAgentKind; client?: ExternalClientConnection;
  candidate?: ExternalAgentScanCandidate; group?: ProviderModelGroup;
  state: "ready" | "connect" | "verify" | "login" | "missing" | "sync";
}

// A scan describes the installed default app. Custom instances have their own
// verification, labels and model catalogs, including on the same computer.
function externalSources(clients: ExternalClientConnection[], candidates: ExternalAgentScanCandidate[], groups: Picker["groups"], allowed: ReadonlySet<ExternalAgentKind>) {
  const rows = new Map<string, Source>();
  for (const client of clients) {
    if (!allowed.has(client.kind)) continue;
    const id = "client:" + client.id;
    const group = groups.find(g => g.providerId === id);
    rows.set(id, { id, label: externalClientDisplayName(client), kind: client.kind, client, group,
      state: client.verifiedAt && (client.kind !== "codex" || group) ? "ready" : "verify" });
  }
  for (const c of candidates) {
    if (!allowed.has(c.kind)) continue;
    const id = "client:" + (c.connectedClientId || externalClientConnectionId(c));
    const saved = rows.get(id);
    if (saved?.client && (saved.client.agentRef || saved.client.kind !== c.kind || saved.client.executable && saved.client.executable !== c.executable)) continue;
    if (!c.installed || c.status !== "supported" || (c.kind === "codex" && c.canChat !== true)) {
      if (saved) saved.state = "missing";
      continue;
    }
    const state = c.authenticated === false ? "login" : saved ? (c.alreadyConnected && !c.connectedVerified ? "verify" : saved.state)
      : c.alreadyConnected ? "sync" : "connect";
    rows.set(id, { ...saved, id, label: saved?.label || c.label, kind: c.kind, state, candidate: c });
  }
  const items = Array.from(rows.values());
  const labels = distinctLabels(items, item => item.label, item => item.id.slice("client:".length));
  return items.map(item => ({ ...item, label: labels.get(item.id.slice("client:".length))! }));
}

export function AgentModelPicker(p: Props) {
  const { t } = useI18n();
  const { settings, picker, specialist, disabled } = p;
  const clients = Object.values((specialist ? specialistClients(settings) : settings.externalClients) ?? {});
  const pinned = clients.find(c => "client:" + c.id === picker.providerId);
  const kinds = specialist ? piOnly : picker.scope === "kulo" ? primaryKinds : scannable;
  const dev = useExternalAgentDiscovery({ envs: p.envs, connected: !disabled, preferredId: pinned?.envId,
    kinds });
  const [clientId] = useState(() => generateClientId("agent-model"));
  const [browsing, setBrowsing] = useState<string>();
  const action = useKeyedAction(t("操作失败，请重试。", "Action failed. Try again."));
  const busy = !!action.busy;
  useSettingsPending(busy);
  const locked = disabled || busy;
  const root = useRef<HTMLDivElement>(null);
  // Replacing an action with progress can remove the focused button. Keep
  // Escape and Tab inside this dialog without taking focus from another control.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) root.current?.focus({ preventScroll: true });
  }, [busy, dev.loading]);
  const device = dev.devices.find(d => d.id === dev.selectedId);
  const external = externalSources(clients.filter(c => c.envId === dev.selectedId), dev.candidates, picker.groups, kinds === scannable ? chatKinds : new Set(kinds));
  const direct: Source[] = picker.groups.filter(g => !g.providerId.startsWith("client:") && g.models.length)
    .map(group => ({ id: group.providerId, label: group.label, ...(group.accountLabel ? { accountLabel: group.accountLabel } : {}), group, state: "ready" }));
  const sources = [...external, ...direct];
  const active = sources.find(s => s.id === (browsing ?? picker.providerId))
    ?? external.find(s => s.state === "ready") ?? (browsing === "" ? external[0] : direct[0] ?? external[0]);
  const offline = device?.online === false;
  const activeOffline = offline && !!active?.kind;
  const follow = p.followPrimary ? t("跟随主模型", "Follow primary model") : t("跟随 Kulo", "Follow Kulo");
  const rescan = () => { action.setError(undefined); dev.rescan(); };
  function browse(id: string) {
    if (locked) return;
    dev.pick(dev.selectedId);
    setBrowsing(id);
    action.setError(undefined);
  }
  function enable(source: Source) {
    if (locked || offline || dev.loading || dev.error) return;
    browse(source.id);
    const { client, candidate } = source;
    const expectedRevision = settings.blocks.roles.revision;
    void action.run(source.id, async () => {
      if (source.state === "sync") return kuloRest.getSettings();
      const result = client ? await verifyConnectedAgent(kuloRest, client.id, client, expectedRevision)
        : candidate && await connectDiscoveredAgent(kuloRest, clientId, candidate, expectedRevision);
      if (!result) throw new Error(t("请重新扫描。", "Scan again."));
      if (candidate) dev.acceptConnection(result);
      setBrowsing("client:" + result.clientId);
      return result.settings;
    }, { onSuccess: p.onSettingsUpdated });
  }
  function refreshModels() {
    if (!active || activeOffline || locked) return;
    const client = active.client;
    browse(active.id);
    void action.run("refresh", async () => {
      if (!client) return p.refresh();
      const result = await kuloRest.refreshExternalClient(client.id);
      p.onSettingsUpdated(result.settings);
    });
  }
  function list(rows: Source[], label: string) {
    return <GridList aria-label={label} selectionMode="single" disallowEmptySelection keyboardNavigationBehavior="tab"
      className="flex min-w-0 flex-col gap-1 outline-none" selectedKeys={active && rows.includes(active) ? [active.id] : []}
      onSelectionChange={keys => { if (keys !== "all" && keys.size) browse(String([...keys][0])); }}>
      {rows.map(row => <GridListItem key={row.id} id={row.id} textValue={row.accountLabel ? `${row.label} ${row.accountLabel}` : row.label} aria-label={row.label} aria-description={row.accountLabel} isDisabled={locked}
        className="min-w-0 cursor-pointer rounded-[var(--kulo-control-radius)] outline-none data-[hovered=true]:bg-default aria-selected:bg-accent/15 aria-selected:font-medium focus-visible:ring-2 focus-visible:ring-focus">
        <div className="flex min-h-10 min-w-0 items-center gap-2 px-2 py-1 pointer-coarse:min-h-11">
          <ModelMark kind={row.kind} name={row.label} />
          {row.accountLabel ? (
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="min-w-0 [overflow-wrap:anywhere]">{row.label}</span>
              <span className="kulo-item-description truncate font-normal" title={row.accountLabel}>{row.accountLabel}</span>
            </div>
          ) : (
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{row.label}</span>
          )}
          {action.busy === row.id ? <Spinner size="sm" aria-label={t("连接中", "Connecting")} />
            : row.kind && offline ? <span className="kulo-item-description">{t("离线", "Offline")}</span>
            : row.state === "login" ? <span className="text-xs text-warning-soft-foreground">{t("未登录", "Signed out")}</span>
            : row.state === "missing" ? <span className="kulo-item-description">{t("不可用", "Unavailable")}</span>
            : row.state !== "ready" ? <Button size="sm" variant="ghost" className="shrink-0 px-1.5" isDisabled={locked || dev.loading || !!dev.error}
              aria-label={[row.state === "connect" ? t("连接", "Connect") : row.state === "verify" ? t("验证", "Verify") : t("同步", "Sync"), row.label].join(" ")}
              onPress={() => enable(row)}>
              <span className="text-xs text-muted">{row.state === "connect" ? t("未连接", "Connect") : row.state === "verify" ? t("待验证", "Verify") : t("同步", "Sync")}</span>
              <KuloIcon name={row.state === "connect" ? "add" : "refresh"} size={14} />
            </Button> : active === row && <KuloIcon name="chevron-right" size={16} />}
        </div>
      </GridListItem>)}
    </GridList>;
  }
  const scanLabel = t("重新扫描", "Scan again");
  const externalLabel = t("外部 Agent", "External Agent");
  const directLabel = t("API 与订阅", "API & subscriptions");
  const deviceName = dev.labels.get(dev.selectedId);
  const canEnable = active && ["connect", "verify", "sync"].includes(active.state);
  const canRefresh = active?.state === "ready" && !activeOffline;
  const catalogError = p.catalogError && !active?.kind;
  return (
    <AppModal open onClose={p.onClose} busy={busy} size="lg" title={t("选择模型", "Choose model")}
      dialogClassName="max-w-[720px]" bodyClassName="min-w-0">
      <div ref={root} tabIndex={-1} className="kulo-model-browser text-foreground outline-none">
        <div className="kulo-model-split">
          <div className="kulo-model-sources">
            <div className="px-3 pt-3">
              <SelectField layout="context" ariaLabel={t("设备", "Device")} variant="primary" value={dev.selectedId || null}
                placeholder={t("选择设备", "Choose device")} isDisabled={locked || !dev.devices.length} options={dev.deviceOptions}
                onChange={id => { if (id !== dev.selectedId) { dev.pick(id); setBrowsing(""); action.setError(undefined); } }} />
            </div>
            <div className="scrollbar min-h-0 overflow-y-auto overscroll-contain px-2 pb-2">
              {specialist && <Button variant="ghost" fullWidth className="mt-2 justify-start px-2 font-normal" isDisabled={locked || p.followPrimary?.disabled}
                onPress={() => p.onSelect("follow")}><KuloIcon name="history" size={16} />{follow}
                {p.selectedKey === "follow" && <KuloIcon name="check" size={16} className="ms-auto" />}</Button>}
              <div className="flex min-h-10 items-center justify-between gap-2 ps-2">
                <span className="text-xs font-medium text-muted">{externalLabel}</span>
                <Button variant="ghost" size="sm" isIconOnly aria-label={scanLabel} isPending={dev.loading} isDisabled={locked || offline}
                  onPress={rescan}>{dev.loading ? <Spinner size="sm" /> : <KuloIcon name="refresh" size={16} />}</Button>
              </div>
              {dev.error && <Note tone="danger" alert>{dev.error}</Note>}
              {external.length ? list(external, externalLabel) : !dev.error && !dev.loading && <div className="px-2 pb-2">
                <Note>{!device ? t("暂无可用电脑", "No computers available")
                  : offline ? t("设备离线", "Device offline") : specialist ? t("未检测到 Pi", "Pi not found")
                  : t("未检测到可用客户端", "No compatible clients found")}</Note></div>}
              {direct.length > 0 && <>
                <p className="mt-2 border-t border-separator px-2 pt-3 pb-2 text-xs font-medium text-muted">{directLabel}</p>
                {list(direct, directLabel)}
              </>}
            </div>
          </div>
          <div className="kulo-model-results scrollbar overflow-y-auto overscroll-contain">
            {disabled && <Note tone="danger" alert>{t("连接已断开。", "Disconnected.")}</Note>}
            {catalogError && <StatusAlert status="danger" action={<Button size="sm" variant="ghost" isDisabled={locked} onPress={() => void p.refresh()}>{t("重试", "Retry")}</Button>}>
              {t("加载模型连接失败。", "Could not load model connections.")}</StatusAlert>}
            {action.error && <StatusAlert status="danger" action={<Button size="sm" variant="ghost" isDisabled={locked}
              onPress={() => active && (canEnable ? enable(active) : refreshModels())}>{t("重试", "Retry")}</Button>}>{action.error}</StatusAlert>}
            {canRefresh ? <ModelList key={active.id} source={active} selectedKey={p.selectedKey} onSelect={p.onSelect}
              disabled={locked} refreshing={action.busy === "refresh"} onRefresh={refreshModels} /> :
              <div className="flex min-h-32 flex-1 flex-col items-center justify-center gap-3 p-4 text-center" role="status">
                {busy ? loadingRow(t("正在连接…", "Connecting…")) : activeOffline || (!active && offline) ? t("设备离线", "Device offline")
                  : active?.state === "login" ? t(`请在 ${deviceName} 登录 ${active.label}，然后重新扫描。`, `Sign in to ${active.label} on ${deviceName}, then scan again.`)
                  : active?.state === "missing" ? t("客户端不可用，请在设备上检查安装。", "Client unavailable. Check the installation on this device.")
                  : active && canEnable ? <>
                    <strong className="kulo-group-title [overflow-wrap:anywhere]">{active.label}</strong>
                    {active.state !== "sync" && <Note>{t("连接验证可能消耗模型额度。", "Verification may use model credits.")}</Note>}
                    {!action.error && <Button variant="primary" isDisabled={locked || dev.loading || !!dev.error} onPress={() => enable(active)}>
                      {active.state === "sync" ? t("同步连接", "Sync connection") : active.state === "verify" ? t("验证连接", "Verify connection") : t("连接", "Connect")}
                    </Button>}
                  </> : dev.loading || p.loading ? loadingRow(t("加载中…", "Loading…")) : <Note>{t("暂无可选模型", "No models available")}</Note>}
              </div>}
          </div>
        </div>
      </div>
    </AppModal>
  );
}

function ModelList({ source, selectedKey, onSelect, disabled, refreshing, onRefresh }: {
  source: Source; selectedKey: Props["selectedKey"]; onSelect: Props["onSelect"]; disabled: boolean; refreshing: boolean; onRefresh: () => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const models = source.group?.models ?? [];
  const term = query.trim().toLowerCase();
  const filtered = models.filter(m => !term || [m.id, m.name].some(value => value?.toLowerCase().includes(term)));
  const names = distinctLabels(models, m => m.name || m.id, m => m.id);
  const search = t("搜索模型", "Search models");
  return <>
    <div className="px-3 pt-3 pb-2">
      <SearchField variant="secondary" className="kulo-context-field" fullWidth aria-label={search} value={query} onChange={setQuery}>
        <SearchField.Group><SearchField.SearchIcon /><SearchField.Input placeholder={search} />
          <SearchField.ClearButton aria-label={t("清空搜索", "Clear search")} /></SearchField.Group>
      </SearchField>
    </div>
    <div className="scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5">
      {filtered.length ? <ListBox aria-label={t("模型", "Model")} selectionMode="single" disallowEmptySelection selectedKeys={selectedKey ? [selectedKey] : []}
        onSelectionChange={keys => { if (!disabled && keys !== "all" && keys.size) onSelect(String([...keys][0])); }}>
        {filtered.map(model => {
          const id = choiceId(source.id, model.id), name = names.get(model.id)!;
          return <ListBox.Item key={id} id={id} textValue={name} isDisabled={disabled} className="aria-selected:bg-accent/15 aria-selected:font-medium"
            onPress={id === selectedKey ? () => onSelect(id) : undefined}>
            <ModelMark name={model.id} /><span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
            <ListBox.ItemIndicator />
          </ListBox.Item>;
        })}
      </ListBox> : <p role="status" className="p-4 text-center text-sm text-muted">{models.length
        ? t("没有匹配的模型", "No matching models") : t("暂未获取到可用模型", "No models returned")}</p>}
    </div>
    <div className="mt-2 flex shrink-0 border-t border-separator px-2 py-1.5">
      <Button size="sm" variant="ghost" className="min-w-0 font-normal" isDisabled={disabled && !refreshing} isPending={refreshing} onPress={onRefresh}>
        {refreshing ? <Spinner size="sm" /> : <KuloIcon name="refresh" size={16} />}{t("刷新模型列表", "Refresh model list")}
      </Button>
    </div>
  </>;
}
