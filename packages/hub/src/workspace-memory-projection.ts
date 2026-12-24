import { historyQuery } from "./history-relevance.js";
import { safePreference, sensitivePreference } from "./memory-preferences-safety.js";
import type { KuloDurableState as State } from "./state.js";
import { looksPrivate, relevantWork, workArea } from "./workspace-memory-language.js";
import { EVERY_MEMBER, workspaceMemoryReceipt, type WorkspaceMemoryEntry } from "./workspace-memory-state.js";

type Snapshot = Readonly<State> | undefined;
const MAX_LINES = 6, MAX_CHARS = 750;

function bounded<T>(items: T[], render: (item: T) => string) {
  const out: T[] = [];
  const seen = new Set<string>();
  let length = 0;
  for (const item of items) {
    const line = render(item);
    if (length + line.length + 1 > MAX_CHARS) continue;
    if (line && !seen.has(line)) {
      out.push(item);
      seen.add(line);
      length += line.length + 1;
    }
    if (out.length >= MAX_LINES) break;
  }
  return out;
}

function permitted(st: Snapshot, id: string) {
  if (!st || !id || id === EVERY_MEMBER) return false;
  if (id === "kulo") return true;
  const agent = st.workspaceAgents?.[id];
  const direct = agent && st.topics?.[agent.topicId];
  return agent?.id === id && direct && direct.deletedAt == null && !direct.archived
    && direct.collaboration?.kind === "direct" && direct.collaboration.members[0] === id;
}

export function readableWorkspaceEntry(st: Snapshot, id: string, item: WorkspaceMemoryEntry) {
  if (item.owner !== id && !(item.owner === EVERY_MEMBER && item.kind === "work")) return false;
  const tid = st?.conversationToTopic?.[String(item.source.cid)];
  const source = tid && st?.topics?.[tid];
  if (!source || source.deletedAt != null || source.conversationId !== item.source.cid) return false;
  const scope = source.collaboration;
  if (scope && scope.kind !== "direct" && !scope.members.includes(item.source.authorId)) return false;
  return item.kind === "private" || (!!workArea(item.text) && !looksPrivate(item.text));
}

const bullet = (item: WorkspaceMemoryEntry) => "- " + item.text;

export function applicableWorkspaceEntries(st: Snapshot, id: string, query: string, kind: "work" | "private") {
  const entries = st?.workspaceMemory?.entries;
  if (!entries?.length || !permitted(st, id)) return [];
  const q = query.slice(0, 1024).toLowerCase();
  const hints = historyQuery(q)?.groups ?? [];
  const ranking = [];
  for (const item of entries) {
    if (item.kind !== kind || !readableWorkspaceEntry(st, id, item)) continue;
    const text = item.text.toLowerCase();
    const area = workArea(text);
    const score = hints.reduce((n, words) => n + Number(words.some(word => text.includes(word))), 0);
    if (kind === "work") {
      if (!area || !relevantWork(area, q)) continue;
    } else if (!score && !/笔记|记住了什么|我的偏好|我的习惯|你记得我|what do you remember/i.test(q)) continue;
    ranking.push({ score, at: item.source.at, item });
  }
  return bounded(ranking.sort((a, b) => b.score - a.score || b.at - a.at).map(r => r.item), bullet);
}

/** Safe for delegated work. Neither a private source quote, manual MEMORY.md
 * nor details about who originally taught the habit are returned. */
export function workspaceWorkingMemory(st: Snapshot, id: string, query: string, enabled: boolean) {
  return enabled ? applicableWorkspaceEntries(st, id, query, "work").map(bullet).join("\n") : "";
}

export function workspacePrivateNotes(st: Snapshot, id: string, query: string) {
  return applicableWorkspaceEntries(st, id, query, "private").map(bullet).join("\n");
}

export function sharedWorkspacePreferences(st: Snapshot, query: string, root: boolean) {
  if (st?.workspaceMemory?.sharedNeedsReview) return;
  const manual = st?.workspacePreferences?.text;
  if (!manual) return;
  const lines = manual.split(/\r?\n/).map(s => s.trim()).filter(line => {
    if (!root && (looksPrivate(line) || sensitivePreference.test(line) || !safePreference(line, s => s))) return false;
    const area = workArea(line);
    return !area || relevantWork(area, query);
  });
  return bounded(lines, line => line).join("\n");
}

export function workspaceReceiptText(st: Snapshot, cid: number, author: string) {
  const receipt = workspaceMemoryReceipt(st, cid);
  if (!receipt || receipt.authorId !== author) return;
  const owner = receipt.owner === EVERY_MEMBER ? "all members" : st?.workspaceAgents?.[receipt.owner]?.name;
  if (!owner) return;
  const changes = receipt.changes.map(({ kind, action }) => ({ kind, action }));
  return "Committed for this user message. Acknowledge once. Do not dispatch or write global memory. " +
    JSON.stringify({ owner, changes });
}
