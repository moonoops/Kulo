import type { ConversationId, EntryId, TaskId, Tx } from "@earendil-works/pi-durable";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { isRealUserEntry } from "./builtin-memory-entries.js";
import { isRecord } from "./core/validation.js";
import { CoordinatorEventEntry, isAutomaticSystemInputEntry } from "./state.js";

/** Bind the originating user turn to the invoking tool task, even when a
 * later message has arrived. System wakes and completed turns cannot confer it. */
export async function specialistSource(
  tx: Tx, conversationId: ConversationId, taskId: TaskId,
): Promise<number | undefined> {
  let task = taskId, assistant: EntryId | undefined;
  for (let i = 0; i < 16; i++) {
    const input = (await tx.task(task))?.input;
    if (!isRecord(input)) return;
    if (input.kind === "model" && typeof input.assistant === "number") {
      assistant = input.assistant as EntryId;
      break;
    }
    if (input.kind !== "nested" || typeof input.parent !== "number") return;
    task = input.parent as TaskId;
  }
  if (!assistant) return;
  const page = await tx.scanEntries({ conversationId, order: "descending", maxEntryId: assistant }, 80);
  if (page.items[0]?.id !== assistant) return;
  for (const item of page.items) {
    if (item.conversationId !== conversationId || isNonToolCallAssistantEntry(item) ||
      CoordinatorEventEntry.is(item) || isAutomaticSystemInputEntry(item)) return;
    if (isRealUserEntry(item)) return Number(item.id);
  }
}
