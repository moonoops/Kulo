import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Chip, Spinner, toast } from "@heroui/react";
import { redactSensitiveText as redact } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, SecretField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { kuloRest as rest, type AssistantWorkspaceView } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { formatRedactedError, useAbortableResource, useAsyncAction } from "../../lib/async-hooks";
import { FormField } from "./connection-setup-inputs";
import { fetchAppleHealthStatus, formatHealthTime, isHealthOwnerError } from "./health-api";
import { SettingsList, SettingsSection } from "./settings-layout";

type Tone = "success" | "warning" | "danger" | "default";
interface Badge { color: Tone; label: string }
const mk = (color: Tone, zh: string, en: string): Badge => ({ color, label: t(zh, en) });
const offB = () => mk("default", "未开启", "Off");
const okB = (zh?: string, en?: string) => mk("success", zh ? `已连接 · ${zh}` : "已连接", en ? `Connected · ${en}` : "Connected");
const shortApp = (id: string) => id.trim().split(".").filter(Boolean).at(-1) || id.trim();
const haStatusBadge = (ha: P.HomeAssistantSnapshot): Badge => ha.connected
  ? okB(ha.curatedEntities ? `${ha.curatedEntities} 设备` : undefined, ha.curatedEntities ? String(ha.curatedEntities) : undefined)
  : ha.enabled && ha.error ? mk("warning", "需要处理", "Needs attention") : mk("default", "未连接", "Not connected");

function StatusRow(p: { icon?: ReactNode; title: string; badge: Badge; action?: ReactNode }) {
  return (
    <div className="kulo-settings-list-row justify-between">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {p.icon}
        <span className="text-sm font-normal text-foreground">{p.title}</span>
        <Chip size="sm" variant="soft" color={p.badge.color}>{p.badge.label}</Chip>
      </div>
      {p.action}
    </div>
  );
}

function AppleHealthRow(p: { connected: boolean; revision: number; onOpen: () => void }) {
  const { locale } = useI18n();
  const [status, setStatus] = useState<P.AppleHealthOwnerStatus>();
  const [err, setErr] = useState<"unavailable" | "forbidden">();
  useEffect(() => {
    setStatus(undefined); setErr(undefined);
    if (!p.connected) return;
    const ctrl = new AbortController();
    void fetchAppleHealthStatus(ctrl.signal)
      .then((n) => { if (!ctrl.signal.aborted) setStatus(n); })
      .catch((c) => { if (!ctrl.signal.aborted) setErr(isHealthOwnerError(c) ? "forbidden" : "unavailable"); });
    return () => ctrl.abort();
  }, [p.connected, p.revision]);

  const synced = status?.config.enabled && status.lastSyncedAt !== undefined;
  const label = !p.connected ? t("离线", "Offline")
    : err === "forbidden" ? t("仅限中枢所有者", "Owner access required")
      : err ? t("暂不可用", "Unavailable")
        : !status ? t("读取中", "Loading")
          : !status.config.enabled ? t("未开启", "Off")
            : status.lastSyncedAt === undefined ? t("等待 iPhone / iPad 同步", "Waiting for iPhone or iPad")
              : !status.config.aiAccessEnabled ? t("已同步 · AI 访问关闭", "Synced · AI access off")
                : t(`已同步 · ${formatHealthTime(status.lastSyncedAt, locale, "short")}`, `Synced · ${formatHealthTime(status.lastSyncedAt, locale, "short")}`);

  return (
    <StatusRow
      icon={<KuloIcon name="heart" size={16} />} title={t("Apple 健康", "Apple Health")}
      badge={{ color: err ? "warning" : synced ? "success" : "default", label }}
      action={
        <Button size="sm" variant="secondary" aria-label={t("管理 Apple 健康", "Manage Apple Health")} isDisabled={!p.connected || err === "forbidden"} onPress={p.onOpen}>
          {t("管理", "Manage")}
        </Button>
      }
    />
  );
}

