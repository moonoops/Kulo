import { useRef, useState } from "react";
import { Button, Chip, toast } from "@heroui/react";
import {
  deriveConnectedExternalClients, externalClientDisplayName, HUB_REMOTE_ENV_ID, isHubRemoteAgentBinding, isStableExternalAgentBinding,
  type EnvNodeDescriptor, type ExternalAgentServiceTierInfo, type ExternalClientConnection, type KuloSettingsView, type WorkspaceAgent,
} from "@kulo/protocol";
import { useCollaboration } from "../collaboration/context";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FormField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useI18n, type Translate } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { formatRedactedError, generateClientId } from "../../lib/async-hooks";
import { ExternalAgentConnectModal } from "./external-agent-connect-card";
import { ActionMenu, ExpandableRow } from "./model-selection-fields";
import { distinctLabels } from "./option-labels";
import { externalEffortLabel } from "./settings-helpers";
import { SettingsList, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";

const TIER_LABELS: Record<string, string> = {
  fast: "Fast", ultrafast: "Ultra Fast", ultra_fast: "Ultra Fast", "ultra-fast": "Ultra Fast", flex: "Flex", priority: "Priority",
};

export function externalServiceTierLabel(tier: string | ExternalAgentServiceTierInfo, t: Translate) {
  const id = typeof tier === "string" ? tier : tier?.id;
  if (!id || id === "auto" || id === "__client_default__") return t("客户端默认", "Client default");
  const name = typeof tier === "string" ? undefined : tier.name?.trim();
  if (name) return name;
  const lower = id.toLowerCase();
  return lower === "default" || lower === "standard" ? t("标准", "Standard") : (Object.hasOwn(TIER_LABELS, lower) ? TIER_LABELS[lower]! : id);
}

function externalClientTargets(clients: readonly ExternalClientConnection[], envs: readonly EnvNodeDescriptor[]) {
  return distinctLabels(clients, c => {
    const device = c.envId === HUB_REMOTE_ENV_ID ? "Hub Cloud" : envs.find(e => e.id === c.envId)?.name.trim() || c.envId;
    return `${externalClientDisplayName(c)} @ ${device}`;
  }, c => c.id);
}

function externalClientFlags(client: ExternalClientConnection, envs: readonly EnvNodeDescriptor[], t: Translate) {
  const supported = isStableExternalAgentBinding(client);
  const reserved = !supported && (client.kind === "dots" || client.kind === "muse");
  const experimental = !supported && Boolean(client.experimental || client.kind === "grok-bot");
  const verified = Boolean(client.verifiedAt);
  const offline = !isHubRemoteAgentBinding(client) && envs.find(e => e.id === client.envId)?.online === false;
  const label = reserved ? t("待支持", "Reserved") : offline ? t("设备离线", "Device offline")
    : verified ? t("已连接", "Connected") : t("待验证", "Unverified");
  return { reserved, experimental, verified, supported, offline, label };
}

type Member = Pick<WorkspaceAgent, "id" | "name" | "assistant">;
const membersUsing = (members: readonly Member[], id: string) => members.filter(m => m.assistant?.mainBrain?.clientId === id);

export function ExternalClientsList({
  clients, members = [], envs = [], onRefreshClient, onVerifyClient, onRenameClient, onRemoveClient,
  refreshingClientId = null, verifyingClientId = null, busy = false,
}: {
  clients: ExternalClientConnection[]; members?: readonly Member[]; envs?: EnvNodeDescriptor[];
  onRefreshClient?: (clientId: string) => void; onVerifyClient?: (clientId: string) => void;
  onRenameClient?: (client: ExternalClientConnection) => void;
  onRemoveClient?: (client: ExternalClientConnection) => void;
  refreshingClientId?: string | null; verifyingClientId?: string | null; busy?: boolean;
}) {
  const { t } = useI18n();
  const [openId, setOpenId] = useState<string | null>(null);
  if (!clients.length) {
    return <div className="kulo-list-surface px-4 py-3 text-sm text-muted">{t("暂无已连接的第三方 Agent。", "No connected third-party agents yet.")}</div>;
  }

  const targets = externalClientTargets(clients, envs);
  return (
    <SettingsList label={t("第三方 Agent", "Third-party Agents")}>
      {clients.map((c) => {
        const bound = membersUsing(members, c.id), f = externalClientFlags(c, envs, t), title = targets.get(c.id)!;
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
          <ExpandableRow
            key={c.id} open={openId === c.id} onOpenChange={(n) => setOpenId(n ? c.id : null)}
            rowClass="flex-wrap items-center gap-x-4 gap-y-2" headWrapClass="flex min-w-[200px] flex-1 items-center gap-3"
            bodyClass="kulo-list-editor flex flex-col gap-3" avatarId={c.kind} avatarLabel={externalClientDisplayName(c)} title={title} subtitle={meta || undefined}
            badges={
              <>
                {f.experimental && <Chip size="sm" variant="soft" color="warning" className="shrink-0 whitespace-nowrap">{t("实验", "Experimental")}</Chip>}
                <Chip size="sm" variant="soft" className="shrink-0 whitespace-nowrap" color={f.verified && !f.reserved && !f.experimental && !f.offline ? "success" : undefined}>
                  {f.label}
                </Chip>
              </>
            }
            controls={
              <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                {onVerifyClient && !f.verified && !f.reserved && !f.experimental && f.supported && (
                  <Button size="sm" variant="primary" isDisabled={busy || f.offline} isPending={verifyingClientId === c.id} onPress={() => onVerifyClient(c.id)}>{t("验证连接", "Verify")}</Button>
                )}
                {onRefreshClient && !f.reserved && !f.experimental && (
                  <Button size="sm" variant="ghost" isDisabled={busy || f.offline} isPending={refreshingClientId === c.id} onPress={() => onRefreshClient(c.id)}>
                    <KuloIcon name="refresh" size={15} />{t("刷新模型", "Refresh models")}
                  </Button>
                )}
                {(onRenameClient || onRemoveClient || canReverify) && (
                  <ActionMenu
                    ariaLabel={title + t("连接操作", " connection actions")}
                    items={[
                      ...(onRenameClient ? [{ id: "rename", label: t("重命名", "Rename"), disabled: busy }] : []),
                      ...(canReverify ? [{ id: "verify", label: t("重新验证", "Re-verify"), disabled: busy || f.offline }] : []),
                      ...(onRemoveClient ? [{ id: "disconnect", label: t("移除连接", "Remove connection"), disabled: busy }] : []),
                    ]}
                    onAction={(k) => {
                      if (k === "rename") onRenameClient?.(c);
                      if (k === "verify") onVerifyClient?.(c.id);
                      if (k === "disconnect") onRemoveClient?.(c);
                    }}
                  />
                )}
              </div>
            }
          >
            {bound.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                <span>{t("绑定智能体：", "Assigned agents:")}</span>
                {bound.map((r) => <Chip key={r.id} size="sm" variant="soft">{r.name}</Chip>)}
              </div>
            )}
            {details.map(([lbl, val]) => (
              <div key={lbl} className="flex flex-col gap-0.5 text-xs"><span className="text-muted">{lbl}</span><span className="break-all font-mono text-foreground">{val}</span></div>
            ))}
            {c.models.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs text-muted">{t("可用模型", "Available models")}</span>
                <div className="flex flex-col gap-1">
                  {c.models.map((m) => {
                    const detail = [
                      m.efforts?.map(externalEffortLabel).join(" / "),
                      m.serviceTiers?.length ? m.serviceTiers.map((x) => externalServiceTierLabel(x, t)).join(" / ") : "",
                    ].filter(Boolean).join(" · ");
                    return (
                      <div key={m.id} className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                        <span className="font-medium text-foreground">
                          {m.name || m.id}{m.name && m.name !== m.id && <span className="ml-1.5 font-normal text-muted">{m.id}</span>}{m.isDefault ? ` (${t("默认", "Default")})` : ""}
                        </span>
                        {detail && <span className="text-muted">{detail}</span>}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : <span className="text-xs text-muted">{t("暂无缓存模型", "No cached models")}</span>}
          </ExpandableRow>
        );
      })}
    </SettingsList>
  );
}

export function ExternalClientsModule({ connected = true, settings, envs = [], onSettingsUpdated }: {
  connected?: boolean; settings: KuloSettingsView; envs?: EnvNodeDescriptor[]; onSettingsUpdated: (next: KuloSettingsView) => void;
}) {
  const { t } = useI18n();
  const { agents: members } = useCollaboration();
  const { revision } = settings.blocks.roles;
  const clients = deriveConnectedExternalClients({}, settings.externalClients);

  const [connectOpen, setConnectOpen] = useState(false);
  const [connectClientId] = useState(() => generateClientId("external-clients"));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [activeOp, setActiveOp] = useState<{ kind: "refresh" | "verify" | "rename" | "remove"; id: string } | null>(null);
  const [renameTarget, setRenameTarget] = useState<ExternalClientConnection | null>(null);
  const [renameLabel, setRenameLabel] = useState("");
  const [removeTarget, setRemoveTarget] = useState<ExternalClientConnection | null>(null);
  const [error, setError] = useState<string>();
  const busy = activeOp !== null;
  useSettingsPending(busy);

  const runAction = async (
    op: { kind: "refresh" | "verify" | "rename" | "remove"; id: string },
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

  const submitRename = () => {
    if (!renameTarget || !connected || busy) return;
    const trimmed = renameLabel.trim();
    if (!trimmed) return;
    const target = renameTarget;
    setRenameTarget(null);
    void runAction(
      { kind: "rename", id: target.id },
      () => kuloRest.renameExternalClient(target.id, { label: trimmed, expectedRevision: revision }),
      t("已更新名称", "Name updated"),
      t("重命名失败", "Failed to rename"),
      true,
    );
  };

  const bound = removeTarget ? membersUsing(members, removeTarget.id) : [];
  const removeTitle = removeTarget ? externalClientTargets(clients, envs).get(removeTarget.id) ?? removeTarget.id : "";

  return (
    <div className="min-w-0" aria-busy={busy}>
      <div inert={busy || undefined} className="flex min-w-0 flex-col gap-6">
        <SettingsSection
          title={t("第三方 Agent 客户端", "Third-party Agent clients")}
          action={
            <Button ref={triggerRef} size="sm" variant="secondary" isDisabled={busy || !connected} onPress={() => setConnectOpen(true)}>
              <KuloIcon name="add" size={16} />{t("连接客户端", "Connect client")}
            </Button>
          }
        >
          {!connected && <StatusAlert status="warning">{t("与中枢连接已断开", "Disconnected from the hub")}</StatusAlert>}
          {error && <StatusAlert status="danger" className="mb-4">{error}</StatusAlert>}
          <ExternalClientsList
            clients={clients} members={members} envs={envs} busy={busy || !connected}
            refreshingClientId={activeOp?.kind === "refresh" ? activeOp.id : null}
            verifyingClientId={activeOp?.kind === "verify" ? activeOp.id : null}
            onRefreshClient={(id) => void runAction({ kind: "refresh", id }, () => kuloRest.refreshExternalClient(id), t("已刷新客户端模型目录", "Client model catalog refreshed"), t("刷新客户端模型目录失败", "Failed to refresh client model catalog"))}
            onVerifyClient={(id) => void runAction({ kind: "verify", id }, () => kuloRest.verifyExternalClient(id, { expectedRevision: revision }), t("第三方 Agent 连接验证通过", "Third-party agent connection verified"), t("验证第三方 Agent 连接失败", "Failed to verify third-party agent connection"), true)}
            onRenameClient={(c) => { setRenameTarget(c); setRenameLabel(externalClientDisplayName(c)); }}
            onRemoveClient={setRemoveTarget}
          />
        </SettingsSection>
      </div>
      <ExternalAgentConnectModal open={connectOpen} clientId={connectClientId} expectedRevision={revision} connected={connected} disabled={busy || !connected} envs={envs} existingClients={clients}
        onClose={() => { setConnectOpen(false); requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true })); }}
        onConnected={(res) => onSettingsUpdated(res.settings)} />
      <AppModal
        open={Boolean(renameTarget)}
        onClose={() => setRenameTarget(null)}
        title={t("重命名第三方 Agent", "Rename third-party agent")}
        size="sm"
        busy={activeOp?.kind === "rename"}
        footer={
          <>
            <Button size="sm" variant="tertiary" isDisabled={busy} onPress={() => setRenameTarget(null)}>
              {t("取消", "Cancel")}
            </Button>
            <Button
              size="sm" variant="primary"
              isPending={activeOp?.kind === "rename"}
              isDisabled={busy || !connected || !renameLabel.trim()}
              onPress={submitRename}
            >
              {t("保存", "Save")}
            </Button>
          </>
        }
      >
        <FormField
          label={t("显示名称", "Display name")}
          value={renameLabel}
          onChange={setRenameLabel}
          maxLength={120}
          autoFocus
          isDisabled={busy}
          onEnter={submitRename}
        />
      </AppModal>
      <ConfirmDialog
        open={Boolean(removeTarget)} title={t("移除第三方 Agent 连接？", "Remove third-party agent connection?")}
        description={removeTarget ? (bound.length
          ? t(`移除「${removeTitle}」后，正在使用该连接的 ${bound.length} 个智能体（${bound.map((r) => r.name).join("、")}）将需要重新选择模型。客户端和账号会保留。`,
              `Removing “${removeTitle}” will require a new model selection for ${bound.length} assigned agent(s) (${bound.map((r) => r.name).join(", ")}). The local client and account will not be uninstalled.`)
          : t(`移除「${removeTitle}」？原客户端本身与账号不会被卸载。`, `Remove “${removeTitle}”? The local client and account will not be uninstalled.`)) : undefined}
        isConfirmDisabled={!connected} confirmLabel={t("移除连接", "Remove connection")} status="danger" onCancel={() => setRemoveTarget(null)}
        onConfirm={() => {
          if (!removeTarget) return;
          const target = removeTarget; setRemoveTarget(null);
          void runAction({ kind: "remove", id: target.id }, () => kuloRest.removeExternalClient(target.id, revision), t("已移除第三方 Agent 连接", "Third-party agent connection removed"), t("移除第三方 Agent 连接失败", "Failed to remove third-party agent connection"), true);
        }}
      />
    </div>
  );
}
