import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, Chip, SearchField } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { formatRedactedError } from "../../lib/async-hooks";
import { ConnectionIcon } from "./connection-icon";
import {
  clearConnectionDraftSecrets, connectionSaveRequest, createConnectionDraft,
  safeConnectionInputError, type ConnectionDraft,
} from "./connection-setup-inputs";
import { McpCustomForm } from "./mcp-custom-form";

const BLANK_MCP: P.ConnectionSetupInput = {
  id: "add-mcp-modal", clientId: "add-mcp-modal", kind: "mcp", category: "app",
  mcpTransport: "http", mcpAuthMode: "oauth", status: "pending", createdAt: 0,
};

export function filterAndRankMcpPresets(presets: readonly P.McpPresetDefinition[], rawQuery: string): P.McpPresetDefinition[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...presets];
  return presets
    .flatMap((preset, idx) => {
      const nameHit = `${preset.name}\0${preset.id}`.toLowerCase().includes(q);
      const metaHit = `${preset.description}\0${preset.category}`.toLowerCase().includes(q)
        || Boolean(preset.keywords?.some((kw) => kw.toLowerCase().includes(q)));
      return nameHit || metaHit ? [{ preset, rank: (preset.hostedAggregator ? 2 : 0) + (nameHit ? 0 : 1), idx }] : [];
    })
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((e) => e.preset);
}

function CatalogRow(p: { icon: ReactNode; title: string; badges?: ReactNode; description: string; action: ReactNode }) {
  return (
    <div className="kulo-settings-list-row justify-between gap-3">
      <div className="kulo-connection-name min-w-0 flex-1">
        {p.icon}
        <div className="kulo-connection-copy">
          {p.badges ? <div className="flex flex-wrap items-center gap-2"><span className="kulo-item-title">{p.title}</span>{p.badges}</div> : <span className="kulo-item-title">{p.title}</span>}
          <span className="kulo-item-description">{p.description}</span>
        </div>
      </div>
      {p.action}
    </div>
  );
}

