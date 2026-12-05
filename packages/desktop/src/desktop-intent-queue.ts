import { isDesktopAppCommand, type DesktopAppCommand } from "./desktop-menu.js";

const VALID_TOPIC_ID = /^[a-zA-Z0-9_-]{1,120}$/;

export type DesktopBootIntent =
  | { type: "notification-open"; topicId: string }
  | { type: "command"; command: DesktopAppCommand };

export interface DesktopIntentQueue {
  enqueue(intent: DesktopBootIntent): boolean;
  peek(): DesktopBootIntent | undefined;
  hasPending(): boolean;
  flush(deliver: (intent: DesktopBootIntent) => void): boolean;
  clear(): void;
}

function cloneIntent(intent: DesktopBootIntent): DesktopBootIntent {
  return intent.type === "notification-open"
    ? { type: "notification-open", topicId: intent.topicId }
    : { type: "command", command: intent.command };
}

function normalizeDesktopBootIntent(intent: DesktopBootIntent): DesktopBootIntent | undefined {
  if (intent.type === "notification-open") {
    const topicId = typeof intent.topicId === "string" ? intent.topicId.trim() : "";
    return VALID_TOPIC_ID.test(topicId) ? { type: "notification-open", topicId } : undefined;
  }
  if (intent.type === "command") {
    return isDesktopAppCommand(intent.command) ? { type: "command", command: intent.command } : undefined;
  }
  return undefined;
}

export function createDesktopIntentQueue(): DesktopIntentQueue {
  let pending: DesktopBootIntent | undefined;

  return {
    enqueue(intent: DesktopBootIntent): boolean {
      const normalized = normalizeDesktopBootIntent(intent);
      if (!normalized) return false;
      pending = normalized;
      return true;
    },
    peek(): DesktopBootIntent | undefined {
      return pending ? cloneIntent(pending) : undefined;
    },
    hasPending(): boolean {
      return pending !== undefined;
    },
    flush(deliver: (intent: DesktopBootIntent) => void): boolean {
      const next = pending;
      if (!next) return false;
      pending = undefined;
      deliver(cloneIntent(next));
      return true;
    },
    clear(): void {
      pending = undefined;
    },
  };
}
