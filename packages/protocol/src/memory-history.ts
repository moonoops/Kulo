/** The assistant receives an opaque reference, never an address for arbitrary source reads. */
export type MemoryHistoryScope = "personal" | "conversation" | "project";

/** Accept only the opaque id or an exact form of the local citation emitted by history search. */
export function parseHistoryCitationRef(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  return /^(?:#?kulo-source-)?([0-9a-f]{40})$/.exec(value)?.[1]
    ?? /^\[查看原话\]\(#kulo-source-([0-9a-f]{40})\)$/.exec(value)?.[1];
}
export interface MemoryHistoryTopic {
  topicId: string; title: string; archived: boolean; included: boolean;
  projectId?: string; projectName?: string;
}
export interface MemoryHistoryOptions {
  revision: string; topics: MemoryHistoryTopic[]; prompt: boolean;
  pending: boolean; cleaning: boolean; error?: boolean; enabled: boolean;
}
export interface MemoryHistorySelection {
  revision: string; action: "select" | "skip"; topicIds: string[];
}
export interface MemoryHistorySearch {
  query: string; scope?: MemoryHistoryScope; role?: "user" | "assistant"; limit?: number; cursor?: string;
  mode?: "phrase" | "keywords"; sort?: "relevance" | "chronological"; after?: number; before?: number;
}
export interface MemoryHistoryNeighborSnippet {
  role: "user" | "assistant"; date: string; text: string;
}
export interface MemoryHistoryMatch {
  ref: string; role: "user" | "assistant"; createdAt: number; date: string;
  offset: number; totalLength: number; excerpt: string; citation: string;
  /** Only after authorization. The owner UI resolves navigation ids separately. */
  source?: { kind: "direct" | "topic" | "item"; title: string; author?: string };
  prevContext?: MemoryHistoryNeighborSnippet;
  nextContext?: MemoryHistoryNeighborSnippet;
}
export interface MemoryHistoryResult {
  matches: MemoryHistoryMatch[]; nextCursor?: string;
  coverage: { scope: MemoryHistoryScope; indexed: number; eligible: number; pending: boolean; excluded: number };
  hint: string;
}
export interface MemoryHistoryRead {
  ref: string; offset?: number; limit?: number;
}
export interface MemoryHistoryPage extends Omit<MemoryHistoryMatch, "excerpt"> {
  text: string; nextOffset?: number;
}
/** Navigation coordinates are only returned to the owner's UI after a fresh permission check. */
export interface MemoryHistoryOriginal extends MemoryHistoryPage {
  topicId: string; topicTitle: string; messageId: number; archived: boolean;
}
