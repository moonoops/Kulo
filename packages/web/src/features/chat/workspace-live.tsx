import { useState } from "react";
import { Button } from "@heroui/react";
import type { ChatDisplayItem, LiveStreamState, WorkspaceLiveTurn } from "@kulo/protocol";
import { describeReplyFailure } from "../../kulo-error";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { sameResponseAuthor } from "./chat-bubble-layout";
import { messageReply, replyPreview } from "./message-actions";
import { ReplySourceAction } from "./reply-status";
import { sameSpeechSegment } from "./speech-segments";

export type WorkspaceControl = (action: "chat.abort" | "chat.retry", turnId: string) => Promise<void>;

/** Only a single foreground response has an unambiguous composer/shortcut target. */
export function singleWorkspaceReply(live: LiveStreamState) {
  const turns = live.workspaceTurns;
  const only = turns?.length === 1 ? turns[0] : undefined;
  return only?.busy && !only.waitingFor ? only : undefined;
}

export function sameWorkspaceReply(item: ChatDisplayItem, turn: WorkspaceLiveTurn) {
  if (item.role !== "assistant" || !sameResponseAuthor(item.author, turn.author)) return false;
  if (item.workspaceSourceMessageId && turn.sourceMessageId && item.workspaceSourceMessageId !== turn.sourceMessageId) return false;
  // A reply copied from a member session can have a new public response id.
  if (item.workspaceTurnId) return item.workspaceTurnId === turn.workspaceTurnId;
  return turn.responseId !== undefined && turn.responseId === item.responseId;
}

/** A final message may precede the live clear and may already be followed by a sibling or user. */
function hasCommittedReply(items: readonly ChatDisplayItem[], turn: WorkspaceLiveTurn) {
  if (turn.retrying || turn.activeTools.length) return false;
  return items.some(item => sameWorkspaceReply(item, turn) && sameSpeechSegment(item.speech, turn.speech) &&
    (item.text.trim() || item.parts?.length || item.attachments?.length) &&
    (item.workspaceTurnId || (turn.streamingText ? item.text.endsWith(turn.streamingText) : !item.toolCalls?.length)));
}

export function workspaceReplySource(message?: ChatDisplayItem) {
  if (message?.role !== "user") return;
  return messageReply(message, message.text.trim() || message.attachments?.[0]?.name || "");
}

// Only reference another user message when an intervening question could make
// attribution ambiguous. Never copy a quote into the saved transcript.
export function workspaceSources<T extends ChatDisplayItem>(items: readonly T[]) {
  const users = new Map<number, ChatDisplayItem>();
  const quoted = new Map<number, T>();
  let latest: number | undefined;
  for (const item of items) {
    if (item.role === "user") {
      users.set(item.id, item);
      latest = item.id;
    } else if (item.role === "assistant" && !item.replyTo && item.workspaceSourceMessageId && item.workspaceSourceMessageId !== latest) {
      const origin = workspaceReplySource(users.get(item.workspaceSourceMessageId));
      if (origin) quoted.set(item.id, { ...item, replyTo: origin });
    }
  }
  return { users, quoted, latest };
}

export const workspaceSourceId = (turn: WorkspaceLiveTurn) => turn.sourceMessageId ?? turn.runFailure?.sourceMessageId;

export function workspaceRows(items: readonly ChatDisplayItem[], turns: readonly WorkspaceLiveTurn[], users: ReadonlyMap<number, ChatDisplayItem>) {
  const streams: WorkspaceLiveTurn[] = [], unplaced: WorkspaceLiveTurn[] = [];
  const bySource = new Map<number, WorkspaceLiveTurn[]>();
  for (const turn of turns) {
    if (turn.waitingFor || !turn.busy) {
      if (!turn.waitingFor && !turn.runFailure && !turn.queuedCount) continue;
      const id = workspaceSourceId(turn);
      if (id && users.has(id)) {
        const list = bySource.get(id) ?? [];
        list.push(turn);
        bySource.set(id, list);
      } else unplaced.push(turn);
    } else if (!hasCommittedReply(items, turn)) streams.push(turn);
  }
  return { streams, bySource, unplaced };
}

interface WorkspaceActionProps {
  turn: WorkspaceLiveTurn;
  source?: ChatDisplayItem;
  connected: boolean;
  control?: WorkspaceControl;
}

export function WorkspaceTurnButton({ turn, connected, control, source }: WorkspaceActionProps) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  if (!control) return null;
  const retry = !turn.busy && !!turn.runFailure;
  const action = retry ? "chat.retry" : "chat.abort";
  const waiting = !!turn.waitingFor;
  const name = turn.author.name;
  const original = workspaceReplySource(source);
  const context = original ? " · " + replyPreview(original).slice(0, 48) : "";
  const title = retry ? t(`重试 ${name} 的回复`, `Retry ${name}'s response`)
    : waiting ? t(`取消 ${name} 的等待`, `Cancel ${name}'s wait`) : t(`停止 ${name} 的回复`, `Stop ${name}'s response`);
  const run = async () => {
    if (pending || !connected) return;
    setPending(true);
    setError("");
    try { await control(action, turn.workspaceTurnId); }
    catch (err) { setError(err instanceof Error ? err.message : t("操作失败，请重试。", "Could not update this response.")); }
    finally { setPending(false); }
  };
  return (
    <div className="kulo-message-actions min-w-0 max-w-full">
      <Button type="button" size="sm" variant="ghost" className="kulo-message-action"
        aria-label={title + context} isDisabled={!connected || pending} isPending={pending} onPress={() => void run()}>
        <KuloIcon name={retry ? "refresh" : "stop"} size={12} />
        {retry ? t("重试", "Retry") : waiting ? t("取消等待", "Cancel wait") : t("停止", "Stop")}
      </Button>
      {error && <span role="alert" className="max-w-full text-xs break-words text-danger">{error}</span>}
    </div>
  );
}

export function WorkspaceTurnStatus(p: WorkspaceActionProps & { onNavigateReply: (id: number) => void }) {
  const { t } = useI18n();
  const { turn } = p;
  const error = !turn.busy && turn.runFailure ? describeReplyFailure(turn.runFailure) : undefined;
  if (error?.isUserAbort) return null;
  const label = error?.title || turn.waitingFor || t("待开始", "Queued");
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 text-xs" data-workspace-turn={turn.workspaceTurnId}>
      <span role={error ? "alert" : "status"} className={error ? "min-w-0 break-words text-danger" : "min-w-0 break-words text-muted"}>
        {turn.author.name} {label}
      </span>
      {!p.source && <ReplySourceAction sourceMessageId={workspaceSourceId(turn)} onNavigateReply={p.onNavigateReply} />}
      {(error?.retryable || turn.waitingFor) && <WorkspaceTurnButton {...p} />}
    </div>
  );
}
