import { UserEntry, type ConversationId, type EntryId, type EntryRecord, type Tx } from "@earendil-works/pi-durable";
import { type AuthorizedText, type HistoryAccess, type HistorySourceAccess } from "./authorized-history-access.js";
import { historyTurnView, referencedTurn } from "./authorized-history-turns.js";
import { isRealUserEntry, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { KuloUserEntry, WorkspaceReceived } from "./chat-submissions.js";
import { readConversationFact, type ConversationAttempt } from "./conversation-facts.js";
import { compact } from "./core/validation.js";
import { deliveryFacts, deliveryPublicationSource, externalDeliveryEntries } from "./delivery-facts.js";
import { formatLocalIsoTimestamp } from "./turn-aborted.js";
import { isNaturalForegroundUserTurnEntries } from "./work-handoff-parse.js";
import { isParallelWorkspaceEntry, withoutParallelWorkspaceEntries } from "./workspace-memory-replay.js";

// Operational evidence belongs to a user input, not to a position in FTS.
// Never fill a missing edge by pairing nearby entries or matching their text.
const MAX_ENTRIES = 256, MAX_ATTEMPTS = 4, MAX_PUBLICATIONS = 4;
export const historyTime = (ms?: number) =>
  ms && ms > 0 && ms < 8.64e15 ? formatLocalIsoTimestamp(ms).iso : undefined;
export const historyZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export const adapterInputHint = "adapterInput 为 matched 时，获准记录能还原决策时发给适配器的消息、系统提示和工具定义。unverified 表示未核实。两者都不授权重跑。";
export const factsHint = "conversation_facts 按获准输入和提交顺序计。发表不证明已同步、已读或完成工作。无记录或不可引用不能判定没回复。model 仅描述已观测的调用，不能由配置、请求或客户端回执推断上游内部路由。"
  + adapterInputHint
  + "deliveries 按轮次和附件列出。inspection 只指决策时送入主脑适配器的文本覆盖，不能证明理解、当前可下载或用户满意。internal 是内部交接。member 是成员有回执的调用，其余用量只指主脑决策那次。附件可能共用调用，不能累加。估价不是账单，缺项未知。"
  + "tools 是工具回执计数，不能证明目标达成。分开看工具选择、拒绝时的指引 guidance 和最终结果。sourceFree 表示未给计算提供数据源。缺字段时不倒推旧提示或权限。"
  + "model.recall 只记录自动预读。history 是原话，memory 是摘要。prepared 仅代表已准备，notice 只生成了未找到原话的提示，no_context 表示没有可用片段，timeout 超时，error 读取异常，withheld 未获准带入。preparation 是整次准备受阻。缺项未知。不能据此否认原话存在，需要时按当前授权查证。"
  + "需要交给别人修改时，用脱敏 Markdown 写明合成复现、可能的改法和验收步骤，保留反例。区分代码已改、本机验证与目标版本实测，复发时保留首错。"
  + "核对故障先看本轮 referenced，引用未核实时不能用新故障代替。replyToFact 是早先用户明确引用的本页序号（从 1 起），结合时间和讨论判断。referencedDelivery 和 replyToDelivery 分别是本轮和早先用户明确引用对应 deliveries 的序号（从 1 起），普通引用不代表评价或满意。若仍有歧义，只问能区分对象的一点。截断时 attemptCount 是可核对的总次数，attempt 为从 1 起的序号，缺号表示省略。signal 仅是当时的校验或适配器信号，不证明根因。分清事实、已做的动作、猜测与缺证，说明最小改法和反例。"
  + "timing 为 Hub 本地毫秒。collection、context、model、tool 分别是连发等待、请求准备、已记录模型调用、并发工具占用的并集。external 为外部执行整体。firstBody 从收件到正式回答的首个正文片段，区别于模型首事件或临时文字。hubSettled 从收件到完整回答在 Hub 结算，afterModel 为末次模型结束到结算。阶段会重叠，缺值未知，不能推断设备收件或显示。";

type AttemptSelectorFields = Pick<ConversationAttempt, "path" | "status" | "authorId" | "signal" | "timeout">;

// The display budget is shared. Parallel speakers are independent outcomes,
// so keep their order and pin an early failure only within one retry chain.
export function selectHistoryAttempts<T extends AttemptSelectorFields>(attempts: readonly T[], group = false) {
  const numbered = attempts.map((attempt, index) => ({ index, attempt }));
  if (numbered.length <= MAX_ATTEMPTS) return numbered;
  const recent = numbered.slice(-MAX_ATTEMPTS);
  const first = numbered.find(({ attempt: a }) => a.status === "failed" || a.signal || a.timeout);
  if (!first || first.index >= recent[0]!.index) return recent;
  const author = first.attempt.authorId;
  if (attempts.some(a => a.authorId !== author || (!author && (group || a.path === "group")))) return recent;
  return [first, ...recent.slice(1)];
}

// Only structured diagnostic codes may cross this boundary, never provider
// messages, file names, internal entry ids, model reasoning or raw tool output.
function describeAttempt(a: ConversationAttempt, readable: ReadonlySet<number>, attempt?: number) {
  return compact({
    attempt,
    path: a.path, status: a.status,
    stage: a.stage && /^[a-z][a-z0-9_-]{0,47}$/.test(a.stage) ? a.stage : undefined,
    reason: a.reason && /^[a-z][a-z0-9_-]{0,63}$/.test(a.reason) ? a.reason : undefined,
    startedAt: historyTime(a.startedAt), finishedAt: historyTime(a.finishedAt),
    toolCount: a.toolCount, toolErrors: a.toolErrors, tools: a.tools, evidenceTruncated: a.evidenceTruncated,
    authorId: a.authorId, version: a.version, timeout: a.timeout, signal: a.signal, model: a.model,
    timing: { ...a.timing, deviceReceiveMs: "unknown", presentationMs: "unknown" },
    publications: a.publications.slice(0, MAX_PUBLICATIONS).map(p => compact({
      kind: p.kind, at: historyTime(p.createdAt), readable: p.kind === "text" && readable.has(p.entryId),
    })),
  });
}

// Keep the already-authorized user message separate from history facts.
// The quote's excerpt and the contents of the referenced artifact are never input here.
function eligibleDeliveryReplyText(first: EntryRecord, user: AuthorizedText) {
  if (!KuloUserEntry.is(first) || !isRealUserEntry(first) || !isNaturalForegroundUserTurnEntries([first])) return;
  const d = first.data;
  if (d.replyTo?.role !== "assistant" || d.workspaceReceivedId !== undefined || d.relayRequestIds ||
      d.privateContext || d.privateHealth || d.excludeFromMemory || d.projectScope != null ||
      d.attachments.length || d.text !== user.text || !user.text.trim()) return;
  return user.text;
}

export async function publicationWindow(
  tx: Tx, access: HistoryAccess, source: HistorySourceAccess, before: number, limit: number,
  refs: ReadonlyMap<number, string> = new Map(),
  deliveryReplies?: Map<number, string>,
) {
  const group = source.topic.collaboration && source.topic.collaboration.kind !== "direct";
  const rootDirect = deliveryReplies && source.topic.id === "root" && source.scope === null &&
    !source.topic.collaboration && !source.topic.projectId && !source.topic.archived && source.topic.deletedAt == null;
  const current = await tx.entry(before as EntryId);
  const boundary = current && +current.conversationId === source.cid &&
    (KuloUserEntry.is(current) || WorkspaceReceived.is(current)) ? current : undefined;
  const quote = boundary?.data.replyTo;
  const reference = quote?.messageId;
  if (group && boundary) {
    const received = boundary.data.workspaceReceivedId;
    if (typeof received === "number" && Number.isSafeInteger(received) && received > 0 && received < before) before = received;
  }
  const page = await tx.scanEntries({
    conversationId: source.cid as ConversationId, order: "descending",
    minEntryId: (source.floor + 1) as EntryId, maxEntryId: (before - 1) as EntryId,
  }, MAX_ENTRIES);
  const entries = [...page.items].reverse(), primary = withoutParallelWorkspaceEntries(entries);
  const inputs: AuthorizedText[] = [], permitted = new Set<number>(), readable = new Set<number>();
  const external = new Set<number>();
  const answerSources = new Map<number, number>(), replies = new Map<number, NonNullable<typeof quote>>();
  const replyTexts = rootDirect ? new Map<number, string>() : undefined;
  const collect = async (turn: readonly EntryRecord[], requested?: typeof quote) => {
    const { authorized, visible } = await historyTurnView(tx, access, source, turn);
    if (!requested && !authorized) {
      for (const entry of externalDeliveryEntries(access, source, turn)) external.add(+entry.id);
    }
    if (!authorized || (requested && !visible.some(i => i.id === requested.messageId && i.role === requested.role))) return;
    const first = turn[0]!;
    if (KuloUserEntry.is(first) || UserEntry.is(first)) {
      const user = visible.find(item => item.role === "user" && item.id === first.id);
      if (user && KuloUserEntry.is(first) && first.data.replyTo) replies.set(user.id, first.data.replyTo);
      if (replyTexts && !requested && user && KuloUserEntry.is(first) && first.data.replyTo) {
        const replyText = eligibleDeliveryReplyText(first, user);
        if (replyText) replyTexts.set(user.id, replyText);
      }
      if (user && KuloUserEntry.is(first) && typeof first.data.workspaceReceivedId === "number") {
        // visibleTurn has authenticated the original receipt. Keep the execution
        // id for quotes, but use the user's submission order and time for facts.
        const original = await tx.entry(first.data.workspaceReceivedId as EntryId);
        if (original && WorkspaceReceived.is(original)) inputs.push({
          ...user, sourceEntryId: +original.id, createdAt: typeof original.data.createdAt === "number" ? original.data.createdAt : 0,
        });
      } else if (user) inputs.push(user);
    }
    // A memory lookup can suppress the answer's text while leaving the
    // authenticated input and its publication metadata accessible.
    for (const entry of turn) permitted.add(+entry.id);
    for (const item of visible) if (item.role === "assistant") {
      readable.add(item.id);
      answerSources.set(item.id, item.sourceEntryId ?? item.start);
    }
  };
  // A direct quote can outlive the recent page. Resolve just its original
  // turn using the same authorization as a recent row, even on a cold index.
  if (page.next && reference && Number.isSafeInteger(reference) && reference > source.floor &&
      entries[0] && reference < entries[0].id) {
    const target = await tx.entry(reference as EntryId);
    if (target?.conversationId === source.cid) {
      const turn = await referencedTurn(tx, target, (before - 1) as EntryId);
      if (turn) await collect(turn, quote);
    }
  }
  for (const turn of transcriptPrivacyTurns(primary)) {
    if (!turn.private) await collect(primary.slice(turn.from, turn.to));
  }
  if (primary.length !== entries.length) {
    for (const entry of entries) if (isParallelWorkspaceEntry(entry)) await collect([entry]);
    inputs.sort((a, b) => a.id - b.id);
  }
  // Receipts represented by a later execution input are a single user action.
  // Authorize the receipt as a normal group input before exposing even its time.
  if (group) {
    const executed = new Set(entries.flatMap(e => KuloUserEntry.is(e) && e.data.workspaceReceivedId ? [e.data.workspaceReceivedId] : []));
    for (const entry of entries) if (WorkspaceReceived.is(entry) && !executed.has(+entry.id)) {
      await collect([{ ...entry, kind: KuloUserEntry.kind }]);
    }
    inputs.sort((a, b) => (a.sourceEntryId ?? a.id) - (b.sourceEntryId ?? b.id));
  }
  // Resolve only the structural reference on the current authorized request.
  // Neither an excerpt nor adjacency can bind a recovery to a prior question.
  const answerSource = reference && answerSources.get(reference);
  let focus = reference ? inputs.find(i => i.id === reference || i.sourceEntryId === reference
    || (answerSource !== undefined && (i.id === answerSource || i.sourceEntryId === answerSource))) : undefined;
  const selected = inputs.slice(-limit);
  const facts = [];
  const positions = new Map<number, number>();
  let truncated = !!page.next || inputs.length > limit;
  if (focus && !selected.includes(focus)) selected.splice(0, 1, focus);
  const selectedIds = new Set(selected.map(i => i.id));
  const deliveryFocus = !focus && !source.topic.collaboration && quote?.role === "assistant" && reference && permitted.has(reference)
    ? deliveryPublicationSource(entries, reference) : undefined;
  if (deliveryFocus !== undefined && inputs.some(i => i.id === deliveryFocus)) selectedIds.add(deliveryFocus);
  const deliveries = await deliveryFacts(tx, access, source, entries,
    external.size ? new Set([...permitted, ...external]) : permitted, selectedIds, permitted);
  const quotedDelivery = quote?.role === "assistant" && reference ? deliveries.publications.get(reference) : undefined;
  if (!focus && quotedDelivery) {
    focus = inputs.find(i => i.id === quotedDelivery.inputId);
    if (focus && !selected.includes(focus)) selected.splice(0, 1, focus);
  }
  truncated ||= deliveries.truncated;
  for (const input of selected) {
    const fact = await readConversationFact(tx, source.cid, input.id, before);
    const attempts = fact?.attempts ?? [];
    if (attempts.some(a => a.publications.some(p => !permitted.has(p.entryId)))) continue;
    truncated ||= attempts.length > MAX_ATTEMPTS || attempts.some(a => a.evidenceTruncated || a.publications.length > MAX_PUBLICATIONS);
    // A link exists only while both rows are authorized and in this result.
    // Multiple prior discussions remain candidates; none becomes the current focus.
    const reply = replies.get(input.id), target = reply?.messageId;
    const replyDelivery = reply?.role === "assistant" && reply.messageId < input.id ? deliveries.publications.get(reply.messageId) : undefined;
    const replyDeliveryFact = replyDelivery ? positions.get(replyDelivery.inputId) : undefined;
    const referencedDelivery = quotedDelivery?.inputId === input.id ? quotedDelivery.delivery : undefined;
    const attemptsTruncated = attempts.length > MAX_ATTEMPTS;
    const shownAttempts = selectHistoryAttempts(attempts, Boolean(group));
    facts.push(compact({
      replyToFact: replyDeliveryFact ?? (target ? positions.get(answerSources.get(target) ?? target) : undefined),
      replyToDelivery: replyDeliveryFact ? replyDelivery?.delivery : undefined,
      referenced: (reference && (referencedDelivery !== undefined || reference === input.id || reference === input.sourceEntryId ||
        attempts.some(a => a.publications.some(p => p.entryId === reference && readable.has(reference))))) || undefined,
      referencedDelivery,
      sentAt: historyTime(input.createdAt), ref: refs.get(input.id), status: fact?.status ?? "unknown",
      routing: fact?.routing, deliveries: deliveries.byInput.get(input.id),
      attemptCount: attemptsTruncated ? attempts.length : undefined,
      attempts: shownAttempts.map(({ index, attempt }) =>
        describeAttempt(attempt, readable, attemptsTruncated ? index + 1 : undefined)),
    }));
    if (deliveryReplies && replyTexts && replyDelivery && replyDeliveryFact !== undefined && replyDelivery.inputId < input.id) {
      const targetDelivery = deliveries.byInput.get(replyDelivery.inputId)?.[replyDelivery.delivery - 1];
      const replyText = targetDelivery?.publication === "recorded" && !targetDelivery.internal
        ? replyTexts.get(input.id) : undefined;
      if (replyText) deliveryReplies.set(facts.length, replyText);
    }
    positions.set(input.id, facts.length);
    if (input.sourceEntryId !== undefined) positions.set(input.sourceEntryId, facts.length);
  }
  return {
    timeZone: historyZone(), conversation_facts: facts,
    factCoverage: compact({ scope: "conversation", window: "before_current_input", limit, truncated, authorizedOnly: true,
      reference: reference ? (facts.some(f => f.referenced) ? "matched" : "unverified") : undefined }),
  };
}
