import { useEffect, useMemo, useState, type ReactNode } from "react";
import { isAssistantDecisionItem, type AssistantItemView, type TicketCardView } from "@kulo/protocol";
import { useConversationFocus } from "../chat/use-conversation-focus";
import { AssistantChatMessages } from "./assistant-chat-messages";
import { visibleAssistantItems, type AssistantItemActionHandler } from "./assistant-rail-section";
import { useTaskClock } from "./quota-resume-popover";
import { conversationTaskOwner, isConversationUpdate, isTicketRunHealthStuck, taskNeedsAttention, visibleTaskCards } from "./task-model";
import { ConversationTaskMessage, type TaskMessageProps } from "./task-rail";

type Parameters = TaskMessageProps & {
  topicId?: string; main: boolean; reading: boolean; scope?: string;
  agentName: string; assistantItems: readonly AssistantItemView[]; tickets: readonly TicketCardView[];
  onAssistantItemAction: AssistantItemActionHandler; hours?: 1 | 3 | 6 | null;
};

export function conversationTickets(tickets: readonly TicketCardView[], topicId: string | undefined, now: number, hours: number | null = 3) {
  return visibleTaskCards(tickets, now, hours).filter(tk =>
    isConversationUpdate(tk) && (topicId === undefined || conversationTaskOwner(tk) === topicId));
}

export function useConversationUpdates(p: Parameters) {
  const now = useTaskClock(p.assistantItems.length > 0 || p.tickets.length > 0);
  const focused = useConversationFocus();
  const { topicId, main, reading, scope, agentName, assistantItems, tickets, hours, onAssistantItemAction, ...actions } = p;
  const items = useMemo(() => visibleAssistantItems(assistantItems, now), [assistantItems, now]);
  const visible = useMemo(() => conversationTickets(tickets, undefined, now, hours), [tickets, now, hours]);
  const owner = main ? "root" : topicId;
  const [seen, setSeen] = useState<{ scope?: string; at: number }>();
  const latest = items.reduce((ts, item) => Math.max(ts, item.updatedAt), 0);
  useEffect(() => {
    if (main && reading && focused && latest) setSeen({ scope, at: latest });
  }, [main, reading, focused, latest, scope]);
  const attention = visible.some(tk => conversationTaskOwner(tk) === "root" && (taskNeedsAttention(tk) || isTicketRunHealthStuck(tk))) || items.some(isAssistantDecisionItem);
  const unread = latest > (seen?.scope === scope ? seen?.at ?? 0 : 0);
  const assistantNotice = attention ? "attention" as const : unread ? "unread" as const : undefined;
  const updates: { at: number; node: ReactNode }[] = [];
  if (main) {
    for (const item of items) updates.push({
      at: item.updatedAt,
      node: <AssistantChatMessages key={`assistant-item:${item.id}`} now={now} agentName={agentName}
        assistantItems={[item]} connected={!!actions.connected} onAssistantItemAction={onAssistantItemAction} />,
    });
  }
  for (const ticket of visible) if (conversationTaskOwner(ticket) === owner) updates.push({
    at: ticket.updatedAt,
    node: <ConversationTaskMessage key={`ticket:${ticket.id}`} {...actions} ticket={ticket} now={now} />,
  });
  updates.sort((a, b) => a.at - b.at);
  return { updates, assistantNotice, activityTickets: visible };
}
