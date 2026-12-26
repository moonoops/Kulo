import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Link, Spinner } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FoldSection, FormField, SecretField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest, rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAbortableResource, useCopyText, useKeyedAction, usePolling } from "../../lib/async-hooks";
import { ConnectionAccessFields, initialAccess } from "./connection-access";
import { guardImeEnter } from "./device-api";
import { actionBtn, loadingRow, modalFooter, onSubmitForm, statusChip } from "./settings-shared-utils";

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

const safeOpen = (url: string) => {
  try { window.open(url, "_blank", "noopener,noreferrer"); } catch { /* link visible */ }
};

function AuthLinkBanner(p: { url: string; label: string; action: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-surface-secondary p-4">
      <a
        href={p.url} target="_blank" rel="noopener noreferrer"
        className="inline-flex h-(--kulo-control-height) items-center justify-center rounded-xl bg-accent px-4 text-sm font-medium text-accent-foreground no-underline transition-opacity hover:opacity-90"
      >{p.label}</a>
      {p.action}
    </div>
  );
}

const accountBadge = (status: string, t: (zh: string, en: string) => string) => {
  const s = status.toUpperCase();
  if (s === "ACTIVE") return { color: "success" as const, label: t("已授权", "Active") };
  if (s === "INITIATED" || s === "PENDING") return { color: "warning" as const, label: t("待授权", "Pending") };
  if (s === "EXPIRED" || s === "FAILED") return { color: "danger" as const, label: t("已失效", "Expired") };
  return { color: "default" as const, label: s };
};

