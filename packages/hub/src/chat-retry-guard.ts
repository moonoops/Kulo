import type * as D from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { isRealUserEntry } from "./builtin-memory-entries.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord } from "./core/validation.js";
import { sameDeliveryValue } from "./delivery-receipts.js";
import { KuloProjectsDoc } from "./projects.js";
import type { KuloDurableState } from "./state.js";
import { assertAssistantAllowed, assistantConflict, resolveConversationAssistant } from "./topic-assistant.js";
import { workspaceAtEffort, type workspaceRoute } from "./workspace-routing.js";
import { workspaceDirectories } from "./workspace-rules.js";

export async function assertRetryGrant(
  tx: D.Tx, st: KuloDurableState, t: P.TopicSummary, route: () => ReturnType<typeof workspaceRoute>,
  validate: (assistant: P.TopicAssistant, member: string) => Promise<boolean>,
) {
  const cid = t.conversationId;
  const current = await chatProjectScope(tx, t);
  if (t.collaboration) {
    if (t.collaboration.directories?.length) workspaceDirectories(t.collaboration.directories, await tx.doc(KuloProjectsDoc));
    const active = st.workspaceReplies?.[String(cid)];
    // Legacy root turns can predate the first direct-chat effort edit.
    const author = active?.author ?? (t.id === "root" && t.collaboration.kind === "direct" ? { id: "kulo" } : undefined);
    const current = route()?.members.find(m => m.id === author?.id);
    if (!author || !current || !t.assistant || (active && active.revision !== (t.assistantRevision ?? 0))) throw assistantConflict();
    const agent = workspaceAtEffort(current, { ...author, thinkingLevel: t.assistant.thinkingLevel });
    if (!sameDeliveryValue(t.assistant, agent.assistant)) throw assistantConflict();
    await validate(agent.assistant, agent.id);
  } else assertAssistantAllowed(await resolveConversationAssistant(tx, cid));
  for (let cursor: D.Cursor | undefined; ; ) {
    const page = await tx.scanEntries({ conversationId: cid as D.ConversationId, order: "descending" }, 32, cursor);
    const user = page.items.find(isRealUserEntry);
    const metadata = asRecord(user?.data);
    if (user && (metadata?.assistantRevision ?? 0) !== (t.assistantRevision ?? 0)) throw assistantConflict();
    const prior = metadata?.projectScope;
    if (prior !== undefined && prior !== current) throw new KuloHttpError(409, "project_binding_changed", "目录授权已变更，请确认后重新发送。");
    if (user || !page.next || !page.items.length) break;
    cursor = page.next;
  }
}
