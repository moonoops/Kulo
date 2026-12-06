import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Chip, Link, Spinner } from "@heroui/react";
import { redactSensitiveText } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { AppModal, SecretField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest, rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, useAbortableResource, useCopyText, usePolling } from "../../lib/async-hooks";
import { FoldSection, FormField } from "./connection-setup-inputs";

const enc = encodeURIComponent;
const QUICK = (
  "gmail:Gmail,googlecalendar:Google Calendar,googledrive:Google Drive,googlesheets:Google Sheets,"
  + "slack:Slack,discord:Discord,notion:Notion,linear:Linear,github:GitHub,hubspot:HubSpot,"
  + "airtable:Airtable,asana:Asana,trello:Trello,dropbox:Dropbox,reddit:Reddit,salesforce:Salesforce"
).split(",").map((p) => p.split(":") as [string, string]);

const composioApi = {
  connectSession: (b: P.ComposioConnectSessionRequest) => rest.post<{ connection: P.ConnectionRecordView }>("/api/connections/composio/connect-session", b),
  listAccounts: (id: string, signal?: AbortSignal) => rest.get<{ accounts: P.ComposioConnectedAccountView[]; allowedToolkits: string[] }>(`/api/connections/${enc(id)}/composio/accounts`, { signal }),
  createConnectLink: (id: string, toolkit: string) => rest.post<{ redirectUrl: string }>(`/api/connections/${enc(id)}/composio/link`, { toolkit }),
  disconnectAccount: (id: string, accountId: string) => rest.del<{ ok: true }>(`/api/connections/${enc(id)}/composio/accounts/${enc(accountId)}`),
};

const safeOpen = (url: string) => { try { window.open(url, "_blank", "noopener,noreferrer"); } catch { /* link visible */ } };

function AuthLinkBanner(p: { url: string; label: string; action: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-surface-secondary p-4">
      <a
        href={p.url} target="_blank" rel="noopener noreferrer"
        className="inline-flex h-(--kulo-control-height) items-center justify-center rounded-xl bg-accent px-4 text-sm font-medium text-accent-foreground no-underline transition-opacity hover:opacity-90"
      >
        {p.label}
      </a>
      {p.action}
    </div>
  );
}

const statusChip = (status: string, t: (zh: string, en: string) => string) => {
  const s = status.toUpperCase();
  if (s === "ACTIVE") return { color: "success" as const, label: t("已授权", "Active") };
  if (s === "INITIATED" || s === "PENDING") return { color: "warning" as const, label: t("待授权", "Pending") };
  if (s === "EXPIRED" || s === "FAILED") return { color: "danger" as const, label: t("已失效", "Expired") };
  return { color: "default" as const, label: s };
};

