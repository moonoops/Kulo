import type * as P from "@kulo/protocol";
import { orderDevices, watchDeviceIds } from "../../components/device-identity";
import { isTaskUnfinished } from "../tasks/task-model";
import type { TopicPatch, TopicRowActivity } from "../topics/topic-row";

export type UpdateProjectCollection<T> = (next: T[] | ((previous: T[]) => T[])) => void;
export type ProjectDevice = { id: string; name: string; online: boolean; rootDir: string };
export type DeviceView = P.DeviceInterconnectionView & { currentDeviceKnown?: boolean };
export interface SidebarSharedProps {
  projects: P.ProjectView[]; topics: P.TopicSummary[]; tickets: P.TicketCardView[];
  topicActivity?: Record<string, TopicRowActivity>; envs: P.EnvNodeDescriptor[];
  connected: boolean; activeTopicId: string; projectedTicketId?: string;
  onSelectTopic: (topicId: string) => void;
  onPatchTopic: (topicId: string, patch: TopicPatch) => Promise<void>;
  onProjectsChange: UpdateProjectCollection<P.ProjectView>;
  onTopicsChange: UpdateProjectCollection<P.TopicSummary>;
}

export const knownDeviceId = (v?: DeviceView | null, cur?: string) => cur ?? (v?.currentDeviceKnown === true ? v.currentDeviceId : undefined);
export const unfinishedTicket = isTaskUnfinished;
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
export function projectDirectoryBasename(dir: string) {
  if (!dir.trim() || /[\x00-\x1f\x7f]/.test(dir) || /^\\\\[^\\/]+(?:[\\/]+[^\\/]+)?[\\/]*$|^[A-Za-z]:[\\/]*$/.test(dir)) return "";
  const b = (dir.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? "").trim();
  return !b || b === "." || b === ".." ? "" : b.length <= 120 ? b : b.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "").trim();
}
