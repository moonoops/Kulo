import { useEffect, useState } from "react";
import type { TicketCardView, TicketRecord } from "@kulo/protocol";
import type { TicketDetailSnapshot, useKuloHubConnection } from "../../kulo-api";

type Hub = Pick<ReturnType<typeof useKuloHubConnection>,
  "deliveryScope" | "connected" | "subscriptionsReady" | "ticketsLoaded" | "tickets" | "readChatRoutes"
  | "inspectedTicket" | "inspectError" | "clearInspectError" | "setInspectedTicket" | "sendWs">;
type Review = TicketCardView["resultReview"];
type Selection = { id: string; scope?: string; key?: string; failed?: boolean; denied?: "stopped" | "unavailable" };
export type TaskReviewView =
  | { state: "loading" | "offline" | "changed" | "unavailable" | "stopped" }
  | { state: "error"; message?: string }
  | { state: "read"; ticket: TicketRecord };

const keyOf = (review: Review) => review && (review.state === "read" || review.state === "unread") && typeof review.key === "string" ? review.key : undefined;

// A board update may remove access while an older inspect response is still in
// flight. Never substitute a cached ticket, or fetch a new result on its behalf.
export function reviewView(
  ready: boolean, scope: string | undefined, card: TicketCardView | undefined, selected: Selection | undefined,
  detail: TicketDetailSnapshot | undefined, error: boolean,
): TaskReviewView | undefined {
  const current = card?.resultReview, received = detail?.resultReview;
  if (!selected && !current && !received) return;
  if (!ready) return { state: "offline" };
  if (current?.state === "stopped" || card?.status === "stopped") return { state: "stopped" };
  const key = keyOf(current);
  if (!key || !scope || !card) return { state: "unavailable" };
  if (!selected || selected.scope !== scope || selected.id !== card.id || selected.key !== key) return { state: "changed" };
  if (selected.denied) return { state: selected.denied };
  if (error || selected.failed) return { state: "error" };
  if (!detail) return { state: "loading" };
  if (received?.state === "stopped") return { state: "stopped" };
  if (received?.state !== "read" || received.key !== key || detail.ticket.id !== card.id || !detail.ticket.latestReport) return { state: "unavailable" };
  if (current?.state !== "read") return { state: "loading" };
  return { state: "read", ticket: detail.ticket };
}

export function useTicketReview(hub: Hub, id: string | undefined, card?: TicketCardView) {
  const [selection, setSelection] = useState<Selection>();
  const selected = id && selection?.id === id ? selection : undefined;
  const ready = hub.connected && hub.subscriptionsReady && hub.ticketsLoaded;
  const detail = id && hub.inspectedTicket?.ticket.id === id ? hub.inspectedTicket : undefined;
  const view = id ? reviewView(ready, hub.deliveryScope, card, selected, detail, hub.inspectError?.ticketId === id) : undefined;
  const status = view?.state;
  useEffect(() => {
    if (!selected) {
      if (selection) setSelection(undefined);
      return;
    }
    if (status === "loading") {
      const timer = setTimeout(() => setSelection((cur) => cur === selected ? { ...cur, failed: true } : cur), 15_000);
      return () => clearTimeout(timer);
    }
    if (status !== "offline" && status !== "unavailable" && status !== "stopped" && status !== "changed") return;
    if (status === "offline" || status === "changed") {
      if (selected.key) setSelection({ id: selected.id });
    } else if (!selected.denied) setSelection({ ...selected, denied: status });
    if (detail) hub.setInspectedTicket(null);
  }, [selection, selected, status, detail, hub.setInspectedTicket]);

  // Called only for a user gesture, never by subscription or reconnect effects.
  const open = (ticketId: string) => {
    const expected = hub.tickets.find((tk) => tk.id === ticketId)?.resultReview;
    const latest = hub.readChatRoutes();
    const current = latest.tickets.find((tk) => tk.id === ticketId)?.resultReview;
    if (!expected && !current && !(ticketId === id && view)) return false;
    hub.clearInspectError();
    hub.setInspectedTicket(null);
    const key = keyOf(expected);
    if (!key || key !== keyOf(current) || !ready || !latest.connected || !latest.subscriptionsReady || !latest.ticketsLoaded
      || !hub.deliveryScope || hub.deliveryScope !== latest.deliveryScope) {
      setSelection({ id: ticketId });
      return true;
    }
    const sent = hub.sendWs({ type: "ticket.inspect", ticketId, reviewKey: key, requestId: `review:${ticketId}:${Date.now()}` });
    setSelection({ id: ticketId, scope: hub.deliveryScope, key, failed: !sent });
    return true;
  };
  return { view, open };
}