export function ComposioConfigModal(p: {
  open: boolean; existing?: P.ConnectionRecordView | null;
  connected: boolean; vaultAvailable: boolean;
  onSaved: (c: P.ConnectionRecordView, isNew: boolean) => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const isEdit = Boolean(p.existing), initName = p.existing?.name ?? "Composio";
  const initToolkits = (p.existing?.mcpAllowedToolkits ?? []).join(", ");
  const [name, setName] = useState(initName), [apiKey, setApiKey] = useState(""), [toolkits, setToolkits] = useState(initToolkits);
  const [scopeOpen, setScopeOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!p.open) return;
    setName(initName); setApiKey(""); setToolkits(initToolkits);
    setScopeOpen(Boolean(p.existing?.mcpAllowedToolkits?.length));
    setBusy(false); setError(null);
  }, [p.open, p.existing?.id, p.existing?.revision]);

  const submit = async () => {
    if (!p.connected || !p.vaultAvailable || busy) return;
    const n = name.trim(), k = apiKey.trim();
    if (!n) return setError(t("请填写连接名称。", "Enter a connection name."));
    if (!isEdit && !k) return setError(t("请填写 Composio Project API Key（ak_…）。", "Enter your Composio Project API Key (ak_…)."));
    const allowedToolkits = toolkits.split(/[\s,，]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    setBusy(true); setError(null);
    try {
      const { connection } = await composioApi.connectSession({
        ...(p.existing ? { id: p.existing.id, expectedRevision: p.existing.revision } : {}),
        name: n, ...(k ? { apiKey: k } : {}), allowedToolkits,
      });
      setApiKey(""); p.onSaved(connection, !isEdit);
    } catch (cause) {
      setError(redactSensitiveText(cause instanceof Error ? cause.message : t("保存失败。", "Failed to save."), k ? [k] : []));
    } finally { setBusy(false); }
  };

  return (
    <AppModal
      open={p.open} onClose={p.onClose} busy={busy} confirmDiscardWhenDirty
      isDirty={name !== initName || Boolean(apiKey) || toolkits !== initToolkits}
      title={isEdit ? t(`编辑 ${initName}`, `Edit ${initName}`) : t("连接 Composio", "Connect Composio")}
      dialogClassName="w-full max-w-[520px] rounded-3xl" bodyClassName="kulo-form-stack"
      footer={
        <>
          <Button size="sm" variant="tertiary" isDisabled={busy} onPress={p.onClose}>{t("取消", "Cancel")}</Button>
          <Button size="sm" type="submit" form="kulo-composio-config-form" variant="secondary" isPending={busy} isDisabled={busy || !p.connected || !p.vaultAvailable}>
            {t("保存并连接", "Save & connect")}
          </Button>
        </>
      }
    >
      {error && <StatusAlert status="danger">{error}</StatusAlert>}
      <form id="kulo-composio-config-form" autoComplete="off" className="kulo-form-stack" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Link className="self-start text-xs" href="https://dashboard.composio.dev/~/project/settings/api-keys" target="_blank" rel="noopener noreferrer">
          {t("获取 Composio Project API Key (ak_…)", "Get Composio Project API Key (ak_…)")}<Link.Icon />
        </Link>
        <FormField label={t("连接名称", "Connection name")} value={name} onChange={(v) => { setName(v); setError(null); }} maxLength={120} isRequired isDisabled={busy} />
        <SecretField label="Project API Key" autoComplete="new-password" value={apiKey} onChange={(v) => { setApiKey(v); setError(null); }} hasSaved={isEdit} placeholder="ak_..." isRequired={!isEdit} isDisabled={busy} />
        <FoldSection title={t("限制应用范围（可选）", "Limit allowed apps (optional)")} isExpanded={scopeOpen} onExpandedChange={setScopeOpen}>
          <FormField label={t("允许的应用标识（逗号分隔，留空不限）", "Allowed toolkit slugs (comma-separated)")} value={toolkits} onChange={(v) => { setToolkits(v); setError(null); }} spellCheck={false} placeholder="gmail, googlecalendar, googledrive" isDisabled={busy} />
        </FoldSection>
      </form>
    </AppModal>
  );
}