export function AssistantAwarenessSection(p: {
  assistant: AssistantWorkspaceView; connected: boolean; localEnvId?: string;
  onUpdated?: (next: AssistantWorkspaceView) => void;
  onOpenHomeAssistant?: () => void; onOpenAppleHealth?: () => void; appleHealthRevision?: number;
}) {
  useI18n();
  const { assistant: a, connected } = p;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const { run: runOp, error: sectionErr, setError: setSectionErr } = useAsyncAction(
    async (key: string, fn: () => Promise<unknown>, fallback: string) => {
      if (!connected) return;
      setBusyKey(key);
      try {
        const res = await fn();
        if (res && typeof res === "object" && "sources" in res) p.onUpdated?.(res as AssistantWorkspaceView);
      } catch (c) { setSectionErr(formatRedactedError(c, fallback)); }
      finally { setBusyKey(null); }
    },
  );

  const isLocal = (id: string) => id === "local" || Boolean(p.localEnvId && id === p.localEnvId);
  const macs = a.sources.filter((s) => s.platform === "darwin");
  const granted = macs.filter((s) => s.permission === "granted");
  const fda = macs.filter((s) => s.permission === "full_disk_access_required");
  const localFda = fda.some((s) => isLocal(s.envId));
  const remoteFda = fda.filter((s) => !isLocal(s.envId)).map((s) => s.envName || s.envId);
  const errSrc = macs.find((s) => s.permission === "unsupported_schema" || s.permission === "error");

  const notifBadge = !a.enabled ? offB()
    : granted.length && !fda.length ? okB(granted.length > 1 ? `${granted.length} 台 Mac` : undefined, granted.length > 1 ? `${granted.length} Macs` : undefined)
      : granted.length && fda.length ? mk("warning", `已连接 ${granted.length} 台 · ${fda.length} 台待授权`, `${granted.length} connected · ${fda.length} needs access`)
        : fda.length ? mk("warning", "需要完全磁盘访问权限", "Full Disk Access required")
          : errSrc ? mk("danger", "需要处理", "Needs attention")
            : !macs.length ? mk("default", "等待 Mac 在线", "Waiting for a Mac") : mk("default", "已开启", "Enabled");

  const { spark, homeAssistant: ha, lark } = a;
  const sparkBadge = spark && (!spark.enabled ? offB()
    : spark.available ? okB(spark.accountCount ? `${spark.accountCount} 账号` : undefined, spark.accountCount ? String(spark.accountCount) : undefined)
      : mk("warning", "需开启 Spark CLI", "Enable Spark CLI"));
  const larkReady = lark ? lark.profiles.filter((x) => x.ready) : [];
  const larkBadge = lark && (!lark.enabled ? offB()
    : !lark.cliAvailable ? mk("warning", "未安装 lark-cli", "lark-cli missing")
      : !larkReady.length ? mk("warning", "待登录授权", "Sign in required")
        : lark.error ? mk("warning", "同步异常", "Sync error")
          : larkReady.some((x) => x.im?.coverage === "partial" || x.im?.status === "partial") ? okB("部分会话", "partial")
            : larkReady.some((x) => x.im?.status === "ok" && x.calendar?.status === "missing_scope") ? mk("success", "IM 正常 · 日历缺权限", "IM OK · calendar scope")
              : okB(larkReady.length > 1 ? `${larkReady.length} 个组织` : undefined, larkReady.length > 1 ? `${larkReady.length} orgs` : undefined));

  const toggle = (key: string, label: string, aria: string, selected: boolean, b: Badge, fn: (on: boolean) => Promise<unknown>, err: string, pair?: string) => (
    <SwitchRow
      key={key} label={label} ariaLabel={aria} isSelected={selected}
      isDisabled={!connected || busyKey === key || busyKey === pair} isPending={busyKey === key}
      onChange={(on) => void runOp(key, () => fn(on), err)}
      labelAction={<Chip size="sm" variant="soft" color={b.color}>{b.label}</Chip>}
    />
  );
  const btn = (key: string, label: string, fn: () => Promise<unknown>, err: string, aria?: string, pair?: string) => (
    <Button className="shrink-0" size="sm" variant="secondary" aria-label={aria} isDisabled={!connected || busyKey === key || busyKey === pair} isPending={busyKey === key} onPress={() => void runOp(key, fn, err)}>
      {label}
    </Button>
  );

  const recheck = t("重新检测", "Re-check"), haName = t("米家 / Home Assistant", "Mi Home / Home Assistant");
  const fdaTitle = localFda && remoteFda.length
    ? t(`本机与「${remoteFda.join("、")}」需开启「完全磁盘访问权限」`, `Enable Full Disk Access on this Mac and ${remoteFda.join(", ")}`)
    : localFda ? t("需要在系统设置中为 Kulo 开启「完全磁盘访问权限」", "Enable Full Disk Access for Kulo in System Settings")
      : t(`请在「${remoteFda.join("、")}」上开启「完全磁盘访问权限」`, `Enable Full Disk Access on ${remoteFda.join(", ")}`);

  const alerts: Array<[string, "warning" | "danger", string?, string?, ReactNode?]> = [];
  if (sectionErr) alerts.push(["sec", "danger", undefined, sectionErr]);
  if (a.enabled && fda.length) {
    alerts.push([
      "fda", "warning", fdaTitle, undefined,
      localFda && a.localHost ? btn("fda", t("打开系统设置", "Open System Settings"),
        () => rest.openConnectionPermissionSettings("full-disk-access"), t("无法打开系统设置", "Failed to open System Settings")) : undefined,
    ]);
  }
  if (a.enabled && !fda.length && errSrc) {
    alerts.push(["notif", "danger", undefined, errSrc.error || t("无法读取系统通知数据库", "Unable to read notification database")]);
  }
  if (spark?.enabled && !spark.available) {
    alerts.push([
      "spark", "warning", t("Spark Mail 未就绪", "Spark Mail not ready"),
      spark.error || t("未检测到 Spark CLI，请在 Spark Desktop 中启用。", "Spark CLI not found. Enable it in Spark Desktop."),
      btn("spark-recheck", recheck, () => rest.configureAssistantSpark({ enabled: true }),
        t("检测 Spark 失败", "Failed to check Spark"), t("重新检测 Spark Mail", "Re-check Spark Mail"), "spark"),
    ]);
  }
  if (ha?.enabled && !ha.connected && ha.error) {
    alerts.push([
      "ha", "warning", t("米家 / Home Assistant 连接异常", "Mi Home / Home Assistant error"), ha.error,
      p.onOpenHomeAssistant && (
        <Button className="shrink-0" size="sm" variant="secondary" aria-label={t(`检查${haName}配置`, `Check ${haName} settings`)} isDisabled={!connected} onPress={p.onOpenHomeAssistant}>
          {t("检查配置", "Configure")}
        </Button>
      ),
    ]);
  }
  if (lark?.enabled) {
    const issue = !lark.cliAvailable
      ? [t("未检测到 lark-cli", "lark-cli not found"), lark.error || t("请先在主机上安装并登录飞书 CLI。", "Install and sign in to lark-cli on the host.")]
      : !larkReady.length
        ? [t("飞书待登录授权", "Lark sign-in required"), lark.error || lark.profiles.find((x) => !x.ready && x.error)?.error || t("请在主机运行 lark-cli auth login 后重新检测。", "Run lark-cli auth login on the host, then re-check.")]
        : lark.error ? [t("飞书同步异常", "Lark sync error"), lark.error] : null;
    if (issue) {
      alerts.push(["lark", "warning", issue[0], issue[1],
        btn("lark-recheck", recheck, () => rest.configureAssistantLark({ enabled: true }),
          t("检测飞书失败", "Failed to check Lark"), t("重新检测飞书连接", "Re-check Lark connection"), "lark"),
      ]);
    }
  }

  return (
    <SettingsSection title={t("实时感知", "Ambient awareness")}>
      <SettingsList label={t("实时感知设置", "Ambient awareness settings")}>
        {toggle("notif", t("macOS 通知中心", "macOS Notification Center"), t("启用 macOS 通知中心感知", "Enable macOS Notification Center awareness"),
          a.enabled, notifBadge, (enabled) => rest.configureAssistantNotifications({ enabled }), t("更新通知感知失败", "Failed to update notification capture"))}
        {spark && sparkBadge && toggle("spark", "Spark Mail", t("启用 Spark Mail 深度连接", "Enable Spark Mail integration"),
          spark.enabled, sparkBadge, (enabled) => rest.configureAssistantSpark({ enabled }), t("更新 Spark 失败", "Failed to update Spark Mail"), "spark-recheck")}
        {p.onOpenAppleHealth && <AppleHealthRow connected={connected} revision={p.appleHealthRevision ?? 0} onOpen={p.onOpenAppleHealth} />}
        {ha && (
          <StatusRow
            title={haName} badge={haStatusBadge(ha)}
            action={p.onOpenHomeAssistant && (
              <Button size="sm" variant="secondary" aria-label={ha.connected ? t(`管理${haName}`, `Manage ${haName}`) : t(`连接${haName}`, `Configure ${haName}`)} isDisabled={!connected} onPress={p.onOpenHomeAssistant}>
                {ha.connected ? t("管理", "Manage") : t("连接", "Connect")}
              </Button>
            )}
          />
        )}
        {lark && larkBadge && toggle("lark", t("飞书 (lark-cli)", "Lark (lark-cli)"), t("启用飞书双组织桥接", "Enable Feishu/Lark bridge"),
          lark.enabled, larkBadge, (enabled) => rest.configureAssistantLark({ enabled }), t("更新飞书桥接失败", "Failed to update Lark bridge"), "lark-recheck")}
        {a.mutedApps.length > 0 && (
          <div className="kulo-settings-list-row justify-between">
            <span className="shrink-0 text-sm font-normal text-foreground">{t("已屏蔽应用", "Muted apps")}</span>
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
              {a.mutedApps.map((id) => (
                <Button key={id} size="sm" variant="ghost" aria-label={t(`取消屏蔽 ${id}`, `Unmute ${id}`)} isDisabled={!connected || busyKey === `unmute:${id}`}
                  onPress={() => void runOp(`unmute:${id}`, () => rest.configureAssistantNotifications({ unmuteApp: id }), t("取消屏蔽失败", "Failed to unmute app"))}>
                  {shortApp(id)}<KuloIcon name="close" size={14} />
                </Button>
              ))}
            </div>
          </div>
        )}
      </SettingsList>
      {alerts.map(([key, status, title, desc, action]) => (
        <StatusAlert key={key} status={status} title={title} action={action}>
          {desc ? <span className="break-words">{redact(desc)}</span> : undefined}
        </StatusAlert>
      ))}
    </SettingsSection>
  );
}

