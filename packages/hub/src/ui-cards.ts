import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { defineDoc, defineEntry, type ConversationId as ConvId, type Harness, type JsonObject, type SubmissionId, type Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AttachmentReceipt } from "./attachment-delivery.js";
import { kset, safeInt, sha256, vals } from "./capability-helpers.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { compact } from "./core/validation.js";
import { shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import { ProjectError } from "./projects.js";
import { KuloStateDoc } from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { workspaceSpeakerEnabled } from "./workspace-system-agents.js";

type Card = P.UiCardSnapshot;
type Att = P.ChatAttachment;
type Src = UiCardSource;
type ImpFn = () => Promise<Att>;
type FinFn = (tx: Tx, a: Att) => Promise<void | { receipt?: AttachmentReceipt; duplicate?: Att; asset?: Att }>;
const MEDIA = kset("image audio video file");

export const isNativeInputCard = (id: string) => id.startsWith("uic_input_");
export const isServiceCard = (id: string) => id.startsWith("uic_service_");
export interface UiCardSource {
  nativeInput?: true; conversationId: number; callId: string; toolCallId?: string; topicId?: string; ticketId?: string;
  initialRevision?: number;
  registerDecision?: (tx: Tx, card: Card) => Promise<void>;
  registerConfirmation?: (tx: Tx, card: Card) => Promise<void>;
}
export interface UiAssetPublicationInput { path: string; envId?: string; assetId?: string; name?: string; mimeType?: string; caption?: string; ticketId?: string }
export interface UiDiagramPublicationInput { title: string; svg: string; fallbackText: string; caption?: string; motion?: P.DiagramMotionMode; allowGeometryWarnings?: boolean }
export interface ContentPublicationData {
  workspaceAuthor?: P.WorkspaceAuthor; workspaceSourceEntryId?: number;
  assignmentDelivery?: { id: string; recipient: string; digests: string[]; supersedes?: number };
  speech?: P.SpeechSegment; responseId?: number; parts: P.MessagePart[]; fallbackText: string; createdAt?: number; source?: { conversationId: number; callId: string }; delivery?: AttachmentReceipt }
export const ContentPublicationEntry = defineEntry<ContentPublicationData & JsonObject>("kulo.content_publication");
export const UiActionEntry = defineEntry<JsonObject>("kulo.ui_action");
export { KuloUserEntry };
type Op = { fingerprint: string; result: { kind: "card"; card: Card } | { kind: "asset"; asset: Att } | { kind: "device-invitation" } };
export type UiSubmitOutcome = { ok: true; receipt: P.UiActionReceipt } | { ok: false; error: { code: string; message: string; status: number; card: Card } };
type Outcome = UiSubmitOutcome;
export interface UiCardsState {
  namespace?: string; cards: Record<string, Card>; operations: Record<string, Op>;
  projectScopes?: Record<string, string>;
  receipts: Record<string, { fingerprint: string; outcome: Outcome }>; publicationFailures?: Record<string, string>;
}
export const UiCardsDoc = defineDoc<UiCardsState & JsonObject>({
  kind: "kulo.ui-cards", version: 1, scope: "session",
  initial: () => ({ namespace: randomUUID(), cards: {}, operations: {}, receipts: {} }) as UiCardsState & JsonObject,
  checkpointWhen: (_v, _o, i) => i.deltasSinceBase >= 32,
});
type CardSettlement = { status: "submitted" | "cancelled"; resultSummary: string; committedState?: P.UiValues };

export async function settleUiCardInTx(tx: Tx, id: string, result: CardSettlement): Promise<Card | undefined> {
  const doc = await tx.doc(UiCardsDoc), cur = doc.cards[id];
  if (!cur || (cur.status !== "ready" && cur.status !== "failed")) return cur ? clone(cur) : undefined;
  const cs = result.committedState ? P.validateUiValues(P.getUiSpecFields(cur.spec), result.committedState, false) : clone(cur.committedState);
  const card: Card = { ...clone(cur), revision: cur.revision + 1, status: result.status, committedState: cs, resultSummary: result.resultSummary };
  doc.cards[id] = clone(card);
  return clone(card);
}

export class UiCardError extends Error {
  override readonly name = "UiCardError";
  readonly card?: Card;
  constructor(readonly code: string, message: string, readonly status = 400, card?: Card) {
    super(message);
    if (card) this.card = clone(card);
  }
}
function fail(code: string, msg: string, status = 400, card?: Card): never {
  throw new UiCardError(code, msg, status, card);
}
export async function cardProjectScope(tx: Tx, cid: number, card?: Card) {
  const st = await tx.doc(KuloStateDoc);
  const tid = st.conversationToTopic?.[String(cid)];
  const t = tid ? st.topics?.[tid] : vals(st.topics).find((topic) => topic.conversationId === cid);
  if ((tid && t?.conversationId !== cid) || t?.deletedAt != null) fail("topic_deleted", "会话已删除。", 404, card);
  if (t?.archived) fail("topic_archived", "会话已归档，请还原后再操作卡片。", 409, card);
  const expected = card ? (await tx.doc(UiCardsDoc)).projectScopes?.[card.cardId] ?? null : undefined;
  return chatProjectScope(tx, t ?? {}, undefined, expected);
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (!v || typeof v !== "object") return JSON.stringify(v);
  const r = v as Record<string, unknown>;
  return `{${Object.keys(r).sort().filter((k) => r[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(r[k])}`).join(",")}}`;
}
const hash = (v: unknown) => sha256(canonical(v));
const srcKey = (s: Src) => `call_${hash(s.toolCallId ? [s.conversationId, s.callId, s.toolCallId] : [s.conversationId, s.callId])}`;
const appendPub = (tx: Tx, s: Src, parts: P.MessagePart[], fallbackText: string, delivery?: AttachmentReceipt) => tx.appendEntry(ContentPublicationEntry, s.conversationId as ConvId, {
  data: { parts, fallbackText, createdAt: Date.now(), ...(delivery && { delivery }), ...(s.toolCallId ? { source: { conversationId: s.conversationId, callId: s.toolCallId } } : {}) } as ContentPublicationData & JsonObject,
});
function checkSource(s: Src) {
  if (!safeInt(s.conversationId, 0) || typeof s.callId !== "string" || !s.callId || s.callId.length > 240) fail("invalid_ui_source", "卡片来源无效。");
}
function parseCard(raw: unknown): P.UiCardInput {
  try {
    return P.validateUiCardInput(raw);
  } catch (e) {
    fail("invalid_ui_spec", e instanceof Error ? e.message : "卡片格式无效。");
  }
}
const bound = (fn: (a: number, b: number) => number, a?: number, b?: number) => (a == null ? b : b == null ? a : fn(a, b));
function actionFields(base: P.UiFieldDefinition[], act: P.UiActionDefinition): P.UiFieldDefinition[] {
  return base.map((f) => {
    const d = act.fields?.find((i) => i.name === f.name);
    if (!d) return clone(f);
    const options = f.options && d.options ? f.options.filter((v) => d.options!.includes(v)) : f.options;
    if (options && !options.length) fail("invalid_ui_spec", "选项约束没有可用值。");
    const min = bound(Math.max, f.min, d.min);
    const max = bound(Math.min, f.max, d.max);
    if (min != null && max != null && min > max) fail("invalid_ui_spec", "字段范围没有可用值。");
    const maxLength = f.maxLength == null && d.maxLength == null ? undefined : Math.min(f.maxLength ?? 32_000, d.maxLength ?? 32_000);
    return compact({ ...f, label: d.label || f.label, required: Boolean(f.required || d.required), min, max, maxLength, options });
  });
}
function normalize(i: P.UiCardInput, id: string): Pick<Card, "title" | "spec" | "actions" | "committedState"> {
  const spec = clone(i.spec);
  const fs = P.getUiSpecFields(spec);
  const als = new Map(i.actions.map((a) => [a.id, `uia_${hash([id, a.id]).slice(0, 32)}`]));
  const actions = i.actions.map((a) => ({ ...clone(a), id: als.get(a.id)!, fields: a.kind === "submit" ? actionFields(fs, a) : [] }));
  for (const el of vals(spec.elements)) if (el.type === "Button") el.props.actionId = als.get(String(el.props.actionId))!;
  try {
    return { title: i.title, spec, actions, committedState: P.validateUiValues(fs, spec.state?.values ?? {}, false) };
  } catch (e) {
    fail("invalid_ui_spec", e instanceof Error ? e.message : "初始输入无效。");
  }
}
export interface UiSubmitOptions {
  localDecision?: true;
  directStop?: true;
  beforeConversationSubmit?: (tx: Tx, c: { card: Card; action: P.UiActionDefinition; values: P.UiValues }) => Promise<{
    resultSummary?: string; systemEffect?: JsonObject; settledLocally?: true; cancelled?: true;
    declineAttempt?: { code: string; message: string; status: number };
  } | void>;
  afterSubmitBeforeAcpTurn?: (receipt: P.UiActionReceipt) => Promise<void>;
  commitRunner?: (work: (tx: Tx) => Promise<UiSubmitOutcome>) => Promise<UiSubmitOutcome>;
}
export interface AcpMainBrainCardTurnInput {
  topicId: string; conversationId: number; inputEntryId?: number; promptText: string; requestId?: string; whenBusy?: "steer" | "followUp"; receivedAt?: number;
  expectedProjectScope?: string | null; expectedAssistantRevision?: number;
}
export interface KuloUiCardsOptions {
  harness: Harness; onChange?: (c: Card) => void | Promise<void>; validateAssetReferences?: (spec: P.UiSpec, s: Src) => void;
  isAcpMainBrainActive?: () => boolean; onAcpMainBrainCardTurn?: (i: AcpMainBrainCardTurnInput) => void;
}
export class KuloUiCards {
  readonly #h: KuloUiCardsOptions;
  readonly #imps = new Map<string, { fp: string; p: Promise<Att> }>();
  constructor(host: KuloUiCardsOptions) { this.#h = host; }
  #snap = () => this.#h.harness.snapshot(UiCardsDoc, BG);
  #tx = <T>(fn: (tx: Tx) => Promise<T>) => this.#h.harness.commit(fn, BG);
  async snapshot(cid: number): Promise<Card[]> { return clone(vals((await this.#snap())?.cards).filter((c) => c.originConversationId === cid)); }
  async get(id: string): Promise<Card | undefined> {
    const c = (await this.#snap())?.cards[id];
    return c ? clone(c) : undefined;
  }
  async showDeviceInvitation(hubId: string, hubName: string, s: Src) {
    checkSource(s);
    const k = srcKey(s);
    const fp = hash({ type: "device-invitation", hubId });
    await this.#tx(async (tx) => {
      const doc = await tx.doc(UiCardsDoc);
      if (doc.operations[k]) return void this.#prior(doc.operations[k], fp, "device-invitation");
      const part: P.MessagePart = { partId: `invite:${k}`, type: "device-invitation", hubId, hubName };
      await appendPub(tx, s, [part], P.messagePartFallback(part));
      doc.operations[k] = { fingerprint: fp, result: { kind: "device-invitation" } };
    });
  }
  async #commitCard<T extends Card | undefined>(work: (tx: Tx, doc: UiCardsState, mark: () => void) => Promise<T>): Promise<T> {
    let chg = false;
    const res = await this.#tx(async (tx) => work(tx, await tx.doc(UiCardsDoc), () => void (chg = true)));
    if (chg && res) await this.#h.onChange?.(clone(res));
    return (res ? clone(res) : res) as T;
  }
  #upsertCard(s: Src, fp: string, build: (tx: Tx, doc: UiCardsState) => Promise<Card>): Promise<Card> {
    const k = srcKey(s);
    return this.#commitCard(async (tx, doc, mark) => {
      if (doc.operations[k]) return clone(this.#prior(doc.operations[k], fp, "card"));
      const card = await build(tx, doc);
      doc.cards[card.cardId] = clone(card);
      doc.operations[k] = { fingerprint: fp, result: { kind: "card", card: clone(card) } };
      if (card.status === "ready") mark();
      return card;
    });
  }
  show(raw: P.UiCardInput, s: Src, assertOrigin?: (tx: Tx) => Promise<void>): Promise<Card> {
    checkSource(s);
    const i = parseCard(raw);
    return this.#upsertCard(s, hash({ type: "show", input: i }), async (tx, doc) => {
      await assertOrigin?.(tx);
      doc.namespace ??= randomUUID();
      const prefix = s.registerDecision ? "service_" : s.nativeInput ? "input_" : s.registerConfirmation ? "confirm_" : "";
      const cardId = `uic_${prefix}${hash(s.toolCallId ? [doc.namespace, s.conversationId, s.callId, s.toolCallId] : [doc.namespace, s.conversationId, s.callId]).slice(0, 32)}`;
      const scope = await cardProjectScope(tx, s.conversationId);
      if (scope) {
        doc.projectScopes ??= {};
        doc.projectScopes[cardId] = scope;
      }
      const vs = normalize(i, cardId);
      this.#h.validateAssetReferences?.(vs.spec, s);
      const initialRevision = s.initialRevision !== undefined && safeInt(s.initialRevision, 1) ? s.initialRevision : 1;
      const card: Card = compact({
        cardId, schemaVersion: 1 as const, catalogVersion: 1 as const, revision: initialRevision, ...vs,
        status: "ready" as const, originConversationId: s.conversationId, topicId: s.topicId, ticketId: s.ticketId,
      });
      const fb = i.fallbackText?.trim() || i.title;
      await s.registerConfirmation?.(tx, card);
      if (card.status === "ready") {
        card.sourceEntryId = Number((await appendPub(tx, s, [{ partId: `${cardId}:ui`, type: "ui", cardId, fallbackText: fb }], fb)).id);
      }
      await s.registerDecision?.(tx, card);
      return card;
    });
  }
  update(raw: P.UiCardInput & { cardId: string; revision: number }, s: Src): Promise<Card> {
    checkSource(s);
    const { cardId, revision, ...def } = raw;
    if (typeof cardId === "string" && (isServiceCard(cardId) || cardId.startsWith("uic_confirm_"))) fail("content_scope_denied", "系统确认内容不能替换。", 403);
    if (typeof cardId === "string" && isNativeInputCard(cardId)) fail("content_scope_denied", "原生问题不能替换。", 403);
    if (typeof cardId !== "string" || !safeInt(revision, 1)) fail("invalid_ui_revision", "卡片版本无效。");
    const i = parseCard(def);
    return this.#upsertCard(s, hash({ type: "update", cardId, revision, input: i }), async (tx, doc) => {
      const cur = this.#scope(doc.cards[cardId], s.conversationId);
      await cardProjectScope(tx, s.conversationId, cur);
      if (cur.revision !== revision || cur.status !== "ready") fail("ui_revision_conflict", "卡片已更新，请查看最新内容。", 409, cur);
      const card: Card = { ...clone(cur), ...normalize(i, cardId), revision: revision + 1 };
      this.#h.validateAssetReferences?.(card.spec, s);
      return card;
    });
  }
  async hasCommandReceipt(cid: number, commandId: string): Promise<boolean> {
    return Boolean((await this.#snap())?.receipts[`command_${hash([cid, commandId])}`]);
  }
  async canSubmitPreflight(raw: P.UiActionInput, actor: { conversationId: number; localDecision?: true }): Promise<"ready" | "fallback"> {
    const p = P.UiActionInputSchema.safeParse(raw);
    if (!p.success || isServiceCard(p.data.cardId) !== !!actor.localDecision || isNativeInputCard(p.data.cardId)) return "fallback";
    const { cardId, commandId, revision, actionId, values } = p.data, cid = actor.conversationId;
    const doc = await this.#snap(), cur = doc?.cards[cardId];
    if (!cur || cur.originConversationId !== cid || doc?.receipts[`command_${hash([cid, commandId])}`]) return "fallback";
    if (cur.revision !== revision || cur.status !== "ready") return "fallback";
    const act = cur.actions.find((i) => i.id === actionId);
    return act && P.validateUiActionValues(act, values).success ? "ready" : "fallback";
  }
  async notifyCardChanged(card: Card | undefined): Promise<void> {
    if (!card) return;
    await Promise.resolve(this.#h.onChange?.(clone(card))).catch(() => {});
  }
  settleInTx(tx: Tx, id: string, result: CardSettlement) {
    return settleUiCardInTx(tx, id, result);
  }
  async submit(raw: P.UiActionInput, actor: { conversationId: number }, opts?: UiSubmitOptions): Promise<P.UiActionReceipt> {
    const p = P.UiActionInputSchema.safeParse(raw);
    if (!p.success) fail("invalid_ui_action", "卡片操作格式无效。");
    const { cardId, commandId, revision, actionId, values } = p.data;
    if (isServiceCard(cardId) !== !!opts?.localDecision) fail("content_scope_denied", "请在原确认卡提交决定。", 403);
    if (isNativeInputCard(cardId)) fail("content_scope_denied", "请在原问题中提交回答。", 403);
    const cid = actor.conversationId;
    const conv = await this.#h.harness.conversation(cid as ConvId, BG);
    if (!conv) fail("ui_card_not_found", "卡片所在对话不存在。", 404);
    const fp = hash(p.data);
    const cmdKey = `command_${hash([cid, commandId])}`;
    let chg = false;
    let acp: { topicId: string; subId: SubmissionId; promptText: string; requestId: string; receivedAt: number; projectScope: string | null; assistantRevision: number } | undefined;
    const runCommit = opts?.commitRunner ?? ((fn: (tx: Tx) => Promise<Outcome>) => this.#tx<Outcome>(fn));
    const out = await runCommit(async (tx) => {
      const [doc, st] = await Promise.all([tx.doc(UiCardsDoc), tx.doc(KuloStateDoc)]);
      const cur = this.#scope(doc.cards[cardId], cid);
      const pr = doc.receipts[cmdKey];
      if (pr) {
        if (pr.fingerprint !== fp) fail("ui_command_conflict", "同一操作编号不能提交不同内容。", 409, cur);
        return pr.outcome.ok ? { ok: true, receipt: { ...clone(pr.outcome.receipt), deduplicated: true } } : clone(pr.outcome);
      }
      const tid = st.conversationToTopic?.[String(cid)];
      let projectScope: string | null | undefined;
      try {
        projectScope = await cardProjectScope(tx, cid, cur);
      } catch (err) {
        // A direct stop can settle locally without sending the stale form to a model.
        if (!(err instanceof ProjectError) || !opts?.directStop || !opts.beforeConversationSubmit) throw err;
      }
      const rej = (code: string, message: string, status: number): Outcome => {
        const err: Outcome = { ok: false, error: { code, message, status, card: clone(cur) } };
        doc.receipts[cmdKey] = { fingerprint: fp, outcome: clone(err) };
        return err;
      };
      if (cur.revision !== revision || cur.status !== "ready") return rej("ui_revision_conflict", "卡片已更新，请查看最新内容。", 409);
      const act = cur.actions.find((i) => i.id === actionId);
      if (!act) return rej("invalid_ui_action", "卡片操作不存在。", 400);
      const vr = P.validateUiActionValues(act, values);
      if (!vr.success) return rej("invalid_ui_values", vals(vr.errors).join("；"), 400);
      const cancel = act.kind === "cancel";
      const card: Card = {
        ...clone(cur), revision: cur.revision + 1, status: cancel ? "cancelled" : "submitted",
        committedState: clone(cancel ? cur.committedState : vr.data), resultSummary: cancel ? "已取消" : "已提交给 Agent",
      };
      const hk = await opts?.beforeConversationSubmit?.(tx, { card: clone(card), action: clone(act), values: clone(vr.data) });
      // Remember this attempt without consuming the card. Replaying the
      // same command cannot reopen an owner prompt or authorize a change.
      if (hk?.declineAttempt) return rej(hk.declineAttempt.code, hk.declineAttempt.message, hk.declineAttempt.status);
      if (hk?.settledLocally && hk.cancelled) card.status = "cancelled";
      if (hk?.resultSummary) card.resultSummary = hk.resultSummary;
      const receipt: P.UiActionReceipt = { commandId, cardId, revision: card.revision, status: card.status, card: clone(card) };
      doc.cards[cardId] = clone(card);
      doc.receipts[cmdKey] = { fingerprint: fp, outcome: { ok: true, receipt: clone(receipt) } };
      chg = true;
      if (projectScope === undefined || opts?.localDecision || hk?.settledLocally) return { ok: true, receipt };
      if (tid && !workspaceSpeakerEnabled(st, st.topics?.[tid])) {
        fail("workspace_agent_disabled", "该 Agent 已关闭，无法提交。", 409, cur);
      }
      const body = compact({
        type: "kulo.ui.action", schemaVersion: 1, cardId, revision, title: card.title,
        action: { id: act.id, label: act.label, kind: act.kind }, values: vr.data, commandId, systemEffect: hk?.systemEffect,
      });
      const text = JSON.stringify(body);
      const isAcp = shouldSubmitAsContextOnlyWrite(Boolean(this.#h.isAcpMainBrainActive?.()), cid, st);
      const assistantRevision = (tid ? st.topics?.[tid]?.assistantRevision : undefined) ?? 0;
      const reqId = `kulo:ui-action:${cid}:${commandId}`;
      const at = Date.now();
      const entry = { kind: KuloUserEntry.kind, data: { kuloContentVersion: 1, text, attachments: [], projectScope, assistantRevision,
        ...(isAcp ? { requestId: reqId, createdAt: at } : {}) } };
      const subId = await conv.admit(tx, isAcp
        ? { type: "write", requestId: reqId, entry: { ...entry, model: [{ role: "user", content: text, timestamp: at }] } }
        : { type: "input", content: text, whenBusy: "followUp", entry });
      await tx.appendEntry(UiActionEntry, cid as ConvId, { data: { ...body, submissionId: Number(subId), receipt: clone(receipt) } as unknown as JsonObject });
      if (isAcp) acp = { topicId: tid ?? "root", subId, promptText: text, requestId: reqId, receivedAt: at, projectScope, assistantRevision };
      return { ok: true, receipt };
    });
    if (!out.ok) fail(out.error.code, out.error.message, out.error.status, out.error.card);
    if (chg && out.receipt.card) await this.notifyCardChanged(out.receipt.card);
    if (opts?.afterSubmitBeforeAcpTurn) await opts.afterSubmitBeforeAcpTurn(clone(out.receipt));
    if (acp) {
      const rec = await (await this.#h.harness.submission(acp.subId, BG).catch(() => undefined))?.status(BG).catch(() => undefined);
      try {
        this.#h.onAcpMainBrainCardTurn?.(compact({
          topicId: acp.topicId, conversationId: cid, inputEntryId: rec?.status === "done" && rec.entry != null ? Number(rec.entry) : undefined,
          promptText: acp.promptText, requestId: acp.requestId, whenBusy: "followUp" as const, receivedAt: acp.receivedAt,
          expectedProjectScope: acp.projectScope, expectedAssistantRevision: acp.assistantRevision,
        }));
      } catch { /* post-commit notification failure must never revert committed UI card */ }
    }
    return clone(out.receipt);
  }
  settle(id: string, r: { status: "submitted" | "cancelled"; resultSummary: string; committedState?: P.UiValues }): Promise<Card | undefined> {
    return this.#commitCard(async (tx, doc, mark) => {
      const prevRev = doc.cards[id]?.revision;
      const card = await this.settleInTx(tx, id, r);
      if (card && prevRev !== undefined && card.revision !== prevRev) mark();
      return card;
    });
  }
  async hasPublishedOperation(s: Src, vis: "chat" | "review" = "chat") {
    checkSource(s);
    return Boolean((await this.#snap())?.operations[vis === "review" ? `review:${srcKey(s)}` : srcKey(s)]);
  }

  finishConfirmation(id: string, summary: string) {
    return this.#commitCard(async (_tx, doc, mark) => {
      const card = doc.cards[id];
      if (!card || !id.startsWith("uic_confirm_") || card.status !== "submitted") return;
      card.resultSummary = summary;
      card.revision++;
      mark();
      return clone(card);
    });
  }

  finishDecision(id: string, summary: string, failed: boolean) {
    return this.#commitCard(async (_tx, doc, mark) => {
      const card = doc.cards[id];
      if (!card || !isServiceCard(id) || card.status === "ready") return;
      card.resultSummary = summary;
      card.revision++;
      if (failed) card.status = "failed";
      mark();
      return clone(card);
    });
  }

  eraseDecision(id: string) {
    return this.#commitCard(async (_tx, doc, mark) => {
      if (!isServiceCard(id) || !doc.cards[id]) return;
      const erase = (c?: Card) => {
        if (c?.cardId !== id) return;
        const title = "相关案例已删除";
        c.title = title;
        c.spec = { root: "root", elements: { root: { type: "Card", props: { title }, children: [] } } };
        c.actions = [];
        c.revision++;
        c.status = "cancelled";
        c.resultSummary = title;
      };
      erase(doc.cards[id]);
      for (const op of vals(doc.operations)) if (op.result.kind === "card") erase(op.result.card);
      for (const { outcome } of vals(doc.receipts)) erase(outcome.ok ? outcome.receipt.card : outcome.error.card);
      mark();
      return clone(doc.cards[id]);
    });
  }
  stageAsset(i: UiAssetPublicationInput, s: Src, imp: ImpFn, fin?: FinFn) { return this.publishAsset(i, s, imp, fin, "review"); }
  async #publishManaged(
    k: string, fp: string, s: Src, imp: ImpFn, ok: (a: Att) => boolean, errMsg: string,
    pub: ((a: Att, partId: string) => { part: P.MessagePart; fb: string }) | undefined, fin?: FinFn, pfx = "asset",
  ): Promise<Att> {
    checkSource(s);
    const doc = await this.#snap();
    if (doc?.operations[k]) return this.#prior(doc.operations[k], fp, "asset");
    const act = this.#imps.get(k);
    if (act) {
      if (act.fp !== fp) fail("ui_call_conflict", "同一工具调用不能发布不同内容。", 409);
      return clone(await act.p);
    }
    const partId = `${pfx}_${hash([s.conversationId, s.callId]).slice(0, 32)}`;
    const p = (async () => {
      const a = await imp();
      if (!a?.id || !a.url.startsWith("/api/uploads/") || !ok(a)) fail("invalid_published_asset", errMsg);
      return this.#tx(async (tx) => {
        const d = await tx.doc(UiCardsDoc);
        if (d.operations[k]) return this.#prior(d.operations[k], fp, "asset");
        const delivery = await fin?.(tx, a);
        const resolved = delivery?.asset ?? a;
        if (pub && !delivery?.duplicate) {
          const x = pub(resolved, partId);
          await appendPub(tx, s, [x.part], x.fb, delivery?.receipt);
        }
        const asset = delivery?.duplicate ?? resolved;
        d.operations[k] = { fingerprint: fp, result: { kind: "asset", asset: clone(asset) } };
        return clone(asset);
      });
    })();
    this.#imps.set(k, { fp, p });
    try {
      return clone(await p);
    } finally {
      this.#imps.delete(k);
    }
  }
  publishAsset(i: UiAssetPublicationInput, s: Src, imp: ImpFn, fin?: FinFn, vis: "chat" | "review" = "chat"): Promise<Att> {
    checkSource(s);
    if (typeof i.path !== "string" || !i.path.trim() || i.path.length > 4096 || (i.name?.length ?? 0) > 240 || (i.mimeType?.length ?? 0) > 120 || (i.caption?.length ?? 0) > 2000) {
      fail("invalid_asset_publication", "资源参数无效。");
    }
    const pub = vis === "chat" ? (a: Att, partId: string) => ({ part: compact({ partId, type: a.kind, assetId: a.id, asset: clone(a), caption: i.caption }), fb: i.caption || a.name }) : undefined;
    return this.#publishManaged(vis === "review" ? `review:${srcKey(s)}` : srcKey(s), hash({ type: vis === "review" ? "stage" : "publish", input: i }), s, imp, (a) => MEDIA.has(a.kind), "资源导入没有返回受管附件。", pub, fin);
  }
  publishDiagram(i: { title: string; svg: string; fallbackText: string; caption?: string; motion: P.DiagramMotionMode }, s: Src, imp: ImpFn, fin?: FinFn): Promise<Att> {
    const pub = (a: Att, partId: string) => ({ part: compact({ partId, type: "file" as const, assetId: a.id, asset: clone(a), fallbackText: i.fallbackText, caption: i.caption }), fb: `${i.title}\n${i.fallbackText}` });
    return this.#publishManaged(`diagram:${srcKey(s)}`, hash({ type: "diagram", ...i }), s, imp, (a) => a.kind === "file" && a.presentation === "diagram", "图示资源导入无效。", pub, fin, "diagram");
  }
  async publishAssetFailure(s: Src, msg: string, md = msg) {
    checkSource(s);
    await this.#tx(async (tx) => {
      const doc = await tx.doc(UiCardsDoc);
      const k = srcKey(s);
      if (doc.publicationFailures?.[k]) return;
      doc.publicationFailures ??= {};
      doc.publicationFailures[k] = msg;
      await appendPub(tx, s, [{ partId: `asset-failure:${k}`, type: "markdown", text: md }], msg);
    });
  }
  #scope(card: Card | undefined, cid: number): Card {
    if (!card || card.originConversationId !== cid) fail("ui_card_not_found", "卡片不存在。", 404);
    return card;
  }
  #prior(op: Op, fp: string, kind: "card"): Card;
  #prior(op: Op, fp: string, kind: "asset"): Att;
  #prior(op: Op, fp: string, kind: "device-invitation"): void;
  #prior(op: Op, fp: string, kind: Op["result"]["kind"]) {
    if (op.fingerprint !== fp || op.result.kind !== kind) fail("ui_call_conflict", kind === "card" ? "同一工具调用不能提交不同内容。" : "同一工具调用不能发布不同内容。", 409);
    if (op.result.kind === "card") return clone(op.result.card);
    if (op.result.kind === "asset") return clone(op.result.asset);
  }
}
