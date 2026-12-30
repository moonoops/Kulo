import { useLayoutEffect, useRef } from "react";
import type { ChatDisplayItem, LiveStreamState } from "@kulo/protocol";
import { sameResponseAuthor } from "./chat-bubble-layout";
import { createReplyAvatarMotion, type ReplyAvatarMotion } from "./reply-avatar-motion";
import { sameSpeechSegment } from "./speech-segments";

export type ReplyReveal = { width: number; height: number; started: number };
type Frame = {
  topic: string; last?: ChatDisplayItem; live?: LiveStreamState;
  wait?: { width: number; height: number }; reveal?: ReplyReveal;
  consumed?: LiveStreamState;
  avatar?: ReplyAvatarMotion;
  finishedAvatar?: { motion: ReplyAvatarMotion; from: "thinking" | "speaking" };
};

function sameReply(prev: LiveStreamState, next: Pick<LiveStreamState, "responseId" | "author" | "speech">) {
  return (prev.responseId === undefined || next.responseId === undefined || prev.responseId === next.responseId)
    && sameResponseAuthor(prev.author, next.author)
    && (sameSpeechSegment(prev.speech, next.speech) || (!prev.speech && !prev.streamingText));
}

function unchanged(prev: LiveStreamState | undefined, live: LiveStreamState) {
  return prev && prev.responseId === live.responseId && prev.workspaceTurnId === live.workspaceTurnId
    && sameResponseAuthor(prev.author, live.author) && sameSpeechSegment(prev.speech, live.speech)
    && (prev.streamingText ?? "") === (live.streamingText ?? "")
    && (prev.streamingThinking ?? "") === (live.streamingThinking ?? "")
    && !prev.retrying && !prev.activeTools.length;
}

/** A message snapshot can arrive before its corresponding live stream has cleared. */
export function useReplyMotion(topic: string, last: ChatDisplayItem | undefined, live: LiveStreamState | undefined,
  { echo = last, followAvatar }: { echo?: ChatDisplayItem; followAvatar: boolean }) {
  const waitRef = useRef<HTMLDivElement>(null);
  const previous = useRef<Frame | undefined>(undefined);
  const prev = previous.current?.topic === topic ? previous.current : undefined;
  const from = prev?.live;
  const updated = last?.role === "assistant" && last.text.trim() &&
    (prev?.last?.id !== last.id || prev.last.text !== last.text);
  const committed = Boolean(updated && from && sameReply(from, last) && (!from.streamingText ||
    last.text.includes(from.streamingText) || (from.responseId !== undefined && from.responseId === last.responseId)));
  const consumed = committed ? from : prev?.last?.id === last?.id ? prev?.consumed : undefined;
  // An interruption notice can arrive in the same window as the published segment.
  // Match that segment by identity without moving the live row above the notice.
  const echoed = live?.streamingText && echo?.role === "assistant" && sameReply(live, echo)
    && (committed || live.responseId !== undefined && live.responseId === echo.responseId)
    && (echo.text === live.streamingText || echo.text.endsWith("\n\n" + live.streamingText));
  const stale = live && !live.retrying && !live.activeTools.length && (echoed || unchanged(consumed, live));
  const visible = stale ? undefined : live;
  const continuing = visible && from && sameReply(from, visible)
    && (!from.workspaceTurnId || from.workspaceTurnId === visible.workspaceTurnId);
  const start = () => prev?.wait && { ...prev.wait, started: performance.now() };
  const streamReveal = continuing && visible?.streamingText ? prev?.reveal ?? start() : undefined;
  const finalReveal = committed ? prev?.reveal ?? start() : undefined;
  const avatar = followAvatar && visible ? (continuing && prev?.avatar) || createReplyAvatarMotion() : undefined;
  const finishedAvatar: Frame["finishedAvatar"] = !followAvatar ? undefined : committed && prev?.avatar
    ? { motion: prev.avatar, from: from?.streamingText ? "speaking" : "thinking" }
    : last?.id === prev?.last?.id ? prev?.finishedAvatar : undefined;

  useLayoutEffect(() => {
    const node = waitRef.current;
    previous.current = {
      topic, last, live: visible, reveal: streamReveal, consumed: stale ? live : undefined, avatar, finishedAvatar,
      wait: node ? { width: node.offsetWidth, height: node.offsetHeight } : undefined,
    };
  });
  return { waitRef, visible, streamReveal, finalReveal, committed, avatar, finishedAvatar };
}

/** Reveal the final layout without re-wrapping text or starting over on stream commit. */
export function revealReply(node: HTMLElement, from: ReplyReveal, reduced: boolean) {
  const duration = reduced ? 150 : 240;
  const elapsed = Math.max(0, performance.now() - from.started);
  if (elapsed >= duration) return;
  const bubble = node.querySelector<HTMLElement>(".kulo-assistant-bubble");
  const text = bubble?.querySelector(".kulo-chat-markdown") ?? node;
  const opts = { delay: -elapsed, duration, easing: "cubic-bezier(.2,.75,.25,1)" };
  const fade = text.animate([{ opacity: .18 }, { opacity: 1 }], opts);
  const expand = !reduced && bubble ? bubble.animate([
    { clipPath: `inset(0 max(0px, 100% - ${from.width}px) max(0px, 100% - ${from.height}px) -8px round 15px 15px 15px 2px)` },
    { clipPath: "inset(0 0 0 -8px round 15px 15px 15px 2px)" },
  ], opts) : undefined;
  return () => { fade.cancel(); expand?.cancel(); };
}