export function HomeAssistantConfigModal(p: {
  open: boolean; snapshot: P.HomeAssistantSnapshot; connected: boolean; localHost: boolean;
  onUpdated?: (next: AssistantWorkspaceView) => void; onRequestGuide?: () => void; onClose: () => void;
}) {
  useI18n();
  const { snapshot: s } = p, initUrl = s.baseUrl ?? "http://127.0.0.1:8123";
  const [enabled, setEnabled] = useState(true);
  const [baseUrl, setBaseUrl] = useState(initUrl);
  const [token, setToken] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [busy, setBusy] = useState<"save" | "deploy" | null>(null);
  const [confirmDeploy, setConfirmDeploy] = useState(false);
  const [migration, setMigration] = useState<P.HomeAssistantMigrationAdvice | null>(s.migration ?? null);
  const [error, setError] = useState<string | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);

  useAbortableResource((sig) => rest.getHomeAssistantMigration(sig), [p.open, s.connected, p.localHost], {
    enabled: Boolean(p.open && p.localHost && !s.connected), onSuccess: setMigration,
  });

  useEffect(() => {
    if (!p.open) return;
    setEnabled(true); setBaseUrl(initUrl); setToken(""); setClearToken(false);
    setConfirmDeploy(false); setMigration(s.migration ?? null);
    setError(s.enabled && !s.connected && s.error ? redact(s.error) : null);
  }, [p.open, initUrl, s.connected, s.enabled, s.error, s.migration]);

  const canDeploy = Boolean(
    p.localHost && !s.connected && migration && (migration.dockerAvailable || migration.orbStackAvailable)
    && !migration.containerRunning && !migration.port8123Reachable,
  );

  const save = async () => {
    if (!p.connected || busy) return;
    setBusy("save"); setError(null);
    try {
      const trimmed = token.trim();
      const next = await rest.configureAssistantHomeAssistant({
        enabled, baseUrl: baseUrl.trim(),
        ...(clearToken ? { clearToken: true } : trimmed ? { token: trimmed } : {}),
      });
      p.onUpdated?.(next);
      if (enabled && next.homeAssistant?.error) {
        setError(redact(next.homeAssistant.error));
        requestAnimationFrame(() => urlRef.current?.focus());
      } else {
        toast.success(next.homeAssistant?.connected ? t("Home Assistant 已连接", "Home Assistant connected") : t("Home Assistant 设置已保存", "Home Assistant settings saved"));
        p.onClose();
      }
    } catch (c) {
      setError(formatRedactedError(c, t("保存配置失败", "Failed to save settings")));
      requestAnimationFrame(() => urlRef.current?.focus());
    } finally { setBusy(null); }
  };

  const deployLocal = async () => {
    if (!p.connected || busy) return;
    setBusy("deploy"); setError(null);
    try {
      const res = await rest.deployLocalHomeAssistant({ confirmed: true, installXiaomiHome: true });
      setMigration(res.advice); setConfirmDeploy(false);
      if (res.url) setBaseUrl(res.url);
      p.onUpdated?.({ ...res.snapshot, localHost: res.localHost, canManageHub: res.canManageHub });
      toast.success(res.xiaomiHomeInstalled
        ? t("主机 Home Assistant 已启动并预装小米集成", "Host Home Assistant started with Xiaomi Home")
        : t("主机 Home Assistant 已启动（http://127.0.0.1:8123）", "Host Home Assistant started (http://127.0.0.1:8123)"));
    } catch (c) {
      setConfirmDeploy(false);
      setError(formatRedactedError(c, t("启动本机 Home Assistant 失败", "Failed to start local Home Assistant")));
    } finally { setBusy(null); }
  };

  const chip = haStatusBadge(s), locked = Boolean(busy);
  return (
    <>
      <AppModal
        open={p.open} onClose={p.onClose} busy={locked} confirmDiscardWhenDirty
        isDirty={!enabled || baseUrl !== initUrl || Boolean(token) || clearToken}
        title={t("米家 / Home Assistant", "Mi Home / Home Assistant")}
        closeLabel={t("关闭 Home Assistant 配置", "Close Home Assistant settings")}
        titleAddon={<Chip size="sm" variant="soft" color={chip.color}>{chip.label}</Chip>}
        footer={
          <>
            {p.onRequestGuide && (
              <Button variant="ghost" className="mr-auto" isDisabled={locked} onPress={() => { p.onClose(); p.onRequestGuide!(); }}>
                {t("配网引导", "Setup guide")}
              </Button>
            )}
            <Button variant="tertiary" isDisabled={locked} onPress={p.onClose}>{t("取消", "Cancel")}</Button>
            <Button type="submit" form="kulo-ha-config" variant="primary" isPending={busy === "save"} isDisabled={!p.connected || locked || (enabled && !baseUrl.trim())}>
              {busy === "save" ? t("正在连接", "Connecting") : t("保存", "Save")}
            </Button>
          </>
        }
      >
        <form id="kulo-ha-config" className="kulo-form-stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <SwitchRow layout="form" label={t("启用连接", "Enable connection")} ariaLabel={t("启用 Home Assistant 连接", "Enable Home Assistant connection")} isSelected={enabled} isDisabled={!p.connected || locked} onChange={setEnabled} />
          <FormField label={t("局域网地址", "LAN address")} type="url" inputRef={urlRef} spellCheck={false} placeholder="http://127.0.0.1:8123" value={baseUrl} isReadOnly={locked} onChange={(v) => { setBaseUrl(v); setError(null); }} />
          <SecretField
            label={t("长期访问令牌", "Long-lived access token")} value={token} isReadOnly={locked}
            onChange={(v) => { setToken(v); if (v.trim()) setClearToken(false); setError(null); }}
            hasSaved={s.hasToken} cleared={clearToken}
            onClear={() => { setClearToken(true); setToken(""); }} onUndoClear={() => setClearToken(false)}
            placeholder={t("粘贴 Home Assistant 长期访问令牌", "Paste Home Assistant token")}
          />
          {canDeploy && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm text-muted">{t("本机容器", "Local container")}</span>
              <Button size="sm" variant="secondary" isDisabled={!p.connected || locked} isPending={busy === "deploy"} onPress={() => setConfirmDeploy(true)}>
                {busy === "deploy" ? <Spinner size="sm" color="current" /> : t("本机启动 Home Assistant", "Start local Home Assistant")}
              </Button>
            </div>
          )}
          {error && <StatusAlert status="danger">{error}</StatusAlert>}
        </form>
      </AppModal>
      <ConfirmDialog
        open={confirmDeploy} status="accent" isPending={busy === "deploy"}
        title={t("在主机启动 Home Assistant？", "Start Home Assistant on host?")}
        description={t("将在主机 127.0.0.1:8123 启动官方镜像并预装小米集成（~/.kulo-homeassistant）。", "Starts official Home Assistant on 127.0.0.1:8123 with Xiaomi Home (~/.kulo-homeassistant).")}
        confirmLabel={busy === "deploy" ? t("正在启动", "Starting") : t("确认启动", "Start")}
        cancelLabel={t("取消", "Cancel")} onCancel={() => setConfirmDeploy(false)} onConfirm={() => void deployLocal()}
      />
    </>
  );
}
