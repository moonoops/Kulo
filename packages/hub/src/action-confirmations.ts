import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { ActionConfirmationKind, ActionEffectState, ExecutionTrustMode, TicketWaitOption, UiCardInput, UiCardSnapshot, UiValues } from "@kulo/protocol";
import { hashConfirmationValue as hashValue } from "./action-confirmation-cards.js";
import { compact } from "./core/validation.js";
import { UiCardsDoc, type KuloUiCards } from "./ui-cards.js";

export {
  buildCustomizationConfirmCard, buildExternalPermissionCard, buildHostActionConfirmCard,
  buildMemoryServiceConfirmCard, buildStagedApplyConfirmCard, buildTicketDecisionCard,
  customizationValidateFingerprint, externalPermissionFingerprint, hostActionFingerprint,
  memoryServiceOperationFingerprint, stagedApplyFingerprint, ticketDecisionFingerprint,
} from "./action-confirmation-cards.js";

export type { ActionConfirmationKind };

export type ActionConfirmationPayload =
  | { kind: "customization_validate"; sessionId: string; revision: number; summary: string; changedFiles: string[] }
  | { kind: "external_permission"; ticketId: string; runEpoch: number; permissionId: string; title: string; choices: Array<{ id: string; label: string }> }
  | { kind: "staged_apply"; ticketId: string; runEpoch: number; commandId: string; paths?: string[]; allowConflicts: boolean; sensitivePaths: string[]; conflictFiles: string[] }
  | { kind: "memory_service_operation"; jobId: string; clientId: string; operation: "deploy" | "configure" | "uninstall"; deviceName: string; title: string; changes: string[] }
  | { kind: "host_action"; envId: string; envName: string; summary: string; commands: string[]; cwd?: string; timeoutMs?: number; ticketId?: string; runEpoch?: number; requestId?: string; executionMode?: ExecutionTrustMode }
  | { kind: "ticket_decision"; ticketId: string; runEpoch: number; question: string; options: TicketWaitOption[] }
  | { kind: "computer_handoff"; ticketId: string; runEpoch: number; envId: string; target: "browser" | "desktop"; sessionId: string; reason: string; url?: string; app?: string; expiresAt: number };

export interface PendingActionConfirmation {
  id: string;
  cardId?: string;
  conversationId: number;
  kind: ActionConfirmationKind;
  fingerprint: string;
  status: "pending_orchestrator" | "pending" | "approved" | "denied";
  actionMap: Record<string, string>;
  createdAt: number;
  resolvedAt?: number;
  selectedChoiceId?: string;
  manualInstruction?: string;
  executed?: boolean;
  effect?: ActionEffectState;
  dispatchedAt?: number;
  lastError?: string;
  payload: ActionConfirmationPayload;
}

export interface ActionConfirmationsState {
  byCardId: Record<string, PendingActionConfirmation>;
  byScopeFingerprint: Record<string, string>;
  byId?: Record<string, PendingActionConfirmation>;
}

