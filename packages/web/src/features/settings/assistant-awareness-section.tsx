import { useEffect, useRef, useState } from "react";
import { Button, Chip, Spinner, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, SecretField, StatusAlert, SwitchRow, FormField } from "../../components/ui-primitives";
import { kuloRest as rest, type AssistantWorkspaceView } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useAbortableResource, useKeyedAction } from "../../lib/async-hooks";
import { guardImeEnter } from "./device-api";
import { focusLater, modalFooter, onSubmitForm } from "./settings-shared-utils";

type Tone = "success" | "warning" | "danger" | "default";
interface Badge { color: Tone; label: string }
const mk = (color: Tone, zh: string, en: string): Badge => ({ color, label: t(zh, en) });
const okB = (zh?: string, en?: string) => mk("success", zh ? `已连接 · ${zh}` : "已连接", en ? `Connected · ${en}` : "Connected");
const haStatusBadge = (ha: P.HomeAssistantSnapshot): Badge => ha.connected
  ? okB(ha.curatedEntities ? `${ha.curatedEntities} 设备` : undefined, ha.curatedEntities ? String(ha.curatedEntities) : undefined)
  : ha.enabled && ha.error ? mk("warning", "需要处理", "Needs attention") : mk("default", "未连接", "Not connected");

export function HomeAssistantConfigModal(p: {
  open: boolean; snapshot: P.HomeAssistantSnapshot; connected: boolean; localHost: boolean;
  onUpdated?: (next: AssistantWorkspaceView) => void; onRequestGuide?: () => void; onClose: () => void;
}) {
  useI18n();
  const { snapshot: s } = p, initUrl = s.baseUrl ?? "http://127.0.0.1:8123";
  const initEnabled = s.enabled || (!s.baseUrl && !s.hasToken);
  const [form, setForm] = useState({ enabled: initEnabled, baseUrl: initUrl, token: "", clearToken: false });
  const addressChanged = s.hasToken && form.baseUrl.trim() !== initUrl;
  const needsNewToken = addressChanged && !form.clearToken && !form.token.trim();
  const [confirmDeploy, setConfirmDeploy] = useState(false);
  const [migration, setMigration] = useState<P.HomeAssistantMigrationAdvice | null>(s.migration ?? null);
  const act = useKeyedAction();
  const urlRef = useRef<HTMLInputElement | null>(null);

  useAbortableResource((sig) => rest.getHomeAssistantMigration(sig), [p.open, s.connected, p.localHost], {
    enabled: Boolean(p.open && p.localHost && !s.connected), onSuccess: setMigration,
  });
  useEffect(() => {
    if (!p.open) return;
    setForm({ enabled: initEnabled, baseUrl: initUrl, token: "", clearToken: false });
    setConfirmDeploy(false);
    setMigration(s.migration ?? null);
    act.setError(s.enabled && !s.connected && s.error ? t("请检查地址和令牌。", "Check the address and token.") : undefined);
  }, [p.open, initUrl, initEnabled]);
  const canDeploy = Boolean(
    p.localHost && !s.connected && migration && (migration.dockerAvailable || migration.orbStackAvailable)
    && !migration.containerRunning && !migration.port8123Reachable,
  );
  const save = () => {
    if (!p.connected || needsNewToken || (form.enabled && !form.baseUrl.trim())) return;
    void act.run("save", async () => {
      const trimmed = form.token.trim();
      const next = await rest.configureAssistantHomeAssistant({
        enabled: form.enabled, baseUrl: form.baseUrl.trim(),
        ...(form.clearToken ? { clearToken: true } : trimmed ? { token: trimmed } : {}),
      });
      p.onUpdated?.(next);
      if (form.enabled && next.homeAssistant?.error) {
        act.setError(t("请检查地址和令牌。", "Check the address and token."));
        focusLater(() => urlRef.current?.focus());
      } else {
        toast.success(next.homeAssistant?.connected ? t("Home Assistant 已连接", "Home Assistant connected") : t("Home Assistant 设置已保存", "Home Assistant settings saved"));
        p.onClose();
      }
    }, {
      onError: () => {
        act.setError(t("保存配置失败，请重试。", "Failed to save settings. Try again."));
        focusLater(() => urlRef.current?.focus());
      },
    });
  };
  const deployLocal = () => {
    if (!p.connected) return;
    void act.run("deploy", async () => {
      const res = await rest.deployLocalHomeAssistant({ confirmed: true, installXiaomiHome: true });
      setMigration(res.advice);
      setConfirmDeploy(false);
      if (res.url) setForm((c) => ({ ...c, baseUrl: res.url! }));
      p.onUpdated?.({ ...res.snapshot, localHost: res.localHost, canManageHub: res.canManageHub });
      toast.success(res.xiaomiHomeInstalled
        ? t("主机 Home Assistant 已启动并预装小米集成", "Host Home Assistant started with Xiaomi Home")
        : t("主机 Home Assistant 已启动（http://127.0.0.1:8123）", "Host Home Assistant started (http://127.0.0.1:8123)"));
    }, {
      onError: () => {
        setConfirmDeploy(false);
        act.setError(t("启动本机 Home Assistant 失败", "Failed to start local Home Assistant"));
      },
    });
  };
  const chip = haStatusBadge(s), locked = Boolean(act.busy);
  const editForm = (patch: Partial<typeof form>, clearErr = true) => {
    setForm((c) => ({ ...c, ...patch }));
    if (clearErr) act.setError(undefined);
  };
  const openGuide = () => {
    p.onClose();
    p.onRequestGuide?.();
  };

  return (
    <>
      <AppModal
        open={p.open} onClose={p.onClose} busy={locked} confirmDiscardWhenDirty
        isDirty={form.enabled !== initEnabled || form.baseUrl !== initUrl || Boolean(form.token) || form.clearToken}
        title={t("米家 / Home Assistant", "Mi Home / Home Assistant")}
        closeLabel={t("关闭 Home Assistant 配置", "Close Home Assistant settings")}
        titleAddon={<Chip size="sm" variant="soft" color={chip.color}>{chip.label}</Chip>}
        footer={
          <>
            {p.onRequestGuide && (
              <Button variant="ghost" className="mr-auto" isDisabled={locked} onPress={openGuide}>{t("配网引导", "Setup guide")}</Button>
            )}
            {modalFooter({
              formId: "kulo-ha-config", busy: locked, pending: act.busy === "save", onCancel: p.onClose,
              confirmLabel: act.busy === "save" ? t("正在连接", "Connecting") : t("保存", "Save"),
              confirmDisabled: !p.connected || locked || needsNewToken || (form.enabled && !form.baseUrl.trim()),
            })}
          </>
        }
      >
        <form onKeyDown={guardImeEnter} id="kulo-ha-config" className="kulo-form-stack" onSubmit={onSubmitForm(save)}>
          <SwitchRow layout="form" label={t("启用连接", "Enable connection")} ariaLabel={t("启用 Home Assistant 连接", "Enable Home Assistant connection")} isSelected={form.enabled} isDisabled={!p.connected || locked} onChange={(enabled) => editForm({ enabled }, false)} />
          <FormField label={t("局域网地址", "LAN address")} type="url" inputRef={urlRef} spellCheck={false} placeholder="http://127.0.0.1:8123" value={form.baseUrl} isReadOnly={locked} onChange={(baseUrl) => editForm({ baseUrl, token: "" })} />
          <SecretField
            label={t("长期访问令牌", "Long-lived access token")} value={form.token} isReadOnly={locked}
            onChange={(token) => editForm({ token, ...(token.trim() ? { clearToken: false } : {}) })}
            hasSaved={s.hasToken} cleared={form.clearToken}
            savedPlaceholder={addressChanged ? t("粘贴新的长期访问令牌", "Paste the new token") : undefined}
            description={needsNewToken ? t("更换地址请重新输入令牌。", "Enter a new token for this address.") : undefined}
            onClear={() => editForm({ clearToken: true, token: "" }, false)} onUndoClear={() => editForm({ clearToken: false }, false)}
            placeholder={t("粘贴 Home Assistant 长期访问令牌", "Paste Home Assistant token")}
          />
          {canDeploy && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm text-muted">{t("本机容器", "Local container")}</span>
              <Button size="sm" variant="secondary" isDisabled={!p.connected || locked} isPending={act.busy === "deploy"} onPress={() => setConfirmDeploy(true)}>
                {act.busy === "deploy" ? <Spinner size="sm" color="current" /> : t("本机启动 Home Assistant", "Start local Home Assistant")}
              </Button>
            </div>
          )}
          {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
        </form>
      </AppModal>
      <ConfirmDialog
        open={confirmDeploy} status="accent" isPending={act.busy === "deploy"}
        title={t("在主机启动 Home Assistant？", "Start Home Assistant on host?")}
        description={t("将在主机 127.0.0.1:8123 启动官方镜像并预装小米集成（~/.kulo-homeassistant）。", "Starts official Home Assistant on 127.0.0.1:8123 with Xiaomi Home (~/.kulo-homeassistant).")}
        confirmLabel={act.busy === "deploy" ? t("正在启动", "Starting") : t("确认启动", "Start")}
        cancelLabel={t("取消", "Cancel")} onCancel={() => setConfirmDeploy(false)} onConfirm={deployLocal}
      />
    </>
  );
}