export function ComposioAppsModal(p: {
  open: boolean; connection: P.ConnectionRecordView | null; connected: boolean; onClose: () => void;
}) {
  const { t } = useI18n();
  const [slugInput, setSlugInput] = useState(""), [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingLink, setPendingLink] = useState<{ toolkit: string; url: string } | null>(null), [actionErr, setActionErr] = useState<string | null>(null);
  const { data, setData, loading, error: loadErr, reload } = useAbortableResource(
    (sig) => composioApi.listAccounts(p.connection!.id, sig),
    [p.connection?.id],
    { enabled: Boolean(p.open && p.connection), keepPreviousOnReload: false, fallbackError: t("加载已授权应用失败", "Failed to load connected apps") },
  );

  useEffect(() => {
    if (!p.open || !p.connection) { setSlugInput(""); setPendingLink(null); setActionErr(null); }
  }, [p.open, p.connection?.id]);

  const accounts = data?.accounts ?? [];
  const quick = useMemo(() => {
    const scope = data?.allowedToolkits?.length ? data.allowedToolkits : p.connection?.mcpAllowedToolkits ?? [];
    if (!scope.length) return QUICK;
    const allow = new Set(scope);
    return QUICK.filter(([slug]) => allow.has(slug));
  }, [data?.allowedToolkits, p.connection?.mcpAllowedToolkits]);

  const busy = busyKey !== null;
  const connect = async (raw: string) => {
    const slug = raw.trim().toLowerCase();
    if (!p.connection || !p.connected || busy || !slug) return;
    setBusyKey(`link:${slug}`); setActionErr(null);
    try {
      const { redirectUrl } = await composioApi.createConnectLink(p.connection.id, slug);
      setPendingLink({ toolkit: slug, url: redirectUrl }); setSlugInput(""); safeOpen(redirectUrl);
    } catch (c) { setActionErr(formatRedactedError(c, t("获取授权链接失败", "Failed to create link"))); }
    finally { setBusyKey(null); }
  };

  const disconnect = async (account: P.ComposioConnectedAccountView) => {
    if (!p.connection || !p.connected || busy) return;
    setBusyKey(`del:${account.id}`); setActionErr(null);
    try {
      await composioApi.disconnectAccount(p.connection.id, account.id);
      setData((prev) => prev && { ...prev, accounts: prev.accounts.filter((a) => a.id !== account.id) });
    } catch (c) { setActionErr(formatRedactedError(c, t("断开授权失败", "Failed to disconnect app"))); }
    finally { setBusyKey(null); }
  };

  const err = actionErr ?? loadErr, trimmedSlug = slugInput.trim().toLowerCase();
  return (
    <AppModal
      open={p.open} onClose={p.onClose} busy={busy}
      title={t(`管理 ${p.connection?.name ?? "Composio"} 应用`, `Manage ${p.connection?.name ?? "Composio"} apps`)}
      dialogClassName="w-full max-w-[560px] rounded-3xl" bodyClassName="kulo-form-stack"
      footer={<Button size="sm" variant="tertiary" isDisabled={busy} onPress={p.onClose}>{t("关闭", "Close")}</Button>}
    >
      {err && <StatusAlert status="danger">{err}</StatusAlert>}
      {pendingLink && (
        <AuthLinkBanner
          url={pendingLink.url} label={t(`打开 ${pendingLink.toolkit} 授权页面`, `Open ${pendingLink.toolkit} sign-in`)}
          action={<Button size="sm" variant="secondary" isDisabled={loading || !p.connection} onPress={() => void reload()}>{t("刷新状态", "Refresh")}</Button>}
        />
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">{t("已授权应用", "Connected apps")}</span>
        <Button size="sm" variant="ghost" isDisabled={loading || busy || !p.connection || !p.connected} onPress={() => void reload()}>{t("刷新", "Refresh")}</Button>
      </div>
      {loading && !accounts.length ? (
        <div className="flex items-center gap-2 text-sm text-muted" role="status"><Spinner size="sm" /><span>{t("加载中…", "Loading…")}</span></div>
      ) : (
        <div className="kulo-list-surface scrollbar max-h-64 overflow-y-auto" role="group" aria-label={t("已授权应用列表", "Connected Composio apps")}>
          {!accounts.length ? (
            <div className="kulo-table-empty-state">{t("尚未授权第三方应用", "No apps authorized yet")}</div>
          ) : accounts.map((a) => {
            const chip = statusChip(a.status, t);
            return (
              <div key={a.id} className="kulo-settings-list-row justify-between gap-3">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="kulo-item-title">{a.toolkit}</span>
                  <Chip size="sm" variant="soft" color={chip.color}>{chip.label}</Chip>
                </div>
                <Button size="sm" variant="ghost" aria-label={t(`断开 ${a.toolkit}`, `Disconnect ${a.toolkit}`)} isPending={busyKey === `del:${a.id}`} isDisabled={!p.connected || busy} onPress={() => void disconnect(a)}>
                  {t("断开", "Disconnect")}
                </Button>
              </div>
            );
          })}
        </div>
      )}
      <div className="kulo-field-action-row">
        <FormField
          label={t("授权新应用", "Connect another app")} flex spellCheck={false}
          placeholder="gmail / googlecalendar / hubspot" value={slugInput}
          onChange={(v) => { setSlugInput(v); setActionErr(null); }} isDisabled={busy || !p.connected}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void connect(slugInput); } }}
        />
        <Button size="sm" variant="secondary" className="kulo-field-action-button" isPending={Boolean(trimmedSlug && busyKey === `link:${trimmedSlug}`)} isDisabled={busy || !p.connected || !trimmedSlug} onPress={() => void connect(slugInput)}>
          {t("授权", "Connect")}
        </Button>
      </div>
      {quick.length > 0 && (
        <div className="flex flex-wrap gap-2" role="group" aria-label={t("常用应用快捷授权", "Popular apps")}>
          {quick.map(([slug, label]) => (
            <Button key={slug} size="sm" variant="secondary" isPending={busyKey === `link:${slug}`} isDisabled={busy || !p.connected} onPress={() => void connect(slug)}>{label}</Button>
          ))}
        </div>
      )}
    </AppModal>
  );
}