export const ActionConfirmationsDoc = defineDoc<ActionConfirmationsState & JsonObject>({
  kind: "kulo.action-confirmations",
  version: 1,
  scope: "session",
  initial: () => ({ byCardId: {}, byScopeFingerprint: {}, byId: {} }) as ActionConfirmationsState & JsonObject,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const scopeKey = (conversationId: number, kind: ActionConfirmationKind, fingerprint: string) => `${conversationId}:${kind}:${fingerprint}`;
const isPendingStatus = (status: PendingActionConfirmation["status"]) => status === "pending_orchestrator" || status === "pending";
const makeId = (conversationId: number, kind: ActionConfirmationKind, fingerprint: string, existing?: PendingActionConfirmation) =>
  `cfm_${hashValue([conversationId, kind, fingerprint, existing ? existing.resolvedAt ?? Date.now() : 0]).slice(0, 24)}`;

export const effectiveConfirmationEffect = (record: Readonly<PendingActionConfirmation>): ActionEffectState =>
  record.effect ?? (record.executed ? "confirmed" : "none");

function findRecord(doc: ActionConfirmationsState | undefined, idOrCardId: string): PendingActionConfirmation | undefined {
  if (!doc) return undefined;
  return doc.byId?.[idOrCardId] ?? doc.byCardId?.[idOrCardId] ?? Object.values(doc.byCardId ?? {}).find((r) => r.id === idOrCardId);
}

function writeRecord(doc: ActionConfirmationsState, record: PendingActionConfirmation): void {
  doc.byId ??= {};
  doc.byId[record.id] = record;
  if (record.cardId) doc.byCardId[record.cardId] = record;
}

function* iterRecords(doc: ActionConfirmationsState | undefined): Generator<PendingActionConfirmation> {
  if (!doc) return;
  const seen = new Set<string>();
  for (const map of [doc.byId, doc.byCardId]) {
    for (const record of Object.values(map ?? {})) {
      if (!record || seen.has(record.id)) continue;
      seen.add(record.id);
      yield record;
    }
  }
}

/** Atomically marks a card-bound confirmation as denied + executed inside an existing durable tx. */
export async function resolveCardConfirmationDeniedInTx(
  tx: Tx, cardId: string, actionId: string,
): Promise<PendingActionConfirmation | undefined> {
  const doc = await tx.doc(ActionConfirmationsDoc);
  const record = doc.byCardId[cardId];
  const logical = record?.status === "pending" ? record.actionMap[actionId] : undefined;
  if (!record || !logical) return undefined;
  Object.assign(record, { status: "denied", selectedChoiceId: logical, resolvedAt: Date.now(), executed: true, effect: "confirmed" });
  writeRecord(doc, record as PendingActionConfirmation & JsonObject);
  return clone(record);
}

export class KuloActionConfirmations {
  readonly #harness: Harness;
  readonly #uiCards: KuloUiCards;

  constructor(options: { harness: Harness; uiCards: KuloUiCards }) {
    this.#harness = options.harness;
    this.#uiCards = options.uiCards;
  }

  #snap(context: Context) { return this.#harness.snapshot(ActionConfirmationsDoc, context); }
  #commit<T>(fn: (doc: ActionConfirmationsState, tx: Tx) => T | Promise<T>, context: Context) {
    return this.#harness.commit(async (tx) => fn(await tx.doc(ActionConfirmationsDoc), tx), context);
  }
  #mutateRecord<T>(idOrCardId: string, fn: (record: PendingActionConfirmation, doc: ActionConfirmationsState) => T, fallback: T, context: Context) {
    return this.#commit((doc) => {
      const record = findRecord(doc, idOrCardId);
      if (!record) return fallback;
      const out = fn(record, doc);
      writeRecord(doc, record as PendingActionConfirmation & JsonObject);
      return out;
    }, context);
  }
  async #saveNewRecord(record: PendingActionConfirmation, context: Context): Promise<void> {
    await this.#commit((doc) => {
      writeRecord(doc, record as PendingActionConfirmation & JsonObject);
      doc.byScopeFingerprint[scopeKey(record.conversationId, record.kind, record.fingerprint)] = record.id;
    }, context);
  }

  async lookup(conversationId: number, kind: ActionConfirmationKind, fingerprint: string, context: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation | undefined> {
    const doc = await this.#snap(context);
    const ref = doc?.byScopeFingerprint?.[scopeKey(conversationId, kind, fingerprint)];
    const record = ref ? findRecord(doc, ref) : undefined;
    return record ? clone(record) : undefined;
  }

  async getById(idOrCardId: string, context: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation | undefined> {
    const record = findRecord(await this.#snap(context), idOrCardId);
    return record ? clone(record) : undefined;
  }

  async getByCardId(cardId: string, context: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation | undefined> {
    const record = (await this.#snap(context))?.byCardId?.[cardId];
    return record ? clone(record) : undefined;
  }

  async listPendingForConversation(conversationId: number, context: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation[]> {
    return [...iterRecords(await this.#snap(context))]
      .filter((r) => r.conversationId === conversationId && isPendingStatus(r.status))
      .map(clone);
  }

  async #showMappedCard(
    cardInput: UiCardInput, logicalIds: readonly string[],
    source: { conversationId: number; callId: string; toolCallId: string; topicId?: string; ticketId?: string },
  ) {
    const card = await this.#uiCards.show(cardInput, compact(source));
    const actionMap: Record<string, string> = {};
    card.actions.forEach((a, i) => { if (logicalIds[i] !== undefined) actionMap[a.id] = logicalIds[i]!; });
    return { card, actionMap };
  }

  async createPendingOrchestratorRequest(params: {
    conversationId: number; kind: ActionConfirmationKind; fingerprint: string; payload: ActionConfirmationPayload;
  }, context: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation> {
    const existing = await this.lookup(params.conversationId, params.kind, params.fingerprint, context);
    if (existing && isPendingStatus(existing.status)) return existing;
    const record: PendingActionConfirmation = {
      id: makeId(params.conversationId, params.kind, params.fingerprint, existing),
      conversationId: params.conversationId, kind: params.kind, fingerprint: params.fingerprint,
      status: "pending_orchestrator", actionMap: {}, createdAt: Date.now(), payload: clone(params.payload),
    };
    await this.#saveNewRecord(record, context);
    return clone(record);
  }

  async attachCardToRequest(
    idOrCardId: string,
    params: { topicId?: string; ticketId?: string; callId: string; cardInput: UiCardInput; logicalIds: readonly string[] },
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<{ confirmation: PendingActionConfirmation; card: UiCardSnapshot | undefined }> {
    const existing = await this.getById(idOrCardId, context);
    if (!existing) throw new Error("未找到对应的待处理请求。");
    if (existing.status === "pending" && existing.cardId) return { confirmation: existing, card: await this.#uiCards.get(existing.cardId) };
    if (existing.status !== "pending_orchestrator") throw new Error("该权限请求已经处理完成。");
    const { card, actionMap } = await this.#showMappedCard(params.cardInput, params.logicalIds, {
      conversationId: existing.conversationId, callId: `confirm:${existing.id}:${params.callId}`,
      toolCallId: params.callId, topicId: params.topicId, ticketId: params.ticketId,
    });
    const updated = await this.#mutateRecord<PendingActionConfirmation | undefined>(existing.id, (live, doc) => {
      if (live.status !== "pending_orchestrator") return undefined;
      Object.assign(live, { cardId: card.cardId, actionMap, status: "pending", manualInstruction: undefined });
      doc.byScopeFingerprint[scopeKey(live.conversationId, live.kind, live.fingerprint)] = live.id;
      return clone(live);
    }, undefined, context);
    if (!updated) {
      await this.#uiCards.settle(card.cardId, { status: "cancelled", resultSummary: "请求已被其他操作处理" });
      return { confirmation: (await this.getById(existing.id, context)) ?? existing, card: await this.#uiCards.get(card.cardId) };
    }
    return { confirmation: updated, card };
  }

  async ensurePendingCard(params: {
    conversationId: number; topicId?: string; ticketId?: string; callId: string; kind: ActionConfirmationKind;
    fingerprint: string; cardInput: UiCardInput; logicalIds: readonly string[]; payload: ActionConfirmationPayload;
  }, context: Context = BACKGROUND_CONTEXT): Promise<{ confirmation: PendingActionConfirmation; card: UiCardSnapshot | undefined }> {
    const existing = await this.lookup(params.conversationId, params.kind, params.fingerprint, context);
    if (existing?.status === "pending" && existing.cardId) return { confirmation: existing, card: await this.#uiCards.get(existing.cardId) };
    if (existing?.status === "pending_orchestrator") return this.attachCardToRequest(existing.id, params, context);
    const id = makeId(params.conversationId, params.kind, params.fingerprint, existing);
    const { card, actionMap } = await this.#showMappedCard(params.cardInput, params.logicalIds, {
      conversationId: params.conversationId, callId: `confirm:${id}`,
      toolCallId: params.callId, topicId: params.topicId, ticketId: params.ticketId,
    });
    const record: PendingActionConfirmation = {
      id, cardId: card.cardId, conversationId: params.conversationId, kind: params.kind,
      fingerprint: params.fingerprint, status: "pending", actionMap, createdAt: Date.now(), payload: clone(params.payload),
    };
    await this.#saveNewRecord(record, context);
    return { confirmation: record, card };
  }

  async resolveFromUiSubmit(
    cardId: string, actionId: string, values?: UiValues, context: Context = BACKGROUND_CONTEXT,
  ): Promise<PendingActionConfirmation | undefined> {
    return this.#commit((doc) => {
      const record = doc.byCardId[cardId];
      const logical = record?.status === "pending" ? record.actionMap[actionId] : undefined;
      if (!record || !logical) return undefined;
      const now = Date.now();
      if (logical === "manual") {
        const instruction = typeof values?.instruction === "string" ? values.instruction.trim() : "";
        const base = clone(record);
        doc.byCardId[cardId] = { ...base, status: "approved", resolvedAt: now, selectedChoiceId: "manual", manualInstruction: instruction, executed: true } as PendingActionConfirmation & JsonObject;
        const live: PendingActionConfirmation = { ...base, actionMap: {}, status: "pending_orchestrator", selectedChoiceId: "manual", manualInstruction: instruction, executed: false };
        delete live.cardId;
        delete live.resolvedAt;
        doc.byId ??= {};
        doc.byId[record.id] = live as PendingActionConfirmation & JsonObject;
        return clone(live);
      }
      record.resolvedAt = now;
      record.selectedChoiceId = logical;
      record.status = record.kind === "external_permission" ? "approved"
        : record.kind === "ticket_decision"
          ? (record.payload.kind === "ticket_decision" && record.payload.options.find((o) => o.id === logical)?.action === "stop" ? "denied" : "approved")
          : (logical === "confirm" ? "approved" : "denied");
      writeRecord(doc, record as PendingActionConfirmation & JsonObject);
      return clone(record);
    }, context);
  }

  async resolveProgrammatically(
    idOrCardId: string,
    resolution: { status: "approved" | "denied"; selectedChoiceId?: string; resultSummary: string; markExecuted?: boolean },
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<PendingActionConfirmation | undefined> {
    let openCardId: string | undefined;
    const resolved = await this.#mutateRecord<PendingActionConfirmation | undefined>(idOrCardId, (record) => {
      if (record.executed || !isPendingStatus(record.status)) return undefined;
      openCardId = record.cardId;
      record.status = resolution.status;
      record.resolvedAt = Date.now();
      if (resolution.selectedChoiceId !== undefined) record.selectedChoiceId = resolution.selectedChoiceId;
      record.executed = resolution.markExecuted ?? true;
      return clone(record);
    }, undefined, context);
    if (resolved && openCardId) {
      await this.#uiCards.settle(openCardId, {
        status: resolution.status === "approved" ? "submitted" : "cancelled",
        resultSummary: resolution.resultSummary,
      });
    }
    return resolved;
  }

  markDispatched(idOrCardId: string, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    return this.#mutateRecord(idOrCardId, (record) => {
      if (["dispatched", "confirmed", "unknown"].includes(effectiveConfirmationEffect(record))) return false;
      record.effect = "dispatched";
      record.dispatchedAt = Date.now();
      delete record.lastError;
      return true;
    }, false, context);
  }

  async markOutcome(
    idOrCardId: string,
    effect: Exclude<ActionEffectState, "none" | "dispatched">,
    lastError?: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    await this.#mutateRecord<void>(idOrCardId, (record) => {
      record.effect = effect;
      if (effect === "confirmed" || effect === "unknown") record.executed = true;
      if (lastError) record.lastError = lastError.slice(0, 400);
      else delete record.lastError;
    }, undefined, context);
  }

  /** Startup/failover recovery: transitions crashed `dispatched` confirmations into `unknown` without auto-replaying. */
  reconcileDispatchedOnStartup(context: Context = BACKGROUND_CONTEXT): Promise<PendingActionConfirmation[]> {
    return this.#commit((doc) => {
      const recovered: PendingActionConfirmation[] = [];
      for (const record of iterRecords(doc)) {
        if (record.effect !== "dispatched") continue;
        record.effect = "unknown";
        record.executed = true;
        record.lastError = "服务重启或切换期间操作状态未决，未自动重放，请先只读核验实际结果。";
        writeRecord(doc, record as PendingActionConfirmation & JsonObject);
        recovered.push(clone(record));
      }
      return recovered;
    }, context);
  }

  async settlePendingForTicket(
    ticketId: string, resultSummary: string,
    options: { excludeKinds?: readonly ActionConfirmationKind[] } = {},
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<number> {
    const excluded = new Set(options.excludeKinds ?? []);
    const openCardIds = new Set<string>();
    const settledIds = new Set<string>();
    await this.#commit(async (doc, tx) => {
      const uiDoc = await tx.doc(UiCardsDoc);
      const now = Date.now();
      for (const record of iterRecords(doc)) {
        const recTicket = "ticketId" in record.payload ? record.payload.ticketId : undefined;
        if (recTicket !== ticketId || excluded.has(record.kind)) continue;
        if (record.status === "denied" && record.executed && record.cardId) {
          const card = uiDoc.cards?.[record.cardId];
          if (card && (card.status === "ready" || card.status === "failed")) openCardIds.add(record.cardId);
          continue;
        }
        if (!isPendingStatus(record.status) || record.executed || effectiveConfirmationEffect(record) !== "none") continue;
        Object.assign(record, { status: "denied", resolvedAt: now, executed: true, effect: "confirmed" });
        if (record.cardId) openCardIds.add(record.cardId);
        settledIds.add(record.id);
        writeRecord(doc, record as PendingActionConfirmation & JsonObject);
      }
    }, context);
    for (const cardId of openCardIds) await this.#uiCards.settle(cardId, { status: "cancelled", resultSummary });
    return settledIds.size;
  }

  markExecuted(idOrCardId: string, context: Context = BACKGROUND_CONTEXT): Promise<void> {
    return this.markOutcome(idOrCardId, "confirmed", undefined, context);
  }
}
