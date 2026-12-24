import { useState } from "react";
import { Button } from "@heroui/react";
import type { ProjectView } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";

export function ReauthorizeProject({ project, disabled, onChange }: {
  project: ProjectView; disabled: boolean; onChange: (projects: ProjectView[]) => void;
}) {
  const { t } = useI18n();
  const [target, setTarget] = useState<ProjectView>();
  const authorize = useAsyncAction(async () => {
    if (!target) return;
    const { id, revision, deviceId, workspaceDir } = target;
    const { projects } = await kuloRest.reauthorizeProject(id, { revision, deviceId, workspaceDir });
    setTarget(undefined);
    onChange(projects);
  }, { fallbackError: t("重新授权失败，请检查目录和设备。", "Check the folder and device and try again.") });
  const label = t("重新授权", "Reauthorize");
  return <>
    <Button size="sm" variant="outline" isDisabled={disabled || project.availability === "offline"}
      aria-label={t(`重新授权 ${project.name}`, `Reauthorize ${project.name}`)}
      onPress={() => { authorize.clearError(); setTarget(project); }}>{label}</Button>
    {target && <ConfirmDialog open status="warning" title={t("允许 Kulo 再次访问此目录？", "Allow Kulo to access this folder again?")}
      description={<>
        <p>{target.deviceName}</p>
        <p className="break-all" dir="auto">{target.workspaceDir}</p>
        {authorize.error && <StatusAlert status="danger">{authorize.error}</StatusAlert>}
      </>}
      isPending={authorize.busy} isConfirmDisabled={disabled} confirmLabel={label}
      onConfirm={() => void authorize.run()} onCancel={() => setTarget(undefined)} />}
  </>;
}
