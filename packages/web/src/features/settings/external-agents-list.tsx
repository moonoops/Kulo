import { useRef, useState } from "react";
import { Button, Chip, Disclosure, Dropdown, Label, toast } from "@heroui/react";
import {
  EXTERNAL_CLIENT_KIND_LABELS, externalClientDisplayName as protocolExternalClientDisplayName,
  type EnvNodeDescriptor, type ExternalClientConnection, type KuloSettingsView, type RolePreset,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { RoleAvatar } from "../../components/role-avatar";
import { StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { formatRedactedError, generateClientId } from "../../lib/async-hooks";
import { externalEffortLabel, externalServiceTierLabel } from "./agent-preset-fields";
import { ExternalAgentConnectModal } from "./external-agent-connect-card";
import { deriveExternalClients, externalClientFlags, formatExternalClientTarget, roleExternalClientId } from "./external-agents-view";
import { SettingsList, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";

export const EXTERNAL_CLIENT_NAMES = EXTERNAL_CLIENT_KIND_LABELS;
export const externalClientDisplayName = protocolExternalClientDisplayName;

const boundRolesFor = (roles: Record<string, RolePreset>, clientId: string) =>
  Object.values(roles).filter((r) => (r.external || r.externalClientId) && roleExternalClientId(r) === clientId);

export function ExternalClientsList({
  clients, roles, envs = [], onRefreshClient, onVerifyClient, onRemoveClient,
  refreshingClientId = null, verifyingClientId = null, busy = false,
}: {
  clients: ExternalClientConnection[]; roles: Record<string, RolePreset>; envs?: EnvNodeDescriptor[];
  onRefreshClient?: (clientId: string) => void; onVerifyClient?: (clientId: string) => void;
  onRemoveClient?: (client: ExternalClientConnection) => void;
  refreshingClientId?: string | null; verifyingClientId?: string | null; busy?: boolean;
}) {
  const { t } = useI18n();
  const [openId, setOpenId] = useState<string | null>(null);

  if (!clients.length) {
    return <div className="kulo-list-surface px-4 py-3 text-sm text-muted">{t("暂无已连接的第三方 Agent。", "No connected third-party agents yet.")}</div>;
  }

  return (
    <SettingsList label={t("第三方 Agent", "Third-party Agents")}>
      {clients.map((c) => {
        const bound = boundRolesFor(roles, c.id);
        const f = externalClientFlags(c, envs);
        const statusLabel = f.reserved ? t("待支持", "Reserved")
          : f.offline ? t("设备离线", "Device offline")
            : f.verified ? t("已连接", "Connected") : t("待验证", "Unverified");
        const title = formatExternalClientTarget(c, envs);
        const meta = [
          c.version || "",
          c.models.length ? t(`${c.models.length} 个模型`, `${c.models.length} models`) : "",
          bound.length ? t(`${bound.length} 个智能体使用`, `Used by ${bound.length} agent(s)`) : "",
        ].filter(Boolean).join(" · ");
        const canReverify = Boolean(onVerifyClient && f.verified && !f.reserved && !f.experimental);
        const details: Array<[string, string]> = [
          ...(c.executable ? [[t("可执行路径", "Executable"), c.executable] as [string, string]] : []),
          ...(c.kind === "acp" && c.acpArgs?.length ? [[t("启动参数", "Arguments"), c.acpArgs.join(" ")] as [string, string]] : []),
        ];

        return (
          <Disclosure key={c.id} isExpanded={openId === c.id} onExpandedChange={(n) => setOpenId(n ? c.id : null)} className="flex min-w-0 flex-col">
            <div className="kulo-settings-list-row flex-wrap items-center gap-x-4 gap-y-2">
              <div className="flex min-w-[200px] flex-1 items-center gap-3">
                <RoleAvatar roleId={c.kind} label={externalClientDisplayName(c)} size="sm" quiet />
                <Disclosure.Heading className="min-w-0 flex-1">
                  <Disclosure.Trigger className="flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl py-1 text-left">
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <strong className="kulo-item-title">{title}</strong>
                        {f.experimental && <Chip size="sm" variant="soft" color="warning" className="shrink-0 whitespace-nowrap">{t("实验", "Experimental")}</Chip>}
                        <Chip size="sm" variant="soft" className="shrink-0 whitespace-nowrap" color={f.verified && !f.reserved && !f.experimental && !f.offline ? "success" : undefined}>
                          {statusLabel}
                        </Chip>
                      </span>
                      {meta && <span className="kulo-item-description mt-0.5 block truncate">{meta}</span>}
                    </span>
                    <Disclosure.Indicator className="shrink-0 text-muted" />
                  </Disclosure.Trigger>
                </Disclosure.Heading>
              </div>
              <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                {onVerifyClient && !f.verified && !f.reserved && !f.experimental && f.supported && (
                  <Button size="sm" variant="primary" isDisabled={busy || f.offline} isPending={verifyingClientId === c.id} onPress={() => onVerifyClient(c.id)}>
                    {t("验证连接", "Verify")}
                  </Button>
                )}
                {onRefreshClient && !f.reserved && !f.experimental && (
                  <Button size="sm" variant="ghost" isDisabled={busy || f.offline} isPending={refreshingClientId === c.id} onPress={() => onRefreshClient(c.id)}>
                    <KuloIcon name="refresh" size={15} />{t("刷新模型", "Refresh models")}
                  </Button>
                )}
                {(onRemoveClient || canReverify) && (
                  <Dropdown>
                    <Button isIconOnly size="sm" variant="ghost" aria-label={title + t("连接操作", " connection actions")}>
                      <KuloIcon name="more-vert" size={18} />
                    </Button>
                    <Dropdown.Popover placement="bottom end">
                      <Dropdown.Menu
                        aria-label={title + t("连接操作", " connection actions")}
                        onAction={(k) => { if (k === "verify") onVerifyClient?.(c.id); if (k === "disconnect") onRemoveClient?.(c); }}
                      >
                        {canReverify ? (
                          <Dropdown.Item id="verify" textValue={t("重新验证", "Re-verify")} isDisabled={busy || f.offline}>
                            <Label>{t("重新验证", "Re-verify")}</Label>
                          </Dropdown.Item>
                        ) : null}
                        {onRemoveClient ? (
                          <Dropdown.Item id="disconnect" textValue={t("移除连接", "Remove connection")} isDisabled={busy}>
                            <Label>{t("移除连接", "Remove connection")}</Label>
                          </Dropdown.Item>
                        ) : null}
                      </Dropdown.Menu>
                    </Dropdown.Popover>
                  </Dropdown>
                )}
              </div>
            </div>
            <Disclosure.Content>
              <Disclosure.Body className="kulo-list-editor flex flex-col gap-3">
                {bound.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                    <span>{t("绑定智能体：", "Assigned agents:")}</span>
                    {bound.map((r) => <Chip key={r.id} size="sm" variant="soft">{r.label}</Chip>)}
                  </div>
                )}
                {details.map(([lbl, val]) => (
                  <div key={lbl} className="flex flex-col gap-0.5 text-xs">
                    <span className="text-muted">{lbl}</span>
                    <span className="break-all font-mono text-foreground">{val}</span>
                  </div>
                ))}
                {c.models.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs text-muted">{t("可用模型", "Available models")}</span>
                    <div className="flex flex-col gap-1">
                      {c.models.map((m) => {
                        const detail = [
                          m.efforts?.length ? m.efforts.map((e) => externalEffortLabel(e, t)).join(" / ") : "",
                          m.serviceTiers?.length ? m.serviceTiers.map((x) => externalServiceTierLabel(x, t)).join(" / ") : "",
                        ].filter(Boolean).join(" · ");
                        return (
                          <div key={m.id} className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                            <span className="font-medium text-foreground">
                              {m.name || m.id}
                              {m.name && m.name !== m.id && <span className="ml-1.5 font-normal text-muted">{m.id}</span>}
                              {m.isDefault ? ` (${t("默认", "Default")})` : ""}
                            </span>
                            {detail && <span className="text-muted">{detail}</span>}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : <span className="text-xs text-muted">{t("暂无缓存模型", "No cached models")}</span>}
              </Disclosure.Body>
            </Disclosure.Content>
          </Disclosure>
        );
      })}
    </SettingsList>
  );
}

export function ExternalClientsModule({ settings, envs = [], onSettingsUpdated }: {
  settings: KuloSettingsView; envs?: EnvNodeDescriptor[]; onSettingsUpdated: (next: KuloSettingsView) => void;
}) {
  const { t } = useI18n();
  const { value: roles, revision } = settings.blocks.roles;
  const clients = deriveExternalClients(roles, settings.externalClients);

  const [connectOpen, setConnectOpen] = useState(false);
  const [connectClientId] = useState(() => generateClientId("external-clients"));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [activeOp, setActiveOp] = useState<{ kind: "refresh" | "verify" | "remove"; id: string } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ExternalClientConnection | null>(null);
  const [error, setError] = useState<string>();
  const busy = activeOp !== null;
  useSettingsPending(busy);

  const runAction = async (
    op: { kind: "refresh" | "verify" | "remove"; id: string },
    work: () => Promise<{ settings: KuloSettingsView }>,
    okMsg: string, failMsg: string, reload409 = false,
  ) => {
    if (busy) return;
    setActiveOp(op); setError(undefined);
    try { onSettingsUpdated((await work()).settings); toast.success(okMsg); }
    catch (err) {
      if (reload409 && err instanceof KuloApiError && err.status === 409) {
        const latest = await kuloRest.getSettings().catch(() => undefined);
        if (latest) onSettingsUpdated(latest);
      }
      setError(formatRedactedError(err, failMsg));
    } finally { setActiveOp(null); }
  };

  const bound = removeTarget ? boundRolesFor(roles, removeTarget.id) : [];
  const removeTitle = removeTarget ? formatExternalClientTarget(removeTarget, envs) : "";

  return (
    <div className="kulo-settings-form" aria-busy={busy}>
      <div inert={busy || undefined} className="flex min-w-0 flex-col gap-6">
        <SettingsSection
          title={t("第三方 Agent", "Third-party Agents")}
          action={(
            <Button ref={triggerRef} size="sm" variant="secondary" isDisabled={busy} onPress={() => setConnectOpen(true)}>
              <KuloIcon name="add" size={16} />{t("连接客户端", "Connect client")}
            </Button>
          )}
        >
          {error && <StatusAlert status="danger" className="mb-4 rounded-2xl p-3">{error}</StatusAlert>}
          <ExternalClientsList
            clients={clients} roles={roles} envs={envs} busy={busy}
            refreshingClientId={activeOp?.kind === "refresh" ? activeOp.id : null}
            verifyingClientId={activeOp?.kind === "verify" ? activeOp.id : null}
            onRefreshClient={(id) => void runAction(
              { kind: "refresh", id }, () => kuloRest.refreshExternalClient(id),
              t("已刷新客户端模型目录", "Client model catalog refreshed"), t("刷新客户端模型目录失败", "Failed to refresh client model catalog"),
            )}
            onVerifyClient={(id) => void runAction(
              { kind: "verify", id }, () => kuloRest.verifyExternalClient(id, { expectedRevision: revision }),
              t("第三方 Agent 连接验证通过", "Third-party agent connection verified"), t("验证第三方 Agent 连接失败", "Failed to verify third-party agent connection"), true,
            )}
            onRemoveClient={setRemoveTarget}
          />
        </SettingsSection>
      </div>
      <ExternalAgentConnectModal
        open={connectOpen} clientId={connectClientId} connected disabled={busy} envs={envs}
        onClose={() => { setConnectOpen(false); requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true })); }}
        onConnected={(res) => onSettingsUpdated(res.settings)}
      />
      <ConfirmDialog
        open={Boolean(removeTarget)} title={t("移除第三方 Agent 连接？", "Remove third-party agent connection?")}
        description={removeTarget ? (bound.length
          ? t(`移除「${removeTitle}」后，正在使用该连接的 ${bound.length} 个智能体（${bound.map((r) => r.label).join("、")}）将自动回退为内置引擎；原客户端本身与账号不会被卸载。`,
              `Removing “${removeTitle}” will automatically revert ${bound.length} assigned agent(s) (${bound.map((r) => r.label).join(", ")}) to the built-in engine. The local client and account will not be uninstalled.`)
          : t(`移除「${removeTitle}」？原客户端本身与账号不会被卸载。`, `Remove “${removeTitle}”? The local client and account will not be uninstalled.`)) : undefined}
        confirmLabel={t("移除连接", "Remove connection")} status="danger" onCancel={() => setRemoveTarget(null)}
        onConfirm={() => {
          if (!removeTarget) return;
          const target = removeTarget; setRemoveTarget(null);
          void runAction(
            { kind: "remove", id: target.id }, () => kuloRest.removeExternalClient(target.id, revision),
            t("已移除第三方 Agent 连接", "Third-party agent connection removed"), t("移除第三方 Agent 连接失败", "Failed to remove third-party agent connection"), true,
          );
        }}
      />
    </div>
  );
}
