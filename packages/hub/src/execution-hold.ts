import { InboxDoc, type ConversationId, type EntryId, type Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { unquotedText } from "./agent-routing.js";
import { chatRoutingData, chatWorkspaceMentions, KuloUserEntry, WorkspaceReceived } from "./chat-submissions.js";
import { asRecord } from "./core/validation.js";
import { currentAmendment, currentAssignments } from "./execution-wait-guard.js";
import type { KuloDurableState } from "./state.js";

type Ticket = Readonly<TicketRecord>;
const hold = /(?:勿|先别|别再|别|不要|不用|不准|不许|不必|停止|暂停|暂不|暂缓|禁止|取消|无需|不需要)(?:再|给我|现在|直接|单独|分别|往群里|向群里|公开|对外|自动|继续|提前|各自|在群里|\s)*(?:发(?!现|展|挥|生|(?:送|布)?(?:过程|进[度展]))|交付|交卷|公布|公开|分享|上传|贴出|传到)|先停一下|先停下|只(?:要|需|发|看|给我)(?:一份|最终)?汇总|等我(?:说|确认|同意|批准).{0,10}(?:发|交)|\b(?:(?:do not|don['’]t|never|stop|hold off|pause|cancel) (?:\w+ ){0,3}(?:send|post|deliver|publish|share|upload)\w*(?! (?:progress|updates?|notifications?)\b)|hold (?:off|on)|wait for (?:my )?(?:approval|confirmation))\b/iu;
// A later request for a joint release freezes independent submissions
// until the owner has amended their delivery plan.
const defer = /(?:等|收|到)齐.{0,10}(?:再|一起|统一)(?:发|交|公布|发布)|等.{1,10}(?:都|全部)(?:好|完成|交|收|齐).{0,6}再发|\bwait (?:for|until) (?:everyone|all)\b/iu;
const quiet = /不要(?:再)?(?:打扰|汇报|提醒|通知|说话)|(?:无需|不用|别|不要)(?:再)?(?:发[送布]?|报|说|告知|汇报|同步)?(?:过程|进[度展])|静默|安静处理|\b(?:no (?:updates|progress)|silently|without updates)\b/iu;

export const publicationHold = (text: string) => hold.test(unquotedText(text.normalize("NFKC"), []));

// A user message is effective on receipt, before the router or the agent
// can issue a steer. Later chat can narrow authority but never grant it.
export async function executionDeliveryHeld(
  tx: Tx, st: Readonly<KuloDurableState>, parent: Ticket, cid: number, sourceEntryId: number,
  purpose: "notice" | "delivery", child?: Ticket,
) {
  const amendment = currentAmendment(parent) && parent.executionRoute?.kind === "own"
    ? parent.executionRoute.amendment?.sourceEntryId : undefined;
  const actors = new Set([parent.role, ...(child ? [child.role] : currentAssignments(st, parent).map(t => t.role))]);
  async function applies(raw: unknown) {
    const data = asRecord(raw);
    if (!data || typeof data.text !== "string" || data.workspaceAnswer || data.workspaceReceivedId ||
        typeof data.requestId === "string" && data.requestId.startsWith("kulo:")) return false;
    const text = unquotedText(data.text.normalize("NFKC"), []);
    if (!hold.test(text) && !(purpose === "delivery" ? defer.test(text) : quiet.test(text))) return false;
    const mentions = chatWorkspaceMentions(data, data.text);
    if (mentions?.length && !mentions.some(m => actors.has(m.id))) return false;
    const target = asRecord(data.replyTo)?.messageId;
    if (typeof target === "number" && target > 0 && target !== sourceEntryId) {
      const quoted = await tx.entry(target as EntryId);
      if (!quoted || +quoted.conversationId !== cid) return false;
      if (WorkspaceReceived.is(quoted) || KuloUserEntry.is(quoted)) return quoted.data.workspaceReceivedId === sourceEntryId;
      const meta = asRecord(quoted.data);
      const source = meta?.workspaceSourceEntryId ?? asRecord(meta?.progress)?.inputId ?? meta?.responseId;
      if (source !== undefined) return source === sourceEntryId;
      if (meta?.ticketId) return meta.ticketId === parent.id || meta.ticketId === child?.id;
    }
    // An unqualified stop in the same conversation is deliberately conservative.
    return true;
  }
  const conversationId = cid as ConversationId;
  if (parent.memberExecution?.scope === "private") {
    for (const q of (await tx.doc(InboxDoc, conversationId)).items)
      if (q.mode !== "write" && q.entry?.kind === KuloUserEntry.kind && await applies(q.entry.data)) return true;
  }
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId, minEntryId: sourceEntryId as EntryId, order: "descending" }, 64, cursor);
    for (const e of page.items) {
      if (+e.id <= sourceEntryId) return false;
      if (!KuloUserEntry.is(e) && !WorkspaceReceived.is(e) || chatRoutingData(e).requestId?.startsWith("kulo:")) continue;
      // The authenticated correction is checked separately as the current intent.
      if (amendment === +e.id && !e.data.workspaceAnswer && !e.data.workspaceReceivedId) return false;
      if (await applies(e.data)) return true;
    }
    cursor = page.next;
  } while (cursor);
  return false;
}
