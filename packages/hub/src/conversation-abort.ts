import { BACKGROUND_CONTEXT as BG, withAbortSignal, type Context as Ctx } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type Conversation, type Harness } from "@earendil-works/pi-durable";

const ROOT = +ROOT_CONVERSATION_ID;
export const MEMORY_SERVICE_OPERATION_TASK_KIND = "kulo.memory-service-operation";
export const EXTENSION_OPERATION_TASK_KIND = "kulo.extension-operation";
export const PROTECTED_ROOT_SYSTEM_TASK_KINDS: ReadonlySet<string> = new Set([MEMORY_SERVICE_OPERATION_TASK_KIND, EXTENSION_OPERATION_TASK_KIND]);

export async function abortConversationSafely(h: Harness, conv: Conversation, x: Ctx = BG) {
  if (+conv.id !== ROOT) {
    await conv.abort(x, { background: true });
    return;
  }
  await conv.abort(x);
  const waits: Promise<unknown>[] = [];
  const warn = (m: string, r: { kind: string; id: unknown }, e: unknown) => console.warn(`[KuloConversationAbort] ${m}`, r.kind, +r.id!, e);
  for (const { record: r } of (await h.inspect(x)).tasks) {
    if (+r.conversationId !== ROOT || PROTECTED_ROOT_SYSTEM_TASK_KINDS.has(r.kind)) continue;
    try {
      if ((await h.abortTask(r.id, x)) === "marked") {
        waits.push(h.waitForTask(r.id, withAbortSignal(AbortSignal.timeout(5_000), x)).catch((e) => warn("Timed out or failed waiting for aborted task", r, e)));
      }
    } catch (e) { warn("Failed to abort chat task on root anchor", r, e); }
  }
  if (!waits.length) return;
  h.resume();
  await Promise.allSettled(waits);
}
