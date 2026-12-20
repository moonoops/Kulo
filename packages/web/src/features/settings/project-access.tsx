import { Button } from "@heroui/react";
import type { ProjectView } from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { SettingsList, SettingsSection } from "./settings-layout";

export function ProjectAccess({ projects, connected, loaded, error, onOpen, onRefresh }: {
  projects: ProjectView[]; connected: boolean; loaded: boolean; error?: string | null;
  onOpen?: (projectId: string) => void; onRefresh?: () => void;
}) {
  const { t } = useI18n();
  const active = projects.filter((p) => !p.deletedAt && p.dataPolicy === undefined);
  const heading = t("项目范围", "Project access");
  return <SettingsSection title={heading}>
    {!connected ? <StatusAlert status="warning">{t("与中枢连接已断开", "Disconnected from the hub")}</StatusAlert>
      : !loaded && error ? <StatusAlert status="danger" action={<Button size="sm" variant="tertiary" onPress={onRefresh}>{t("重试", "Retry")}</Button>}>{t("项目加载失败", "Projects could not be loaded")}</StatusAlert>
        : !loaded ? <p role="status" className="kulo-settings-empty">{t("正在读取项目…", "Loading projects…")}</p>
          : !active.length ? <p className="kulo-settings-empty">{t("暂无已连接的项目", "No connected projects")}</p>
            : <SettingsList label={heading}>{active.map((project) => (
              <div key={project.id} className="kulo-settings-list-row flex-wrap justify-between">
                <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <p className="kulo-item-title">{project.name}</p>
                  <p className="kulo-item-description">{project.deviceName} · {project.availability === "ready" ? t("可用", "Available")
                    : project.availability === "offline" ? t("离线", "Offline") : t("不可用", "Unavailable")}</p>
                  <p className="kulo-item-description">{project.workspaceDir}</p>
                </div>
                {onOpen && <Button size="sm" variant="secondary" onPress={() => onOpen(project.id)}>{t("管理项目", "Manage project")}</Button>}
              </div>
            ))}</SettingsList>}
  </SettingsSection>;
}
