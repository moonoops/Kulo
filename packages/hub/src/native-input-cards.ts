import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { assertExactWorkerAccess } from "./agent-routing.js";
import { isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloStateDoc } from "./state.js";
import { type KuloUiCards, UiCardError } from "./ui-cards.js";

type Cards = KuloUiCards;
type Run = Readonly<P.ExternalAgentRun>;
type Question = P.ExternalAgentClarification;
type Request = Pick<EnvManager, "requestExternalAgent">;
export interface NativeInputOrigin {
  envId: string; conversationId: number; topicId?: string; ticketId?: string;
  assertActive: (id: string) => Promise<void>;
  assertPublication?: (tx: Tx, id: string) => Promise<void>;
}
type Route = NativeInputOrigin & {
  request: Request; runId: string; taskId: string; runEpoch: number; modelId?: string; question: Question; busy?: boolean;
};
// A question can only be answered through its own live runtime. Durable cards
// can be reopened after a restart, but cannot trigger a new conversational turn.
const registry = new WeakMap<Cards, Map<string, Route>>();

export function nativeQuestionCard(group: Question): P.UiCardInput {
  const children: string[] = [];
  const elements: P.UiCardInput["spec"]["elements"] = { form: { type: "Stack", props: {}, children } };
  group.questions.forEach((q, i) => {
    const choice = "choice" + i, text = "text" + i, id = "question" + i;
    elements[id] = { type: "Text", props: { text: q.question } };
    children.push(id);
    if (q.options.length) {
      elements[choice] = { type: "Choice", props: {
        field: choice, label: q.header || "请选择", required: !q.isOther,
        options: q.options.map(({ label, description }, index) => ({ label, description, value: String(index) })),
      } };
      children.push(choice);
    }
    if (!q.options.length || q.isOther) {
      elements[text] = { type: "TextField", props: {
        field: text, label: q.options.length ? "补充或其他回答" : q.header || "你的回答",
        multiline: true, required: !q.options.length, maxLength: 4000,
      } };
      children.push(text);
    }
  });
  return P.validateUiCardInput({
    title: "需要你补充信息", fallbackText: group.questions.map((q) => q.question).join("\n"),
    spec: { root: "form", elements },
    actions: [{ id: "answer", kind: "submit", label: "提交回答" }, { id: "cancel", kind: "cancel", label: "取消" }],
  });
}

async function expire(cards: Cards, id: string) {
  registry.get(cards)?.delete(id);
  return cards.settle(id, { status: "cancelled", resultSummary: "问题已失效" });
}

export async function clearNativeInputs(cards: Cards, runId: string, remaining?: Question[]) {
  const active = registry.get(cards);
  if (!active) return;
  for (const [id, route] of active) {
    if (route.runId === runId && !route.busy && !remaining?.some((q) => isDeepStrictEqual(q, route.question))) {
      await expire(cards, id);
    }
  }
}

export async function syncNativeInputs(cards: Cards, request: Request, run: Run, origin: NativeInputOrigin) {
  const groups = run.kind === "codex" && run.state === "waiting" ? run.clarifications ?? [] : [];
  await clearNativeInputs(cards, run.id, groups);
  if (!groups.length) return;
  let routes = registry.get(cards);
  if (!routes) registry.set(cards, routes = new Map());
  for (const q of groups) {
    if ([...routes.values()].some((r) => r.runId === run.id && r.question.id === q.id)) continue;
    if (!origin.assertPublication) await origin.assertActive(q.id);
    const card = await cards.show(nativeQuestionCard(q), {
      nativeInput: true, conversationId: origin.conversationId, topicId: origin.topicId, ticketId: origin.ticketId,
      callId: "clarification:" + q.id,
    }, origin.assertPublication ? (tx) => origin.assertPublication!(tx, q.id) : undefined);
    if ((await cards.get(card.cardId))?.status !== "ready") continue;
    routes.set(card.cardId, {
      ...origin, request, runId: run.id, taskId: run.taskId, runEpoch: run.runEpoch,
      modelId: run.confirmedModelId, question: structuredClone(q),
    });
  }
}

function readAnswers(group: Question, values: P.UiValues): P.ExternalAgentAnswer[] {
  const answers = group.questions.map((q, i) => {
    const choice = values["choice" + i], text = values["text" + i];
    return {
      questionId: q.id,
      ...(typeof choice === "string" && choice.length ? { optionIndex: Number(choice) } : {}),
      ...(typeof text === "string" && text.trim() ? { text } : {}),
    };
  });
  if (!P.validClarificationAnswers(group, answers)) throw new UiCardError("invalid_ui_action", "请回答每个问题。");
  return answers;
}

function matches(r: Route, run: Run) {
  return run.kind === "codex" && run.id === r.runId && run.taskId === r.taskId
    && run.runEpoch === r.runEpoch && run.confirmedModelId === r.modelId;
}