export function McpOAuthModal(p: {
  open: boolean; connection: P.ConnectionRecordView | null; clientId?: string;
  forceReauth?: boolean; hostedAggregator?: boolean;
  onCompleted: (c?: P.ConnectionRecordView) => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const force = Boolean(p.forceReauth);
  const [session, setSession] = useState<P.McpOAuthSessionView | null>(null);
  const [starting, setStarting] = useState(false), [submitting, setSubmitting] = useState(false);
  const [redirect, setRedirect] = useState(""), [error, setError] = useState<string | null>(null);
  const { copied, copy } = useCopyText(1800);
  const completedRef = useRef<string | null>(null), startedKeyRef = useRef<string | null>(null);

  const start = async (target: P.ConnectionRecordView) => {
    setStarting(true); setError(null); setSession(null); setRedirect("");
    try {
      const { session: next } = await kuloRest.startConnectionOAuth(target.id, {
        ...(p.clientId ? { clientId: p.clientId } : {}), ...(force ? { forceReauth: true } : {}),
      });
      setSession(next);
      if (next.status === "pending" && next.authorizationUrl) safeOpen(next.authorizationUrl);
    } catch (c) { setError(formatRedactedError(c, t("无法启动授权流程。", "Failed to start sign-in."))); }
    finally { setStarting(false); }
  };

  useEffect(() => {
    if (!p.open || !p.connection) {
      startedKeyRef.current = null; setSession(null); setError(null); setRedirect(""); setStarting(false);
      return;
    }
    const key = `${p.connection.id}:${force ? 1 : 0}`;
    if (startedKeyRef.current === key) return;
    startedKeyRef.current = key; completedRef.current = null;
    void start(p.connection);
  }, [p.open, p.connection?.id, force]);

  useEffect(() => {
    if (!p.open || session?.status !== "completed" || completedRef.current === session.sessionId) return;
    completedRef.current = session.sessionId;
    p.onCompleted(session.connection);
  }, [p.open, session?.sessionId, session?.status, session?.connection, p.onCompleted]);

  const active = session?.status === "pending" || session?.status === "authorized";
  usePolling(async () => {
    if (!session) return;
    try { setSession((await kuloRest.getConnectionOAuth(session.sessionId, p.clientId)).session); } catch { /* transient */ }
  }, 900, { enabled: Boolean(p.open && active), pauseWhenHidden: false });

  const close = async () => {
    if (starting) return;
    if (session && active) { try { await kuloRest.cancelConnectionOAuth(session.sessionId, p.clientId); } catch { /* settled */ } }
    p.onClose();
  };

  const completeManual = async () => {
    const pasted = redirect.trim();
    if (!session || submitting || !pasted) return;
    setSubmitting(true); setError(null);
    try {
      const res = await kuloRest.completeConnectionOAuth(session.sessionId, {
        ...(p.clientId ? { clientId: p.clientId } : {}), redirectUrl: pasted,
      });
      setSession(res.session); setRedirect("");
    } catch (c) {
      setError(redactSensitiveText(c instanceof Error ? c.message : t("回调验证失败。", "Failed to verify redirect URL."), [pasted]));
    } finally { setSubmitting(false); }
  };

  const name = p.connection?.name ?? "MCP";
  const banner = starting ? t("正在准备授权页面…", "Preparing sign-in…")
    : session?.status === "pending" ? t("等待浏览器完成授权…", "Waiting for browser authorization…")
      : session?.status === "authorized" ? t("已授权，正在同步可用工具…", "Authorized, discovering tools…") : null;

  return (
    <AppModal
      open={p.open} onClose={() => void close()} busy={starting} dismissable={!(starting || active)}
      title={t(`授权连接 ${name}`, `Sign in to ${name}`)} ariaLabel={t(`${name} 授权登录`, `${name} sign-in`)}
      dialogClassName="w-full max-w-[520px] rounded-3xl" bodyClassName="kulo-form-stack"
      footer={
        <>
          {p.connection && (session?.status === "failed" || session?.status === "cancelled" || (!session && error)) && (
            <Button size="sm" variant="secondary" isDisabled={starting} onPress={() => void start(p.connection!)}>{t("重试", "Retry")}</Button>
          )}
          <Button size="sm" variant={session?.status === "completed" ? "secondary" : "tertiary"} isDisabled={starting} onPress={() => void close()}>
            {session?.status === "completed" ? t("完成", "Done") : t("关闭", "Close")}
          </Button>
        </>
      }
    >
      {banner && <div className="flex items-center gap-2.5 rounded-2xl bg-surface-secondary p-4 text-sm text-foreground" role="status"><Spinner size="sm" /><span>{banner}</span></div>}
      {session?.status === "completed" && (
        <StatusAlert
          status="success"
          title={session.connection?.mcpTools?.length ? t(`已连接 · ${session.connection.mcpTools.length} 项工具`, `Connected · ${session.connection.mcpTools.length} tools`) : t("授权登录成功", "Signed in successfully")}
        />
      )}
      {(session?.status === "failed" || session?.status === "cancelled") && (
        <StatusAlert status="danger">
          {redactSensitiveText(session.error || (session.status === "cancelled" ? t("已取消授权登录", "Sign-in cancelled") : t("授权登录失败", "Sign-in failed")))}
        </StatusAlert>
      )}
      {error && <StatusAlert status="danger">{error}</StatusAlert>}
      {session?.status === "pending" && session.authorizationUrl && (
        <AuthLinkBanner
          url={session.authorizationUrl} label={t("打开授权页面", "Open sign-in page")}
          action={
            <Button size="sm" variant="secondary" onPress={() => void copy(session.authorizationUrl!).then((ok) => { if (!ok) setError(t("复制链接失败", "Failed to copy link")); })}>
              {copied ? t("已复制", "Copied") : t("复制链接", "Copy link")}
            </Button>
          }
        />
      )}
      {session?.status === "pending" && (
        <FoldSection title={t("手动粘贴回调地址", "Paste redirect URL manually")}>
          <FormField label={t("回调地址", "Redirect URL")} type="url" spellCheck={false} value={redirect} onChange={setRedirect} isDisabled={submitting} placeholder={session.redirectUrl ? `${session.redirectUrl}?code=...` : "http://127.0.0.1:..."} />
          <div className="flex justify-end">
            <Button size="sm" variant="secondary" isPending={submitting} isDisabled={submitting || !redirect.trim()} onPress={() => void completeManual()}>{t("完成授权", "Complete sign-in")}</Button>
          </div>
        </FoldSection>
      )}
    </AppModal>
  );
}
