import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { TicketCardView } from "@kulo/protocol";
import { clampTicketCardReport } from "./report-overflow.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent, workerRelayKey } from "./scheduler-relay.js";
import { KuloStateDoc } from "./state.js";
import { ticketResultDelivery } from "./ticket-card-view.js";
import { isWorkerProjectGrantCurrent } from "./worker-project-scope.js";

export type PushAuthorization = () => Promise<boolean>;
export type BindTicketPush = (card: TicketCardView) => PushAuthorization;

export const ticketPushSummary = (c: Pick<TicketCardView, "resultDelivery" | "latestReport" | "waiting" | "userSummary">) =>
  c.resultDelivery === "submitted"
    ? c.latestReport?.question || c.latestReport?.summary
    : c.latestReport?.question || c.waiting?.detail || c.latestReport?.summary || c.userSummary;

// The public card carries a state change, never the receipt. Pin the first accepted run to this
// queued notification and re-read the authoritative ticket, recipient and grants on each attempt.
export function bindTicketPushAuthorization(harness: Pick<Harness, "commit">, redact: (s: string) => string): BindTicketPush {
  return (card) => {
    const { id, status, updatedAt, role, envId, projectId, originTopicId, resultDelivery, title } = card;
    const body = ticketPushSummary(card);
    let bound: string | undefined;
    return async () => {
      try {
        const current = await harness.commit(async (tx) => {
          const t = (await tx.doc(KuloStateDoc)).tickets[id];
          if (!t || t.id !== id || t.status !== status || t.updatedAt !== updatedAt || t.role !== role ||
              t.envId !== envId || t.projectId !== projectId || t.originTopicId !== originTopicId ||
              t.deliveryClaim === "claimed_inline" || t.deliveryClaim === "inline_waiting" ||
              t.schedule?.plan?.pauseReason || t.schedule?.plan?.cancelledAt || t.schedule?.plan?.stopRequestedAt ||
              ticketResultDelivery(t) !== resultDelivery || t.schedule?.deletedAt !== undefined ||
              (status === "waiting" && t.waiting?.reason !== "user") || t.recovery?.state === "recovering") return;
          const summary = ticketPushSummary({
            resultDelivery, latestReport: clampTicketCardReport(t.latestReport), waiting: t.waiting, userSummary: t.userSummary,
          });
          if (title !== redact(t.title) || body !== (summary && redact(summary))) return;
          if (resultDelivery !== undefined) {
            const r = t.finalRelay;
            if (!r || r.state !== "submitted" || !await isWorkerRelayCommitted(tx, id, r.key)) return;
            return r.taskId + ":" + r.key;
          }
          // An ordinary foreground request for user input can exist without a worker result.
          if (t.finalRelay || t.finalRelayPending) return;
          const allowed = t.originConversationId !== undefined
            ? await isWorkerRelayOriginCurrent(tx, t) : await isWorkerProjectGrantCurrent(tx, t);
          if (allowed) return workerRelayKey(t);
        }, BACKGROUND_CONTEXT);
        if (!current) return false;
        bound ??= current;
        return bound === current;
      } catch {
        console.warn("Ticket push authorization could not be verified.");
        return false;
      }
    };
  };
}
