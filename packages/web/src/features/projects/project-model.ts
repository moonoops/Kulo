import type * as P from "@kulo/protocol";
import { orderDevices, watchDeviceIds } from "../../components/device-identity";
import { translate as t } from "../../kulo-i18n";
import { isTaskUnfinished } from "../tasks/task-model";

export const ALL_PROJECT_DEVICES = "*";
export type UpdateProjectCollection<T> = (next: T[] | ((previous: T[]) => T[])) => void;
export type ProjectNavigationRequest = { projectId: string; sequence: number };
export type ProjectDevice = { id: string; name: string; online: boolean; rootDir: string };

export const ordinaryTopics = (topics: readonly P.TopicSummary[]) => topics.filter((tp) => !tp.master && !tp.deletedAt && !tp.projectId);
export const unfinishedTicket = isTaskUnfinished;

export function projectTickets(projectId: string, topics: readonly P.TopicSummary[], tickets: readonly P.TicketCardView[]): P.TicketCardView[] {
  const topicIds = new Set(topics.filter((tp) => tp.projectId === projectId).map((tp) => tp.id));
  return tickets.filter((tk) => tk.projectId === projectId || topicIds.has(tk.originTopicId ?? "root"));
}

export function projectDevices(
  envs: readonly P.EnvNodeDescriptor[], projects: readonly P.ProjectView[],
  known: readonly Pick<P.InterconnectedDevice, "id" | "name" | "status" | "rootDir" | "deviceKind" | "info">[] = [], currentDeviceId?: string,
): ProjectDevice[] {
  const byId = new Map<string, ProjectDevice>();
  for (const p of projects) byId.set(p.deviceId, { id: p.deviceId, name: p.deviceName, online: p.availability === "ready", rootDir: "" });
  for (const d of known) byId.set(d.id, { id: d.id, name: d.name, online: d.status === "online", rootDir: d.rootDir });
  const pairedNames = new Map(known.map((d) => [d.id, d.name]));
  for (const e of envs) byId.set(e.id, { id: e.id, name: pairedNames.get(e.id) ?? e.name, online: e.online, rootDir: e.rootDir });
  for (const id of watchDeviceIds(known, envs)) byId.delete(id);
  return orderDevices([...byId.values()], { currentDeviceId });
}

export function initialProjectDevice(saved: string | null, currentDeviceId: string | undefined, currentDeviceKnown: boolean, devices: readonly ProjectDevice[]): string {
  if (saved === ALL_PROJECT_DEVICES || (saved && devices.some((d) => d.id === saved))) return saved;
  return currentDeviceKnown && devices.some((d) => d.id === currentDeviceId) ? currentDeviceId! : ALL_PROJECT_DEVICES;
}

export function projectDirectoryBasename(directory: string): string {
  if (!directory.trim() || /[\x00-\x1f\x7f]/.test(directory)) return "";
  if (/^\\\\[^\\/]+(?:[\\/]+[^\\/]+)?[\\/]*$/.test(directory) || /^[A-Za-z]:[\\/]*$/.test(directory)) return "";
  const candidate = (directory.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? "").trim();
  if (!candidate || candidate === "." || candidate === "..") return "";
  return candidate.length <= 120 ? candidate : candidate.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "").trim();
}

export function joinProjectDirectory(parent: string, name: string): string {
  const trimmed = name.trim();
  if (!trimmed || /[\\/\0]/.test(name) || trimmed === "." || trimmed === "..") throw new Error(t("请输入有效的目录名称", "Enter a valid directory name"));
  const win = /^[A-Za-z]:[\\/]|^\\\\/.test(parent);
  return `${(win ? parent.replace(/\//g, "\\") : parent).replace(/[\\/]+$/, "")}${win ? "\\" : "/"}${trimmed}`;
}
