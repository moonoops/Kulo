import type * as P from "@kulo/protocol";
import { orderDevices, watchDeviceIds } from "../../components/device-identity";
import { translate as t } from "../../kulo-i18n";
import { isTaskUnfinished } from "../tasks/task-model";
import type { TopicPatch, TopicRowActivity } from "../topics/topic-row";

export const ALL_PROJECT_DEVICES = "*";
export type UpdateProjectCollection<T> = (next: T[] | ((previous: T[]) => T[])) => void;
export type ProjectNavigationRequest = { projectId: string; sequence: number };
export type ProjectDevice = { id: string; name: string; online: boolean; rootDir: string };
export type DeviceView = P.DeviceInterconnectionView & { currentDeviceKnown?: boolean };
export interface SidebarSharedProps {
  projects: P.ProjectView[]; topics: P.TopicSummary[]; tickets: P.TicketCardView[];
  topicActivity?: Record<string, TopicRowActivity>; envs: P.EnvNodeDescriptor[];
  connected: boolean; activeTopicId: string; projectedTicketId?: string;
  projectNavigation?: ProjectNavigationRequest; onProjectNavigationHandled?: () => void;
  onCreateTopic: (projectId?: string) => Promise<void>; onSelectTopic: (topicId: string) => void;
  onPatchTopic: (topicId: string, patch: TopicPatch) => Promise<void>;
  onProjectsChange: UpdateProjectCollection<P.ProjectView>;
  onTopicsChange: UpdateProjectCollection<P.TopicSummary>;
}

export const knownDeviceId = (v?: DeviceView | null, cur?: string) => cur ?? (v?.currentDeviceKnown === true ? v.currentDeviceId : undefined);
export const ordinaryTopics = (tps: readonly P.TopicSummary[]) => tps.filter((x) => !x.master && !x.deletedAt && !x.projectId);
export const unfinishedTicket = isTaskUnfinished;
export function projectTickets(projectId: string, topics: readonly P.TopicSummary[], tickets: readonly P.TicketCardView[]) {
  const ids = new Set(topics.filter((x) => x.projectId === projectId).map((x) => x.id));
  return tickets.filter((tk) => tk.projectId === projectId || ids.has(tk.originTopicId ?? "root"));
}
type KnownDev = Pick<P.InterconnectedDevice, "id" | "name" | "status" | "rootDir" | "deviceKind" | "info">;
export function projectDevices(envs: readonly P.EnvNodeDescriptor[], projects: readonly P.ProjectView[], known: readonly KnownDev[] = [], currentDeviceId?: string): ProjectDevice[] {
  const m = new Map<string, ProjectDevice>(
    projects.filter((p) => p.dataPolicy === undefined).map((p) => [p.deviceId, { id: p.deviceId, name: p.deviceName, online: p.availability === "ready", rootDir: "" }]),
  );
  const nm = new Map(known.map((d) => [d.id, d.name]));
  for (const d of known) m.set(d.id, { id: d.id, name: d.name, online: d.status === "online", rootDir: d.rootDir });
  for (const e of envs) m.set(e.id, { id: e.id, name: nm.get(e.id) ?? e.name, online: e.online, rootDir: e.rootDir });
  for (const id of watchDeviceIds(known, envs)) m.delete(id);
  return orderDevices([...m.values()], { currentDeviceId });
}
export function initialProjectDevice(saved: string | null, curId: string | undefined, known: boolean, devs: readonly ProjectDevice[]) {
  const has = (id?: string | null) => !!id && devs.some((d) => d.id === id);
  return saved === ALL_PROJECT_DEVICES || has(saved) ? saved! : known && has(curId) ? curId! : ALL_PROJECT_DEVICES;
}
export function projectDirectoryBasename(dir: string) {
  if (!dir.trim() || /[\x00-\x1f\x7f]/.test(dir) || /^\\\\[^\\/]+(?:[\\/]+[^\\/]+)?[\\/]*$|^[A-Za-z]:[\\/]*$/.test(dir)) return "";
  const b = (dir.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? "").trim();
  return !b || b === "." || b === ".." ? "" : b.length <= 120 ? b : b.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "").trim();
}
export function joinProjectDirectory(parent: string, name: string) {
  const s = name.trim();
  if (!s || /[\\/\0]/.test(name) || s === "." || s === "..") throw new Error(t("请输入有效的目录名称", "Enter a valid directory name"));
  const win = /^[A-Za-z]:[\\/]|^\\\\/.test(parent);
  return `${(win ? parent.replace(/\//g, "\\") : parent).replace(/[\\/]+$/, "")}${win ? "\\" : "/"}${s}`;
}