export function AddAppModal(p: {
  open: boolean; applications: P.ConnectionApplicationView[]; presets: P.McpPresetDefinition[];
  existingConnections: P.ConnectionRecordView[]; connected: boolean; vaultAvailable: boolean; localHost: boolean;
  onSelectApplication: (app: P.ConnectionApplicationView) => void;
  onSavedMcp: (c: P.ConnectionRecordView) => void; onStartOAuth: (c: P.ConnectionRecordView) => void;
  onSelectComposio?: () => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<"catalog" | "preset" | "custom">("catalog");
  const [query, setQuery] = useState("");
  const [preset, setPreset] = useState<P.McpPresetDefinition | null>(null);
  const [initDraft, setInitDraft] = useState(() => createConnectionDraft(BLANK_MCP));
  const [draft, setDraft] = useState(() => createConnectionDraft(BLANK_MCP));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!p.open) return;
    const blank = createConnectionDraft(BLANK_MCP);
    setQuery(""); setPreset(null); setMode("catalog");
    setInitDraft(blank); setDraft(blank); setBusyId(null); setSubmitting(false); setError(null);
  }, [p.open]);

  const catalogApps = useMemo(() => {
    const base = p.presets.length ? p.applications.filter((a) => a.authentication === "macos") : p.applications;
    const q = query.trim().toLowerCase();
    return q ? base.filter((a) => `${a.name} ${a.description} ${a.id}`.toLowerCase().includes(q)) : base;
  }, [p.applications, p.presets.length, query]);

  const filteredPresets = useMemo(() => filterAndRankMcpPresets(p.presets, query), [p.presets, query]);
  const added = useMemo(() => new Set(p.existingConnections.filter((c) => c.kind === "mcp" && c.mcpPresetId).map((c) => c.mcpPresetId!)), [p.existingConnections]);

  const openEditor = (nextMode: "preset" | "custom", nextDraft: ConnectionDraft, nextPreset: P.McpPresetDefinition | null = null) => {
    setPreset(nextPreset); setInitDraft(nextDraft); setDraft(nextDraft); setError(null); setMode(nextMode);
  };

  const finishSaved = async (c: P.ConnectionRecordView) => {
    if (c.mcpTransport === "http" && c.mcpAuthMode === "oauth") { p.onSavedMcp(c); p.onClose(); p.onStartOAuth(c); return; }
    let latest = c;
    try { latest = (await kuloRest.testConnection(c.id)).connection; } catch { /* keep saved */ }
    p.onSavedMcp(latest); p.onClose();
  };

  const handlePreset = async (item: P.McpPresetDefinition) => {
    if (!p.connected || !p.vaultAvailable || busyId || submitting) return;
    if (item.bootstrapMode === "composio" && p.onSelectComposio) { p.onClose(); p.onSelectComposio(); return; }
    if ((item.authMode === "oauth" && !item.requiresClientId) || item.authMode === "none") {
      setBusyId(item.id); setError(null);
      try {
        const { connection } = await kuloRest.saveConnection({
          name: item.name, kind: "mcp", category: "app", mcpTransport: "http", mcpPresetId: item.id, url: item.url, mcpAuthMode: item.authMode,
          ...(item.authMode === "oauth" && item.defaultOAuthScope ? { mcpOAuthScope: item.defaultOAuthScope } : {}),
        });
        await finishSaved(connection);
      } catch (c) { setError(formatRedactedError(c, t("添加应用失败，请重试。", "Failed to add app."))); }
      finally { setBusyId(null); }
      return;
    }
    openEditor("preset", createConnectionDraft({
      ...BLANK_MCP, name: item.name, mcpPresetId: item.id, mcpTransport: item.transport, url: item.url, mcpAuthMode: item.authMode,
      ...(item.headerName ? { headerName: item.headerName } : {}),
      ...(item.defaultOAuthScope ? { mcpOAuthScope: item.defaultOAuthScope } : {}),
    }), item);
  };

  const handleSubmit = async () => {
    if (!p.connected || !p.vaultAvailable || submitting) return;
    setSubmitting(true); setError(null);
    try {
      if (mode === "preset" && preset?.requiresClientId && draft.mcpAuthMode === "oauth" && !draft.mcpOAuthClientId.trim()) {
        throw new Error(t("此服务使用 OAuth 时需要填写 Client ID。", "Client ID is required for OAuth sign-in."));
      }
      const { connection } = await kuloRest.saveConnection(connectionSaveRequest(draft, BLANK_MCP));
      setDraft(clearConnectionDraftSecrets);
      await finishSaved(connection);
    } catch (c) { setError(safeConnectionInputError(c, draft)); }
    finally { setSubmitting(false); }
  };

  const busy = busyId !== null || submitting, vaultOff = busy || !p.connected || !p.vaultAvailable;
  const title = mode === "catalog" ? t("添加应用", "Add app")
    : mode === "preset" && preset ? t(`连接 ${preset.name}`, `Connect ${preset.name}`) : t("添加自定义 MCP", "Add custom MCP");

  return (
    <AppModal
      open={p.open} onClose={p.onClose} title={title} busy={busy} confirmDiscardWhenDirty
      isDirty={mode !== "catalog" && JSON.stringify(draft) !== JSON.stringify(initDraft)}
      dialogClassName="w-full max-w-[560px] rounded-3xl" bodyClassName="kulo-form-stack"
      footerClassName="flex flex-row items-center justify-between gap-2"
      footer={mode === "catalog" ? (
        <>
          <Button size="sm" variant="secondary" isDisabled={vaultOff} onPress={() => openEditor("custom", createConnectionDraft(BLANK_MCP))}>
            <KuloIcon name="add" size={16} />{t("自定义 MCP", "Custom MCP")}
          </Button>
          <Button size="sm" variant="tertiary" isDisabled={busy} onPress={p.onClose}>{t("关闭", "Close")}</Button>
        </>
      ) : (
        <>
          <Button size="sm" variant="ghost" aria-label={t("返回应用列表", "Back to app catalog")} isDisabled={busy} onPress={() => { setDraft(clearConnectionDraftSecrets); setError(null); setMode("catalog"); }}>
            <KuloIcon name="arrow-left" size={16} />{t("返回", "Back")}
          </Button>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="tertiary" isDisabled={busy} onPress={p.onClose}>{t("取消", "Cancel")}</Button>
            <Button size="sm" type="submit" form="kulo-add-mcp-form" variant="secondary" isPending={submitting} isDisabled={vaultOff}>
              {draft.mcpTransport === "http" && draft.mcpAuthMode === "oauth" ? t("保存并授权", "Save & sign in") : t("保存并连接", "Save & connect")}
            </Button>
          </div>
        </>
      )}
    >
      {error && <StatusAlert status="danger">{error}</StatusAlert>}
      {mode === "catalog" ? (
        <>
          <SearchField className="kulo-context-field" variant="secondary" aria-label={t("搜索应用或 MCP", "Search apps or MCP")} value={query} onChange={setQuery} isDisabled={busy} fullWidth>
            <SearchField.Group><SearchField.SearchIcon /><SearchField.Input autoFocus placeholder={t("搜索应用…", "Search apps…")} /><SearchField.ClearButton aria-label={t("清空搜索", "Clear search")} /></SearchField.Group>
          </SearchField>
          <div className="kulo-list-surface scrollbar max-h-96 overflow-y-auto" role="group" aria-label={t("可连接应用目录", "Available apps")}>
            {catalogApps.map((app) => {
              const done = app.status === "connected";
              const off = busy || !p.connected || app.status === "unavailable" || (!p.vaultAvailable && app.authentication !== "macos");
              return (
                <CatalogRow
                  key={`app:${app.id}`} icon={<ConnectionIcon appId={app.id} />} title={app.name} description={app.description}
                  action={
                    <Button size="sm" variant={done ? "ghost" : "secondary"} isDisabled={off || done} aria-label={done ? t(`${app.name}已连接`, `${app.name} connected`) : t(`连接${app.name}`, `Connect ${app.name}`)} onPress={() => { p.onClose(); p.onSelectApplication(app); }}>
                      {done ? t("已连接", "Connected") : t("连接", "Connect")}
                    </Button>
                  }
                />
              );
            })}
            {filteredPresets.map((item) => {
              const has = added.has(item.id), isOAuth = item.authMode === "oauth" && !item.requiresClientId;
              const badge = item.bootstrapMode === "composio" ? "API Key" : isOAuth ? "OAuth" : item.authMode === "none" ? t("免鉴权", "Public") : "Token";
              return (
                <CatalogRow
                  key={`preset:${item.id}`} icon={<ConnectionIcon kind="mcp" mcpPresetId={item.id} mcpTransport="http" />} title={item.name} description={item.description}
                  badges={<><Chip size="sm" variant="soft">{badge}</Chip>{item.hostedAggregator && <Chip size="sm" variant="soft">{t("云端聚合", "Cloud hub")}</Chip>}</>}
                  action={
                    <Button size="sm" variant="secondary" isPending={busyId === item.id} isDisabled={vaultOff} aria-label={has ? t(`再次添加${item.name}`, `Add another ${item.name}`) : t(`连接${item.name}`, `Connect ${item.name}`)} onPress={() => void handlePreset(item)}>
                      {has ? t("再添加", "Add") : isOAuth ? t("登录连接", "Sign in") : t("连接", "Connect")}
                    </Button>
                  }
                />
              );
            })}
            {!catalogApps.length && !filteredPresets.length && <div className="kulo-table-empty-state">{t("未找到匹配应用", "No matching apps")}</div>}
          </div>
        </>
      ) : (
        <McpCustomForm
          mode={mode} selectedPreset={preset} draft={draft} busy={busy} localHost={p.localHost}
          authModes={mode === "preset" && preset ? preset.supportedAuthModes : (["oauth", "bearer", "header", "none"] as const)}
          onChange={(k, v) => { setDraft((cur) => ({ ...cur, [k]: v })); setError(null); }}
          onUpdateDraft={setDraft} onClearError={() => setError(null)} onSubmit={() => void handleSubmit()}
        />
      )}
    </AppModal>
  );
}