export function ComposioConfigModal(p: {
  open: boolean; existing?: P.ConnectionRecordView | null; connected: boolean; vaultAvailable: boolean;
  onSaved: (c: P.ConnectionRecordView, isNew: boolean) => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const isEdit = Boolean(p.existing), initName = p.existing?.name ?? "Composio", initToolkits = (p.existing?.mcpAllowedToolkits ?? []).join(", ");
  const [access, setAccess] = useState(() => initialAccess(p.existing ?? undefined));
  const [form, setForm] = useState({ name: initName, apiKey: "", toolkits: initToolkits, scopeOpen: false });
  const act = useKeyedAction(), busy = Boolean(act.busy);

  useEffect(() => {
    if (!p.open) return;
    setAccess(initialAccess(p.existing ?? undefined));
    setForm({ name: initName, apiKey: "", toolkits: initToolkits, scopeOpen: Boolean(p.existing?.mcpAllowedToolkits?.length) });
    act.setError(undefined);
  }, [p.open, p.existing?.id, p.existing?.revision]);

  const submit = () => {
    if (!p.connected || !p.vaultAvailable || busy) return;
    const n = form.name.trim(), k = form.apiKey.trim();
    if (!n) return act.setError(t("请填写连接名称。", "Enter a connection name."));
    if (!isEdit && !k) return act.setError(t("请填写 Composio Project API Key（ak_…）。", "Enter your Composio Project API Key (ak_…)."));
    const allowedToolkits = form.toolkits.split(/[\s,，]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    void act.run("save", async () => {
      const { connection } = await composioApi.connectSession({
        ...(p.existing ? { id: p.existing.id, expectedRevision: p.existing.revision } : {}),
        name: n, ...(k ? { apiKey: k } : {}), allowedToolkits, ...access, remark: access.remark.trim(),
      });
      setForm((c) => ({ ...c, apiKey: "" }));
      p.onSaved(connection, !isEdit);
    }, { onError: () => act.setError(t("保存失败，请检查密钥和应用范围。", "Could not save. Check the API key and allowed apps.")) });
  };

  const edit = (patch: Partial<typeof form>) => {
    setForm((c) => ({ ...c, ...patch }));
    act.setError(undefined);
  };

  return (
    <AppModal
      open={p.open} onClose={p.onClose} busy={busy} confirmDiscardWhenDirty
      isDirty={form.name !== initName || Boolean(form.apiKey) || form.toolkits !== initToolkits
        || access.remark !== (p.existing?.remark ?? "") || access.allAgentsAvailable !== !!p.existing?.allAgentsAvailable}
      title={isEdit ? t(`编辑 ${initName}`, `Edit ${initName}`) : t("连接 Composio", "Connect Composio")}
      dialogClassName="w-full max-w-[520px] rounded-3xl" bodyClassName="kulo-form-stack"
      footer={modalFooter({
        formId: "kulo-composio-config-form", confirmLabel: t("保存并连接", "Save & connect"), confirmVariant: "secondary",
        busy, pending: busy, confirmDisabled: busy || !p.connected || !p.vaultAvailable, onCancel: p.onClose,
      })}
    >
      {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
      <form onKeyDown={guardImeEnter} id="kulo-composio-config-form" autoComplete="off" className="kulo-form-stack" onSubmit={onSubmitForm(submit)}>
        <Link className="self-start text-xs" href="https://dashboard.composio.dev/~/project/settings/api-keys" target="_blank" rel="noopener noreferrer">
          {t("获取 Composio Project API Key (ak_…)", "Get Composio Project API Key (ak_…)")}<Link.Icon />
        </Link>
        <FormField label={t("连接名称", "Connection name")} value={form.name} onChange={(name) => edit({ name })} maxLength={120} isRequired isDisabled={busy} />
        <SecretField label="Project API Key" autoComplete="new-password" value={form.apiKey} onChange={(apiKey) => edit({ apiKey })} hasSaved={isEdit} placeholder="ak_..." isRequired={!isEdit} isDisabled={busy} />
        <ConnectionAccessFields value={access} onChange={setAccess} disabled={busy || !p.connected} />
        <FoldSection title={t("限制应用范围（可选）", "Limit allowed apps (optional)")} isExpanded={form.scopeOpen} onExpandedChange={(scopeOpen) => setForm((c) => ({ ...c, scopeOpen }))}>
          <FormField label={t("允许的应用标识（逗号分隔，留空不限）", "Allowed toolkit slugs (comma-separated)")} value={form.toolkits} onChange={(toolkits) => edit({ toolkits })} spellCheck={false} placeholder="gmail, googlecalendar, googledrive" isDisabled={busy} />
        </FoldSection>
      </form>
    </AppModal>
  );
}

export function ComposioAppsModal(p: {
  open: boolean; connection: P.ConnectionRecordView | null; connected: boolean; onClose: () => void;
}) {
  const { t } = useI18n();
  const [remove, setRemove] = useState<P.ComposioConnectedAccountView | null>(null);
  const [st, setSt] = useState<{ slug: string; link: { toolkit: string; url: string } | null }>({ slug: "", link: null });
  const act = useKeyedAction();
  const { data, setData, loading, error: loadErr, reload } = useAbortableResource(
    (sig) => composioApi.listAccounts(p.connection!.id, sig), [p.connection?.id],
    { enabled: Boolean(p.open && p.connection), keepPreviousOnReload: false, fallbackError: t("加载已授权应用失败", "Failed to load connected apps") },
  );
  useEffect(() => {
    if (p.open && p.connection) return;
    setSt({ slug: "", link: null });
    act.setError(undefined);
  }, [p.open, p.connection?.id]);
  const accounts = data?.accounts ?? [];
  const quick = useMemo(() => {
    const scope = data?.allowedToolkits?.length ? data.allowedToolkits : p.connection?.mcpAllowedToolkits ?? [];
    if (!scope.length) return QUICK;
    const allow = new Set(scope);
    return QUICK.filter(([slug]) => allow.has(slug));
  }, [data?.allowedToolkits, p.connection?.mcpAllowedToolkits]);
  const busy = Boolean(act.busy), err = act.error ?? (loadErr && t("无法加载授权应用。", "Could not load authorized apps.")), trimmedSlug = st.slug.trim().toLowerCase();
  const connect = (raw: string) => {
    const slug = raw.trim().toLowerCase();
    if (!p.connection || !p.connected || !slug) return;
    void act.run(`link:${slug}`, async () => {
      const { redirectUrl } = await composioApi.createConnectLink(p.connection!.id, slug);
      setSt({ slug: "", link: { toolkit: slug, url: redirectUrl } });
      safeOpen(redirectUrl);
    }, { onError: () => act.setError(t("授权失败，请检查应用标识后重试。", "Could not authorize. Check the app name and retry.")) });
  };
  const disconnect = (account: P.ComposioConnectedAccountView) => {
    if (!p.connection || !p.connected) return;
    void act.run(`del:${account.id}`, async () => {
      await composioApi.disconnectAccount(p.connection!.id, account.id);
      setData((prev) => prev && { ...prev, accounts: prev.accounts.filter((a) => a.id !== account.id) });
      setRemove(null);
    }, { onError: () => act.setError(t("未能断开连接，请重试。", "Could not disconnect. Try again.")) });
  };

  return (
    <AppModal
      open={p.open} onClose={p.onClose} busy={busy}
      title={t(`管理 ${p.connection?.name ?? "Composio"} 应用`, `Manage ${p.connection?.name ?? "Composio"} apps`)}
      dialogClassName="w-full max-w-[560px] rounded-3xl" bodyClassName="kulo-form-stack"
      footer={<Button size="sm" variant="tertiary" isDisabled={busy} onPress={p.onClose}>{t("关闭", "Close")}</Button>}
    >
      {err && !remove && <StatusAlert status="danger">{err}</StatusAlert>}
      {remove && <ConfirmDialog open isPending={busy} title={t(`断开与「${remove.toolkit}」的连接？`, `Disconnect from “${remove.toolkit}”?`)}
        description={act.error || t("将撤销此应用在 Composio 的授权。", "This revokes this app’s authorization in Composio.")}
        confirmLabel={t("断开", "Disconnect")} onCancel={() => { act.setError(undefined); setRemove(null); }} onConfirm={() => disconnect(remove)} />}
      {st.link && (
        <AuthLinkBanner
          url={st.link.url} label={t(`打开 ${st.link.toolkit} 授权页面`, `Open ${st.link.toolkit} sign-in`)}
          action={actionBtn(t("刷新状态", "Refresh"), () => void reload(), { variant: "secondary", isDisabled: loading || !p.connection })}
        />
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">{t("已授权应用", "Connected apps")}</span>
        {actionBtn(t("刷新", "Refresh"), () => void reload(), { isDisabled: loading || busy || !p.connection || !p.connected })}
      </div>
      {loading && !accounts.length ? loadingRow(t("加载中…", "Loading…")) : (
        <div className="kulo-list-surface scrollbar max-h-64 overflow-y-auto" role="group" aria-label={t("已授权应用列表", "Connected Composio apps")}>
          {!accounts.length ? (
            <div className="kulo-table-empty-state">{t("尚未授权第三方应用", "No apps authorized yet")}</div>
          ) : accounts.map((a) => {
            const b = accountBadge(a.status, t);
            return (
              <div key={a.id} className="kulo-settings-list-row justify-between gap-3">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="kulo-item-title">{a.toolkit}</span>{statusChip(b.label, b.color)}
                </div>
                {actionBtn(t("断开", "Disconnect"), () => { act.setError(undefined); setRemove(a); }, { ariaLabel: t(`断开 ${a.toolkit}`, `Disconnect ${a.toolkit}`), isPending: act.busy === `del:${a.id}`, isDisabled: !p.connected || busy })}
              </div>
            );
          })}
        </div>
      )}
      <div className="kulo-field-action-row">
        <FormField
          label={t("授权新应用", "Connect another app")} flex spellCheck={false}
          placeholder="gmail / googlecalendar / hubspot" value={st.slug} isDisabled={busy || !p.connected}
          onChange={(slug) => {
            setSt((c) => ({ ...c, slug }));
            act.setError(undefined);
          }}
          onEnter={() => connect(st.slug)}
        />
        <Button size="sm" variant="secondary" className="kulo-field-action-button" isPending={Boolean(trimmedSlug && act.busy === `link:${trimmedSlug}`)} isDisabled={busy || !p.connected || !trimmedSlug} onPress={() => connect(st.slug)}>
          {t("授权", "Connect")}
        </Button>
      </div>
      {quick.length > 0 && (
        <div className="flex flex-wrap gap-2" role="group" aria-label={t("常用应用快捷授权", "Popular apps")}>
          {quick.map(([slug, label]) => (
            <Button key={slug} size="sm" variant="secondary" isPending={act.busy === `link:${slug}`} isDisabled={busy || !p.connected} onPress={() => connect(slug)}>{label}</Button>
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
  const [st, setSt] = useState<{ session: P.McpOAuthSessionView | null; redirect: string }>({ session: null, redirect: "" });
  const act = useKeyedAction(), { copied, copy } = useCopyText(1800);
  const refs = useRef<{ completed: string | null; started: string | null }>({ completed: null, started: null }).current;
  const starting = act.busy === "start", submitting = act.busy === "manual", { session, redirect } = st;

  const start = (target: P.ConnectionRecordView) => {
    setSt({ session: null, redirect: "" });
    void act.run("start", async () => {
      const { session: next } = await kuloRest.startConnectionOAuth(target.id, {
        ...(p.clientId ? { clientId: p.clientId } : {}), ...(force ? { forceReauth: true } : {}),
      });
      setSt((c) => ({ ...c, session: next }));
      if (next.status === "pending" && next.authorizationUrl) safeOpen(next.authorizationUrl);
    }, { onError: () => act.setError(t("无法启动授权，请重试。", "Could not start sign-in. Try again.")) });
  };
  useEffect(() => {
    if (!p.open || !p.connection) {
      refs.started = null;
      setSt({ session: null, redirect: "" });
      act.setError(undefined);
      return;
    }
    const key = `${p.connection.id}:${force ? 1 : 0}`;
    if (refs.started === key) return;
    refs.started = key;
    refs.completed = null;
    start(p.connection);
  }, [p.open, p.connection?.id, force]);
  useEffect(() => {
    if (!p.open || session?.status !== "completed" || refs.completed === session.sessionId) return;
    refs.completed = session.sessionId;
    p.onCompleted(session.connection);
  }, [p.open, session?.sessionId, session?.status, session?.connection, p.onCompleted]);
  const active = session?.status === "pending" || session?.status === "authorized";
  usePolling(async () => {
    if (!session) return;
    try {
      const next = (await kuloRest.getConnectionOAuth(session.sessionId, p.clientId)).session;
      setSt((c) => ({ ...c, session: next }));
    } catch { /* transient */ }
  }, 900, { enabled: Boolean(p.open && active), pauseWhenHidden: false });
  const close = async () => {
    if (starting) return;
    if (session && active) {
      try { await kuloRest.cancelConnectionOAuth(session.sessionId, p.clientId); } catch { /* settled */ }
    }
    p.onClose();
  };
  const completeManual = () => {
    const pasted = redirect.trim();
    if (!session || !pasted) return;
    void act.run("manual", async () => {
      const res = await kuloRest.completeConnectionOAuth(session.sessionId, { ...(p.clientId ? { clientId: p.clientId } : {}), redirectUrl: pasted });
      setSt({ session: res.session, redirect: "" });
    }, { onError: () => act.setError(t("回调验证失败，请检查回调地址。", "Could not verify the redirect URL.")) });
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
          {p.connection && (session?.status === "failed" || session?.status === "cancelled" || (!session && act.error)) && (
            actionBtn(t("重试", "Retry"), () => start(p.connection!), { variant: "secondary", isDisabled: starting })
          )}
          <Button size="sm" variant={session?.status === "completed" ? "secondary" : "tertiary"} isDisabled={starting} onPress={() => void close()}>
            {session?.status === "completed" ? t("完成", "Done") : t("关闭", "Close")}
          </Button>
        </>
      }
    >
      {banner && <div className="flex items-center gap-2.5 rounded-2xl bg-surface-secondary p-4 text-sm text-foreground" role="status"><Spinner size="sm" /><span>{banner}</span></div>}
      {session?.status === "completed" && (
        <StatusAlert status="success" title={session.connection?.mcpTools?.length ? t(`已连接 · ${session.connection.mcpTools.length} 项工具`, `Connected · ${session.connection.mcpTools.length} tools`) : t("授权登录成功", "Signed in successfully")} />
      )}
      {(session?.status === "failed" || session?.status === "cancelled") && (
        <StatusAlert status="danger">
          {session.status === "cancelled" ? t("已取消授权登录", "Sign-in cancelled") : t("授权登录失败，请重试。", "Sign-in failed. Try again.")}
        </StatusAlert>
      )}
      {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
      {session?.status === "pending" && session.authorizationUrl && (
        <AuthLinkBanner
          url={session.authorizationUrl} label={t("打开授权页面", "Open sign-in page")}
          action={actionBtn(copied ? t("已复制", "Copied") : t("复制链接", "Copy link"), () => void copy(session.authorizationUrl!).then((ok) => { if (!ok) act.setError(t("复制链接失败", "Failed to copy link")); }), { variant: "secondary" })}
        />
      )}
      {session?.status === "pending" && (
        <FoldSection title={t("手动粘贴回调地址", "Paste redirect URL manually")}>
          <FormField label={t("回调地址", "Redirect URL")} type="url" spellCheck={false} value={redirect} onChange={(r) => setSt((c) => ({ ...c, redirect: r }))} isDisabled={submitting} placeholder={session.redirectUrl ? `${session.redirectUrl}?code=...` : "http://127.0.0.1:..."} />
          <div className="flex justify-end">
            {actionBtn(t("完成授权", "Complete sign-in"), completeManual, { variant: "secondary", isPending: submitting, isDisabled: submitting || !redirect.trim() })}
          </div>
        </FoldSection>
      )}
    </AppModal>
  );
}
