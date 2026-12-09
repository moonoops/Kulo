import { AssistantEntry, UserEntry } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import type { KuloDurableState } from "./state.js";

const STATE_RANK: Record<NonNullable<P.SubagentRecord["state"]>, number> = {
  running: 0, queued: 1, waiting: 2, failed: 3, ready: 4, stopped: 5,
};

function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** Aggregate per-ticket subagent execution counts and revision hashes for board cards. */
export function aggregateTicketSubagentSummaries(
  st: Readonly<KuloDurableState> | undefined,
): Map<string, P.TicketSubagentSummary> {
  const grouped = new Map<string, P.SubagentRecord[]>();
  for (const sub of Object.values(st?.subagents ?? {})) {
    const list = grouped.get(sub.ticketId);
    if (list) list.push(sub);
    else grouped.set(sub.ticketId, [sub]);
  }
  const out = new Map<string, P.TicketSubagentSummary>();
  for (const [tid, list] of grouped) {
    const p = st?.tickets?.[tid], active = Boolean(p && (p.status === "running" || p.status === "pausing"));
    list.sort((a, b) => a.id.localeCompare(b.id));
    let running = 0;
    const parts = list.map((s) => {
      const ss = s.state ?? "ready";
      if (active && ss === "running") running++;
      return `${s.id}:${ss}:${s.runs}:${s.updatedAt}:${s.lastSummary?.length ?? 0}`;
    });
    out.set(tid, { running, total: list.length, revision: fnv1a32(`${active ? 1 : 0}|${parts.join("|")}`) });
  }
  return out;
}

/** Build redacted UI card views for persisted historical subagents of a ticket. */
export function buildTicketSubagentViews(
  st: Readonly<KuloDurableState> | undefined, tid: string, redact: (v: string) => string,
): P.SubagentCardView[] {
  return Object.values(st?.subagents ?? {})
    .filter((s) => s.ticketId === tid)
    .sort((a, b) => STATE_RANK[a.state ?? "ready"] - STATE_RANK[b.state ?? "ready"] || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .map((s) => {
      const raw = s.lastSummary?.trim(), lastSummary = raw && raw.length > 400 ? `${raw.slice(0, 399)}…` : raw || undefined;
      return redactCredentialData(compact({
        id: s.id, name: s.name, role: s.role, roleLabel: s.roleLabel, readOnly: s.readOnly,
        runs: s.runs, state: s.state ?? "ready", lastSummary, updatedAt: s.updatedAt,
      }) as P.SubagentCardView, redact);
    });
}

/** Stop any queued or waiting subagents belonging to a settled ticket. */
export function settlePendingSubagentsInTx(st: KuloDurableState, tid: string, now: number): void {
  for (const s of Object.values(st.subagents ?? {})) {
    if (s.ticketId === tid && (s.state === "queued" || s.state === "waiting")) {
      s.state = "stopped";
      s.updatedAt = now;
    }
  }
}

/** Prune oldest closed tickets' historical subagent records past the retention cap. */
export function pruneClosedSubagentsInTx(st: KuloDurableState, maxClosed = 512): void {
  const all = Object.values(st.subagents ?? {});
  if (all.length <= maxClosed) return;
  const byP = new Map<string, { sortAt: number; items: P.SubagentRecord[] }>();
  let total = 0;
  for (const s of all) {
    const p = st.tickets?.[s.ticketId];
    if (p && p.status !== "closed") continue;
    total++;
    const b = byP.get(s.ticketId) ?? { sortAt: p?.updatedAt ?? s.updatedAt, items: [] };
    b.sortAt = Math.max(b.sortAt, s.updatedAt);
    b.items.push(s);
    byP.set(s.ticketId, b);
  }
  if (total <= maxClosed) return;
  for (const b of [...byP.values()].sort((a, c) => a.sortAt - c.sortAt)) {
    if (total <= maxClosed) break;
    for (const s of b.items) {
      delete st.subagents?.[s.id];
      delete st.conversationToSubagent?.[String(s.conversationId)];
      total--;
    }
  }
}

/** Extract joined text blocks from the first matching assistant entry. */
export function extractAssistantText(entries: readonly unknown[], opts: { stopAtUser?: boolean; reverse?: boolean } = {}): string {
  const seq = opts.reverse ? [...entries].reverse() : entries;
  for (const e of seq) {
    if (opts.stopAtUser && UserEntry.is(e as never)) break;
    if (!AssistantEntry.is(e as never)) continue;
    const msg = (e as { model?: ReadonlyArray<{ role?: string; content?: unknown[] }> }).model?.[0];
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const texts = msg.content
      .filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
      .map((b) => b.text.trim()).filter(Boolean);
    if (texts.length) return texts.join("\n");
  }
  return "";
}

export const extractCurrentTurnAssistantText = (entries: readonly unknown[]): string =>
  extractAssistantText(entries, { stopAtUser: true });