export async function submitNativeInput(cards: Cards, card: P.UiCardSnapshot, raw: P.UiActionInput): Promise<P.UiActionReceipt> {
  const parsed = P.UiActionInputSchema.safeParse(raw);
  if (!parsed.success) throw new UiCardError("invalid_ui_action", "卡片操作格式无效。");
  const { cardId, revision, commandId, actionId, values } = parsed.data;
  const action = card.actions.find((a) => a.id === actionId);
  if (cardId !== card.cardId || card.status !== "ready" || card.revision !== revision || !action) {
    throw new UiCardError("ui_revision_conflict", "问题已更新，请查看最新内容。", 409, card);
  }
  const route = registry.get(cards)?.get(cardId);
  if (!route || route.conversationId !== card.originConversationId || route.ticketId !== card.ticketId) {
    throw new UiCardError("ui_revision_conflict", "问题已失效。", 409, await expire(cards, cardId));
  }
  if (route.busy) throw new UiCardError("ui_revision_conflict", "回答正在提交。", 409);
  const checked = P.validateUiActionValues(action, values);
  if (!checked.success) throw new UiCardError("invalid_ui_action", "请检查回答。");
  const cancel = action.kind === "cancel";
  const answers = cancel ? [] : readAnswers(route.question, checked.data);
  route.busy = true;
  try {
    const { runId, envId, question, request } = route;
    await route.assertActive(question.id);
    const latest = await request.requestExternalAgent(envId, { operation: "inspect", runId, compact: true });
    if (latest.type !== "run" || !matches(route, latest.run) || latest.run.state !== "waiting"
      || !latest.run.clarifications?.some((q) => isDeepStrictEqual(question, q))) {
      throw new UiCardError("ui_revision_conflict", "问题已失效。", 409, await expire(cards, cardId));
    }
    await route.assertActive(question.id);
    const resp = await request.requestExternalAgent(envId, { operation: "answer", runId, clarificationId: question.id, answers, cancel });
    if (resp.type !== "run" || !matches(route, resp.run) || resp.run.clarifications?.some((q) => q.id === question.id)) {
      throw new UiCardError("ui_revision_conflict", "未收到回答回执。", 409);
    }
    registry.get(cards)?.delete(cardId);
    const settled = await cards.settle(cardId, {
      status: cancel ? "cancelled" : "submitted", resultSummary: cancel ? "已取消" : "已提交回答",
    });
    if (!settled) throw new UiCardError("ui_card_not_found", "问题不存在。", 404);
    return { commandId, cardId, revision: settled.revision, status: settled.status, card: settled };
  } finally {
    route.busy = false;
  }
}

export async function syncWorkerInputs(cards: Cards, harness: Harness, env: EnvManager, ticket: Readonly<P.TicketRecord>, run: Run) {
  if (!ticket.originConversationId || !run.clarifications?.length) return clearNativeInputs(cards, run.id);
  const { id, envId, originConversationId, originTopicId } = ticket;
  const assertCurrent = async (tx: Pick<Tx, "doc">, questionId: string) => {
    const t = (await tx.doc(KuloStateDoc)).tickets[id];
    const ext = t?.externalExecution;
    if (!t || t.status !== "running" || t.waiting || t.finalRelayPending || t.finalRelay?.runEpoch === t.runEpoch
      || !ext || ext.runId !== run.id || run.taskId !== id || run.runEpoch !== t.runEpoch || run.kind !== ext.binding.kind
      || ext.confirmedModelId !== run.confirmedModelId || !ext.pendingClarifications?.some((q) => q.id === questionId)
      || !await isWorkerRelayOriginCurrent(tx, ticket)) {
      throw new UiCardError("content_scope_denied", "原任务已变更，问题已失效。", 403);
    }
    if (ext.modelRequirement) assertExactWorkerAccess(t, await tx.doc(KuloSettingsDoc), env.getEnvDescriptor(t.envId));
  };
  await syncNativeInputs(cards, env, run, {
    conversationId: originConversationId, topicId: originTopicId, ticketId: id, envId,
    assertPublication: assertCurrent,
    assertActive: async (questionId) => { await harness.commit((tx) => assertCurrent(tx, questionId), BG); },
  });
}

export async function closeRetiredWorkerInputs(cards: Cards, harness: Harness) {
  const pending = [...(registry.get(cards) ?? [])].filter(([, r]) => r.ticketId);
  if (!pending.length) return;
  const state = await harness.snapshot(KuloStateDoc, BG);
  for (const [id, route] of pending) {
    if (route.busy || registry.get(cards)?.get(id) !== route) continue;
    const t = state?.tickets?.[route.ticketId!];
    if (t?.status !== "running" || t.runEpoch !== route.runEpoch || t.externalExecution?.runId !== route.runId
      || !t.externalExecution.pendingClarifications?.some((q) => q.id === route.question.id)) await expire(cards, id);
  }
}
