import { useState } from "react";
import { toast } from "@heroui/react";
import { useI18n } from "../../kulo-i18n";
import { readStorage } from "./use-topic-activity";

export interface SidebarEntry {
  id: string;
  parentId?: string;
  pinned?: boolean;
}

export function applySidebarOrder<T extends { id: string }>(rows: T[], order: readonly string[], newFirst = false): T[] {
  if (!order.length) return rows;
  const rank = new Map(order.map((id, index) => [id, index]));
  const fallback = newFirst ? -1 : order.length;
  return [...rows].sort((a, b) => (rank.get(a.id) ?? fallback) - (rank.get(b.id) ?? fallback));
}

const group = (row: SidebarEntry) => `${row.pinned ? 1 : 0}:${row.parentId ?? ""}`;

// React Aria can describe the same gap as "after" one row or "before" the next.
// A top-level gap follows the whole expanded topic, including its last item.
export function sidebarDropSlots(rows: readonly SidebarEntry[]) {
  const indices = new Map(rows.map((row, i) => [row.id, i]));
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(group(row), (counts.get(group(row)) ?? 0) + 1);
  const canMove = (row: SidebarEntry) => (counts.get(group(row)) ?? 0) > 1;
  function gapFor(sourceId: string, targetId: string, position: "before" | "after" | "on") {
    const source = rows[indices.get(sourceId) ?? -1];
    const target = indices.get(targetId);
    if (!source || !canMove(source) || target === undefined || position === "on") return;
    const gap = position === "before" ? target : target + 1;
    const next = rows[gap];
    let prev: SidebarEntry | undefined = rows[gap - 1];
    if (!source.parentId) {
      if (next?.parentId) return;
      if (prev?.parentId) prev = rows[indices.get(prev.parentId) ?? -1];
    }
    if ((next && group(source) === group(next)) || (prev && group(source) === group(prev))) return gap;
  }
  return { canMove, gapFor };
}

export function moveSidebarEntry(rows: readonly SidebarEntry[], sourceId: string, gap: number) {
  const source = rows.find(row => row.id === sourceId);
  if (!source) return;
  const isSibling = (row: SidebarEntry) => group(row) === group(source);
  const siblings = rows.filter(isSibling);
  const before = rows.slice(0, gap).filter(row => isSibling(row) && row !== source);
  if (siblings[before.length] === source) return;
  const ids = siblings.filter(row => row !== source).map(row => row.id);
  ids.splice(before.length, 0, sourceId);
  return ids;
}

function loadOrder(key: string) {
  const ids = readStorage(key);
  return { key, ids: Array.isArray(ids) && ids.every(id => typeof id === "string") ? ids : [] };
}

export function useSidebarOrder(kind: "agents" | "topics", scope?: string) {
  const { t } = useI18n();
  const key = `kulo:sidebar-order:${kind}:${scope ?? ""}`;
  const [saved, setSaved] = useState(() => loadOrder(key));
  if (saved.key !== key) setSaved(loadOrder(key));

  function save(siblings: string[]) {
    // Only replace the moved group. Other groups may be collapsed or temporarily hidden.
    const ids = [...new Set([...siblings, ...saved.ids])];
    setSaved({ key, ids });
    try {
      localStorage.setItem(key, JSON.stringify(ids));
    } catch {
      toast.warning(t("无法保存侧栏顺序，刷新后将恢复。", "Could not save sidebar order. Changes will reset on reload."));
    }
  }
  return { ids: saved.ids, save };
}
