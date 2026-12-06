import { Button } from "@heroui/react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import type { ClusterFailoverController } from "./use-cluster-failover";

export function ClusterStatusBanner({ controller: c }: { controller: ClusterFailoverController }) {
  const { t } = useI18n();
  const failover = c.status?.failoverOffer;
  const promotable = (failover?.candidates ?? []).filter((cand) => cand.reachable && cand.canPromote);
  const failback = c.status?.failbackOffer;

  const banner = c.hasFailoverOffer && failover && promotable.length > 0
    ? {
        status: "warning" as const,
        title: t(`主机「${failover.offlinePrimaryName}」暂时失联`, `Host “${failover.offlinePrimaryName}” is unreachable`),
        actions: promotable.map((cand) => (
          <Button key={cand.nodeId} size="sm" variant="primary" isDisabled={c.busy} onPress={() => c.requestPromote(cand)}>
            {promotable.length === 1 ? t("切至备用主机", "Switch to standby") : t(`切至 ${cand.name}`, `Switch to ${cand.name}`)}
          </Button>
        )),
      }
    : c.hasFailbackOffer && failback
      ? {
          status: "default" as const,
          title: t(`原主机「${failback.preferredPrimaryName}」已恢复并同步完成`, `Primary host “${failback.preferredPrimaryName}” is back and synced`),
          actions: (
            <>
              <Button size="sm" variant="tertiary" isDisabled={c.busy} onPress={c.dismissFailback}>{t("暂不", "Later")}</Button>
              <Button size="sm" variant="primary" isDisabled={c.busy} onPress={() => c.requestHandover(failback.preferredPrimaryNodeId, failback.preferredPrimaryName)}>{t("切回主机", "Switch back")}</Button>
            </>
          ),
        }
      : c.hasConflictNotice
        ? {
            status: "default" as const,
            title: t("原本地状态已备份并自动同步为最新主机数据", "Previous local state was archived and synced with the active host"),
            actions: <Button size="sm" variant="tertiary" onPress={() => void c.dismissConflictNotice()}>{t("知道了", "Dismiss")}</Button>,
          }
        : null;

  const [title, desc, confirmLabel] = c.confirm?.kind === "failover"
    ? [t(`切换至「${c.confirm.candidate.name}」为主机？`, `Promote “${c.confirm.candidate.name}” to host?`), t("其他已连接设备将自动接入该主机继续工作。", "Connected devices will reconnect to this host automatically."), t("切换为主机", "Switch to host")]
    : c.confirm?.force
      ? [t(`停止当前任务并切换至「${c.confirm.targetName}」？`, `Stop active work and switch to “${c.confirm.targetName}”?`), t("当前进行的对话或后台任务将停止，随后无损切换至目标主机。", "Active chats or background tasks will stop before switching hosts."), t("停止并切换", "Stop and switch")]
      : [t(`切换主机至「${c.confirm?.targetName ?? ""}」？`, `Switch host to “${c.confirm?.targetName ?? ""}”?`), t("将同步最新状态并切换全部设备至该主机。", "Latest state will sync before switching all devices to this host."), t("确认切换", "Switch host")];

  return (
    <>
      {banner && (
        <div className="shrink-0 px-4 pt-3">
          <StatusAlert status={banner.status} title={banner.title} className="flex items-center gap-3 rounded-2xl p-3" action={<div className="flex shrink-0 flex-wrap items-center gap-2">{banner.actions}</div>} />
        </div>
      )}
      <ConfirmDialog
        open={Boolean(c.confirm)} status="warning" isPending={c.busy} onCancel={c.cancelConfirm} onConfirm={() => void c.executeConfirm()}
        title={title} confirmLabel={confirmLabel}
        description={<div className="flex flex-col gap-3"><p className="text-sm">{desc}</p>{c.confirmError && <p role="alert" className="text-sm text-danger">{c.confirmError}</p>}</div>}
      />
    </>
  );
}
