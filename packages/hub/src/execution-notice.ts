import type { ConversationId, EntryId, JsonObject, Tx } from "@earendil-works/pi-durable";
import { redactSensitiveText, type TicketRecord } from "@kulo/protocol";
import { marksPrivateHealthTurn } from "./builtin-memory-entries.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { compact } from "./core/validation.js";
import { assignmentWork, currentAmendment, executionRouteCurrent, hasCurrentReceipt } from "./execution-wait-guard.js";
import { publicationMemoryScopeInTx } from "./native-memory-scope.js";
import { executionDeliveryHeld, publicationHold } from "./execution-hold.js";
import { privateMetadata } from "./orchestrator-tool-overflow.js";
import { KuloStateDoc } from "./state.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "./ui-cards.js";
import { workspaceAuthor, workspaceMember } from "./workspace-context.js";
import { workspaceTicketSource } from "./workspace-ticket-source.js";

type Phase = "dispatch" | "review";
export type NoticeOutcome = "published" | "duplicate" | "suppressed" | "failed";

const quiet = /(?:只(?:要|需|看|告诉我|给我|发)(?:最后的?|最终的?)?(?:结论|结果|报告)|不要(?:再)?(?:打扰|汇报|提醒|通知|说话|发消息)|(?:无需|不用|别)(?:发|报|说|告知|汇报|同步)?(?:过程|进[度展])|静默|安静处理|(?:only (?:the )?final (?:answer|result)|no (?:updates|progress)|silently|without updates))/iu;

// An optional phase announcement is limited to a plan. Evidence-bearing facts
// still go through the existing, independently grounded progress tool.
function plan(value: unknown, redact: (s: string) => string) {
  if (typeof value !== "string") return;
  const text = value.trim();
  if (!text || text.length > 160 || redact(text) !== text || redactSensitiveText(text) !== text ||
      /[\p{Cc}\p{Cf}<>@#\[\]{}\x60\\/]|https?:|[。！？!?]\s*\S|\b(?:password|token|secret)\b|凭据|密钥|已(?:经)?(?:发布|发出|发到|交付|完成|通过|成功)|全部完成/iu.test(text)) return;
  if (!/(?:接下来|我(?:会|将|先|来|准备|正)|正在|准备|下一步|稍后|先(?:核|检查|整理|安排|确认)|\bI(?:['’]ll| will| am|['’]m)\b|\bnext\b)/iu.test(text)) return;
  return text;
}

/** Only called inside dispatch admission or an authorized, current owner action.
 * All addressing and idempotency data come from the durable source. */
export async function publishExecutionNotice(tx: Tx, t: TicketRecord, phase: Phase, value: unknown,
  redact: (s: string) => string): Promise<NoticeOutcome> {
  const route = t.executionRoute, m = t.memberExecution, cid = t.originConversationId;
  if (route?.kind !== "own" || !cid || t.schedule || t.parentTicketId || t.userStop || t.waiting ||
      m?.mode !== "self" || m.memberId !== "kulo" || m.authorId !== "kulo" || t.role !== "kulo" || m.previewOnly ||
      t.status !== (phase === "dispatch" ? "queued" : "running") || (route.assignmentScope?.readOnly ?? t.readOnly)) return "suppressed";
  if (route.notices?.[phase]?.revision === route.revision) return "duplicate";
  const text = plan(value, redact);
  if (!text) return "suppressed";
  const st = await tx.doc(KuloStateDoc);
  if (!executionRouteCurrent(st, t) || !m.sourceEntryId || !route.sourceEntryIds.includes(m.sourceEntryId)) return "suppressed";
  const topic = st.topics?.[t.originTopicId ?? ""];
  if (!topic || topic.archived || topic.archivedFromRoot || topic.deletedAt) return "suppressed";
  const group = m.scope === "private" ? undefined : await workspaceTicketSource(tx, st, t);
  if (m.scope !== "private" && !group || !group && topic.id !== "root") return "suppressed";
  const amendment = currentAmendment(t);
  if (route.revision > 1 && (!amendment || quiet.test(amendment) || publicationHold(amendment))) return "suppressed";
  for (const id of route.sourceEntryIds) {
    const e = await tx.entry(id as EntryId);
    if (!e || +e.conversationId !== cid || !KuloUserEntry.is(e) || privateMetadata(e.data) ||
        marksPrivateHealthTurn(e) || typeof e.data.text !== "string" || quiet.test(e.data.text) || publicationHold(e.data.text)) return "suppressed";
  }
  if (phase === "dispatch" && /已经|收齐|收到.{0,6}(成果|交付|作品)|都已|已发|已交|到齐|\b(?:received|completed|published)\b/iu.test(text)) return "suppressed";
  if (phase === "review") {
    const { remaining } = assignmentWork(st, t);
    const received = remaining.filter(hasCurrentReceipt);
    if (!received.length || remaining.some(c => !executionRouteCurrent(st, c)) ||
        received.some(c => c.executionRoute?.kind === "assignment" && c.executionRoute.delivery === "on_ready" &&
          c.executionRoute.publication?.key !== c.executionRoute.receipt?.key)) return "suppressed";
    if (/(?:到齐|收齐|都已|全部|所有|\ball\b)/iu.test(text) && (received.length !== remaining.length ||
        received.some(c => c.latestReport?.state !== "ready"))) return "suppressed";
  }
  const inputId = group?.sourceEntryId ?? m.sourceEntryId, dest = group?.groupCid ?? cid;
  if (await executionDeliveryHeld(tx, st, t, dest, inputId, "notice")) return "suppressed";
  const key = canonicalFingerprint([dest, inputId, m.authorId, route.revision, phase]);
  // A single user request can legitimately create multiple owner tickets
  // (e.g. two devices). A retry with a new command id cannot re-announce it.
  if (Object.values(st.tickets).some(peer => peer.executionRoute?.kind === "own" &&
      peer.executionRoute.notices?.[phase]?.operation === key)) return "duplicate";
  const groupId = "progress-" + key;
  const now = Date.now();
  const data = compact({
    speech: { groupId, index: 0, kind: "progress" },
    parts: [{ partId: groupId, type: "markdown", text }], fallbackText: text, createdAt: now,
    workspaceAuthor: group && workspaceAuthor(workspaceMember(st, m.memberId, m.name) ?? { id: m.memberId, name: m.name }),
    workspaceSourceEntryId: group?.sourceEntryId, projectScope: group ? group.projectScope : t.originProjectId ?? null,
    memoryScope: await publicationMemoryScopeInTx(tx),
    progress: { inputId, operation: key, ticketId: t.id, memberId: m.memberId, runEpoch: t.runEpoch },
  });
  try {
    const entry = await tx.appendEntry(ContentPublicationEntry, dest as ConversationId,
      { data: data as unknown as ContentPublicationData & JsonObject });
    (route.notices ??= {})[phase] = { operation: key, revision: route.revision, at: now, text, entryId: Number(entry.id) };
    return "published";
  } catch {
    return "failed";
  }
}
