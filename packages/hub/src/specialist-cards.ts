import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantDoc } from "./assistant-state.js";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { buildConfirmCard } from "./action-confirmations.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { EvolverDoc, type EvolverAction, type EvolverCard } from "./evolver-state.js";
import type { backgroundOffer } from "./specialist-models.js";
import { KuloStateDoc } from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";
import { UiCardsDoc, type KuloUiCards } from "./ui-cards.js";

export type Decision =
  | { kind: "background"; offer: NonNullable<ReturnType<typeof backgroundOffer>> }
  | { kind: "evolver"; id: string; revision: number }
  | { kind: "create"; plan: P.ApprovedRecurringPlan; grants: string[]; account?: string; handoffGrant?: string }
  | { kind: "change"; change: P.OngoingTaskActionInput; origin: string; caller: string }
  | { kind: "pause"; changes: { id: string; version: string }[]; until: number; origin: string; caller: string }
  | { kind: "feedback"; sourceEntryId: number; memberId: string; text: string; topicId: string; revision: number };
export type Choice = EvolverAction | "approve";
interface Bound {
  conversationId: number; options: Record<string, Choice>; binding: Decision; expiresAt?: number;
  command?: { id: string; choice: Choice; at: number; summary?: string; failed?: boolean };
}
const DecisionDoc = defineDoc<{ bindings: Record<string, Bound> } & JsonObject>({
  kind: "kulo.specialist_decisions", version: 1, scope: "session", initial: () => ({ bindings: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
const invalid = () => new KuloHttpError(409, "specialist_card_changed", "确认已失效，请在原对话重新核对。");
const labels: Record<Choice, string> = { authorize: "授权", adopt: "采纳", reject: "拒绝", defer: "暂缓", rollback: "回退", approve: "确认" };
const expired = (d: Bound) => d.expiresAt !== undefined && d.expiresAt <= Date.now();
const processing = "已收到，正在核对";

export class SpecialistCards {
  constructor(private readonly harness: Harness, private readonly ui: () => KuloUiCards,
    private readonly apply: (d: Decision, cid: number, choice: Choice) => Promise<string>,
    private readonly redact: (s: string) => string) {}

  publish = async (c: EvolverCard) => {
    await this.show(c.conversationId, { kind: "evolver", id: c.id, revision: c.revision }, c.title, c.summary, c.actions);
  };

  async planCard(requestId: string, cid: number) {
    const doc = await this.harness.snapshot(DecisionDoc, BG);
    return Object.entries(doc?.bindings ?? {}).find(([, b]) => b.conversationId === cid &&
      b.binding.kind === "create" && b.binding.plan.requestId === requestId)?.[0];
  }

  async show(cid: number, binding: Decision, title: string, summary: string, choices: Choice[] = ["approve", "reject"],
    validate?: (tx: Tx) => Promise<void>) {
    const callId = "specialist-" + canonicalFingerprint([binding, cid, choices]);
    const content = this.redact(summary);
    if (content.length > 32_000) throw new KuloHttpError(400, "decision_size", "计划过长，请缩短后再确认。");
    const { input } = buildConfirmCard({
      title, fallbackText: title, manual: false, body: { details: { type: "Text", props: { text: content } } },
      buttons: choices.map((id, i) => ({
        id, kind: id === "reject" ? "cancel" : "submit", label: labels[id], variant: i === 0 ? "primary" : "secondary",
      })),
    });
    const card = await this.ui().show(input, {
      conversationId: cid, callId,
      registerDecision: async (tx, c) => {
        const state = await tx.doc(KuloStateDoc);
        const topicId = state.conversationToTopic?.[String(cid)];
        if (!topicId || state.topics?.[topicId]?.conversationId !== cid) throw invalid();
        if (binding.kind === "feedback" && (state.workspaceAgents?.evolver?.enabled === false ||
            state.workspaceAgents?.evolver?.bindingRevision !== binding.revision)) throw invalid();
        if (binding.kind === "evolver") {
          const run = (await tx.doc(EvolverDoc)).runs[binding.id];
          if (!run || run.revision !== binding.revision || (state.workspaceAgents?.evolver?.enabled === false
            && choices.some(action => action !== "rollback"))) throw invalid();
        }
        const options = Object.fromEntries(c.actions.map((a, i) => [a.id, choices[i]!]));
        (await tx.doc(DecisionDoc)).bindings[c.cardId] = {
          conversationId: cid, binding: cloneDurable(binding), options,
          ...(binding.kind === "evolver" ? {} : { expiresAt: Date.now() + 24 * 3_600_000 }),
        };
      },
    }, validate);
    if (!choices.length) await this.ui().settle(card.cardId, { status: "submitted", resultSummary: "已记录" });
    return card.cardId;
  }

  async submit(input: P.UiActionInput, card: P.UiCardSnapshot) {
    let admitted: Bound | undefined;
    const cid = card.originConversationId;
    const receipt = await this.ui().submit(input, { conversationId: cid }, {
      localDecision: true,
      beforeConversationSubmit: async (tx, { action }) => {
        const b = (await tx.doc(DecisionDoc)).bindings[input.cardId];
        if (!b || b.command || b.conversationId !== cid || expired(b)) throw invalid();
        const choice = b.options[action.id];
        if (!choice || !Object.hasOwn(b.options, action.id)) throw invalid();
        b.command = { id: input.commandId, choice, at: Date.now() };
        admitted = cloneDurable(b);
        return { resultSummary: processing };
      },
    });
    if (admitted) await this.#run(input.cardId, admitted);
    const latest = await this.ui().get(input.cardId);
    return latest ? { ...receipt, card: latest, status: latest.status, revision: latest.revision } : receipt;
  }

  async #run(id: string, d: Bound) {
    if (!d.command) return;
    let summary: string, failed = false;
    try {
      summary = await this.apply(d.binding, d.conversationId, d.command.choice);
    } catch (e) {
      failed = true;
      summary = this.redact(e instanceof KuloHttpError ? e.message : "未能核实操作结果，请在原对话查询状态。");
      if (!(e instanceof KuloHttpError)) console.error("[Kulo decision]", this.redact(String(e)));
    }
    await this.harness.commit(async tx => {
      const cmd = (await tx.doc(DecisionDoc)).bindings[id]?.command;
      if (cmd) Object.assign(cmd, { summary, failed });
    }, BG);
    await this.ui().finishDecision(id, summary, failed);
  }

  async invalidateGrants() {
    await this.harness.commit(async tx => {
      const doc = await tx.doc(DecisionDoc);
      const assistant = await tx.doc(AssistantDoc);
      if (assistant.backgroundModel.mode === "off") {
        assistant.backgroundModel.revision++;
        assistant.revision++;
      }
      for (const b of Object.values(doc.bindings)) {
        if (!b.command && !(b.binding.kind === "evolver" && Object.values(b.options).includes("rollback"))) b.expiresAt = 0;
      }
    }, BG);
    await this.reconcile();
  }

  async reconcile(startup = false) {
    const [doc, runs, state, assistant] = await Promise.all([this.harness.snapshot(DecisionDoc, BG), this.harness.snapshot(EvolverDoc, BG),
      this.harness.snapshot(KuloStateDoc, BG), this.harness.snapshot(AssistantDoc, BG)]);
    const interrupted = startup && await this.harness.snapshot(UiCardsDoc, BG);
    for (const [id, b] of Object.entries(doc?.bindings ?? {})) {
      if (b.command) {
        if (interrupted && interrupted.cards[id]?.resultSummary === processing) {
          // The effect and its receipt may already have committed. Repair the
          // displayed result without executing the action again.
          await this.ui().finishDecision(id, b.command.summary ?? "确认时服务中断，请核对原计划或复盘记录。",
            b.command.failed ?? true);
        }
        continue;
      }
      const d = b.binding;
      if (expired(b) || (d.kind === "background" && assistant?.backgroundModel?.revision !== d.offer.revision) ||
          (d.kind === "evolver" && runs?.runs[d.id]?.revision !== d.revision) ||
          (d.kind === "feedback" && (state?.workspaceAgents?.evolver?.enabled === false ||
            state?.workspaceAgents?.evolver?.bindingRevision !== d.revision))) {
        await this.ui().settle(id, { status: "cancelled", resultSummary: "确认已失效" });
      }
    }
  }

  removeCards = async (ids: readonly string[]) => {
    const wanted = new Set(ids);
    const doc = await this.harness.snapshot(DecisionDoc, BG);
    for (const [id, b] of Object.entries(doc?.bindings ?? {})) {
      if (b.binding.kind === "evolver" && wanted.has(b.binding.id)) await this.ui().eraseDecision(id);
    }
  };
}
