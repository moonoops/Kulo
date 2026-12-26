import type * as P from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import { projectDirectoryBasename, type ProjectDevice } from "../projects/project-model";

export interface TopicDirectory {
  deviceId: string;
  deviceName: string;
  path: string;
  grant?: P.CollaborationDirectory;
  commandId?: string;
}

export const directoryKey = (deviceId: string, path: string) =>
  JSON.stringify([deviceId, /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(path) ? path.replace(/\//g, "\\").toLowerCase() : path]);

export function currentDirectory(row: TopicDirectory, projects: readonly P.ProjectView[]) {
  if (!row.grant) return;
  const { projectId, grantRevision } = row.grant;
  return projects.find((p) => p.id === projectId && p.grantRevision === grantRevision && !p.deletedAt &&
    !p.dataPolicy && p.deviceId === row.deviceId && p.workspaceDir === row.path);
}

export function linkedDirectory(grant: P.CollaborationDirectory, projects: readonly P.ProjectView[]): TopicDirectory {
  const p = projects.find((project) => project.id === grant.projectId && project.grantRevision === grant.grantRevision &&
    !project.deletedAt && !project.dataPolicy);
  return { deviceId: p?.deviceId ?? "", deviceName: p?.deviceName ?? "", path: p?.workspaceDir ?? "", grant };
}

export function pickDirectory(dev: ProjectDevice, path: string, projects: readonly P.ProjectView[]): TopicDirectory {
  const key = directoryKey(dev.id, path);
  const p = projects.find((project) => !project.deletedAt && directoryKey(project.deviceId, project.workspaceDir) === key);
  if (p) {
    if (p.dataPolicy || (p.availability !== "ready" && !p.requiresAuthorization)) throw new Error(t("目录暂不可用", "The folder is unavailable"));
    return linkedDirectory({ projectId: p.id, grantRevision: p.grantRevision }, projects);
  }
  return { deviceId: dev.id, deviceName: dev.name, path, commandId: crypto.randomUUID() };
}

// Only grant access after Save. Reuse the same command ID on uncertain network
// failures and keep any successful grant in the draft if a later step fails.
export async function authorizeDirectories(
  rows: readonly TopicDirectory[], projects: readonly P.ProjectView[],
  create: (input: P.CreateProjectInput) => Promise<{ project: P.ProjectView }>,
  onGranted: (row: TopicDirectory, project: P.ProjectView) => void,
) {
  const invalid = rows.some((entry) => {
    if (!entry.grant) return !entry.commandId || !entry.deviceId || !projectDirectoryBasename(entry.path) || entry.path !== entry.path.trim();
    const p = currentDirectory(entry, projects);
    return !p || p.requiresAuthorization || p.availability === "unavailable";
  });
  if (invalid) throw new Error(t("目录已变更或不可用，请重新选择。", "A folder changed or is unavailable. Select it again."));
  const grants: P.CollaborationDirectory[] = [];
  for (const row of rows) {
    if (row.grant) {
      grants.push(row.grant);
      continue;
    }
    const { project } = await create({
      commandId: row.commandId!, name: projectDirectoryBasename(row.path), deviceId: row.deviceId,
      workspaceDir: row.path, createDirectory: false,
    });
    onGranted(row, project);
    grants.push({ projectId: project.id, grantRevision: project.grantRevision });
  }
  return grants;
}

export function directoryTrail(path: string, home?: string) {
  const win = /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(path);
  const sep = win ? "\\" : "/";
  const withinHome = home && (path === home || path.startsWith(home + sep));
  const root = withinHome ? home : win ? (path.match(/^(?:[a-zA-Z]:\\|\\\\[^\\]+\\[^\\]+\\?)/)?.[0] ?? "") : "/";
  let prefix = root;
  const parts = [{ path: root, label: withinHome ? t("主目录", "Home") : root }];
  for (const label of path.slice(root.length).split(sep).filter(Boolean)) {
    prefix = prefix.endsWith(sep) ? prefix + label : prefix + sep + label;
    parts.push({ path: prefix, label });
  }
  return parts;
}
