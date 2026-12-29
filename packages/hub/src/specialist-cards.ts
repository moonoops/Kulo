import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantDoc } from "./assistant-state.js";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { buildConfirmCard } from "./action-confirmations.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import type { DecisionOperation } from "./customization-owner.js";
import type { ConfirmDecision } from "./settings-owner.js";
import { evolverDraftBinding, acceptsDecision, canPublishReview, makeEvolverCard, EvolverDoc, type EvolverAction, type EvolverCard } from "./evolver-state.js";
import { deliveryReplyChars, deliveryReplyLimit, reviewLimit, type ObservationDecision } from "./evolver-observation.js";
import { KuloSettingsDoc } from "./settings.js";
import { backgroundOffer, matchesBackgroundOffer, safeBackground } from "./specialist-models.js";
import { KuloStateDoc } from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";
import { UiCardsDoc, type KuloUiCards } from "./ui-cards.js";

export type SourceTrialDecision = {
  kind: "source_trial"; id: string; sourceEntryId: number; binding: string; expiresAt: number;
  attachment?: { asset: string; digest: string };
  build?: P.TrialBuild;
  change?: { trialId: string; action: Exclude<P.SourceCopyAction, "source_status"> };
  phase: "review" | "running" | "completed" | "failed" | "interrupted" | "cancelled"; summary: string;
};

export type Decision =
  | SourceTrialDecision
  | ObservationDecision
  | { kind: "background"; offer: NonNullable<ReturnType<typeof backgroundOffer>> }
  | { kind: "evolver"; id: string; revision: number; proof?: string }
  | { kind: "create"; plan: P.ApprovedRecurringPlan; grants: string[]; account?: string; handoffGrant?: string }
  | { kind: "change"; change: P.OngoingTaskActionInput; origin: string; caller: string }
  | { kind: "pause"; changes: { id: string; version: string }[]; until: number; origin: string; caller: string }
  | { kind: "feedback"; sourceEntryId: number; memberId: string; text: string; topicId: string; revision: number };
export type Choice = EvolverAction | "approve";
interface Bound {
  conversationId: number; options: Record<string, Choice>; binding: Decision; expiresAt?: number;
  reviewError?: string;
  command?: { id: string; choice: Choice; at: number; principal?: string; summary?: string; failed?: boolean };
}
const DecisionDoc = defineDoc<{ bindings: Record<string, Bound> } & JsonObject>({
  kind: "kulo.specialist_decisions", version: 1, scope: "session", initial: () => ({ bindings: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
const invalid = () => new KuloHttpError(409, "specialist_card_changed", "确认已失效，请在原对话重新核对。");
const labels: Record<Choice, string> = { authorize: "授权", adopt: "采纳", reject: "拒绝", defer: "暂缓", rollback: "回退", approve: "确认", stop: "停止本次试验" };
const expired = (d: Bound) => d.expiresAt !== undefined && d.expiresAt <= Date.now();
const processing = "已收到，正在核对";

export class SpecialistCards {
  readonly #observations = new Map<string, (allow: boolean) => void>();
  constructor(private readonly harness: Harness, private readonly ui: () => KuloUiCards,
    private readonly apply: (d: Decision, cid: number, choice: Choice) => Promise<string>,
    private readonly redact: (s: string) => string, private readonly confirm?: ConfirmDecision) {}

  publish = async (c: EvolverCard) => {
    try {
      await this.show(c.conversationId, { kind: "evolver", id: c.id, revision: c.revision, proof: c.proof }, c.title, c.summary, c.actions);
    } catch (e) {
      // A superseded notification has already been recorded in the history.
      // An interactive request still needs to surface the conflict to its caller.
      if (c.actions.length || !(e instanceof KuloHttpError) || e.code !== "specialist_card_changed") throw e;
    }
  };

  // Only the live tool that presented the card can consume this decision.
  // A stopped or restarted conversation cannot inherit a pending disclosure.
  async confirmObservation(cid: number, d: ObservationDecision, destination: string, signal?: AbortSignal) {
    if (signal?.aborted) return false;
    const key = canonicalFingerprint([cid, d]);
    if (this.#observations.has(key)) throw invalid();
    let finish!: (allow: boolean) => void;
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    const cancel = () => finish(false);
    this.#observations.set(key, finish);
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, Math.max(0, d.expiresAt - Date.now()));
    try {
      const optIn = d.includeDeliveryReplies === true;
      const title = optIn ? "允许 Evolver 复盘主对话并查看回复原话？" : "允许 Evolver 复盘主对话？";
      const summary = [
        `仅本次，查看请求前 ${d.days} 天内主对话最近获准的至多 ${reviewLimit} 条输入的日期范围、回复状态、程序短标识、耗时和工具类别。`,
        "含成员回传轮次、附件正文覆盖程度、决策输入核对结果、处理决定、模型名核对和接口响应次数、用量与估价、发表状态。",
        "包含当前记忆整理状态和时段内最近两次整理的思考档位、用量、结果及新增条数。不含群聊。",
        ...(optIn ? [
          `仅当交付和回复都在样本内，附上你直接引用成员交付附件的最近 ${deliveryReplyLimit} 条短回复原话，每条最多 ${deliveryReplyChars} 字。超长整条跳过。`,
          `接收方为 Evolver 当前模型 ${destination}，可能在设备外处理。原话可能含有隐私，发出后无法撤回。`,
          "不含附件原件。仅用于本次复盘，不运行实验，不改变设置。两分钟内有效。",
        ] : [
          `接收方为 Evolver 当前模型 ${destination}，可能在设备外处理。无正文、附件、原始日志或账号信息。`,
          "不运行实验，不改变设置。两分钟内有效。",
        ]),
      ].join("\n");
      const id = await this.show(cid, d, title, summary, ["approve", "reject"], async tx => {
        const prior = Object.values((await tx.doc(DecisionDoc)).bindings);
        if (prior.some(p => p.conversationId === cid && p.binding.kind === "observation" &&
          p.binding.sourceEntryId === d.sourceEntryId)) throw invalid();
      });
      const permitted = await pending;
      if (!permitted) await this.ui().settle(id, { status: "cancelled", resultSummary: "本次未查询" });
      return permitted && !signal?.aborted && Date.now() < d.expiresAt;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      this.#observations.delete(key);
    }
  }
  cancelObservations() {
    for (const resolve of this.#observations.values()) resolve(false);
  }

  async sourceTrial(cid: number, id: string) {
    const doc = await this.harness.snapshot(DecisionDoc, BG);
    const records = Object.values(doc?.bindings ?? {}).filter(b => b.conversationId === cid &&
      b.binding.kind === "source_trial" && b.binding.id === id);
    const record = records.find(b => !Object.keys(b.options).length) ??
      records.find(b => b.binding.kind === "source_trial" && b.binding.phase === "running") ?? records[0];
    if (record?.binding.kind !== "source_trial") return;
    return { ...record.binding, choice: record.command?.choice };
  }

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
        id, kind: id === "reject" ? "cancel" : "submit", label: binding.kind === "source_trial" && binding.change && id === "stop" ? "停止" : labels[id], variant: i === 0 ? "primary" : "secondary",
      })),
    });
    const card = await this.ui().show(input, {
      conversationId: cid, callId,
      registerDecision: async (tx, c) => {
        const state = await tx.doc(KuloStateDoc);
        const topicId = state.conversationToTopic?.[String(cid)];
        if (!topicId || state.topics?.[topicId]?.conversationId !== cid) throw invalid();
        if (binding.kind === "source_trial") {
          if (evolverDraftBinding(state, cid)?.binding !== binding.binding) throw invalid();
          if (binding.phase === "review" && Object.values((await tx.doc(DecisionDoc)).bindings).some(b =>
            b.conversationId === cid && b.binding.kind === "source_trial" && b.binding.phase === "review" &&
            b.binding.sourceEntryId === binding.sourceEntryId)) throw invalid();
        }
        if (binding.kind === "background") {
          const cfg = await tx.doc(KuloSettingsDoc);
          const current = backgroundOffer(state, cfg, safeBackground(cfg, (await tx.doc(AssistantDoc)).backgroundModel));
          if (!matchesBackgroundOffer(current, binding.offer)) throw invalid();
        }
        if (binding.kind === "feedback" && (state.workspaceAgents?.evolver?.enabled === false ||
            state.workspaceAgents?.evolver?.bindingRevision !== binding.revision)) throw invalid();
        if (binding.kind === "evolver") {
          const run = (await tx.doc(EvolverDoc)).runs[binding.id];
          if (!run || !acceptsDecision(run, binding, false) || !canPublishReview(state, run, cid) ||
              (state.workspaceAgents?.evolver?.enabled === false && choices.some(action => action !== "rollback"))) throw invalid();
        }
        const options = Object.fromEntries(c.actions.map((a, i) => [a.id, choices[i]!]));
        (await tx.doc(DecisionDoc)).bindings[c.cardId] = {
          conversationId: cid, binding: cloneDurable(binding), options,
          ...(binding.kind === "evolver" ? {} : { expiresAt: binding.kind === "observation" || binding.kind === "source_trial" ? binding.expiresAt : Date.now() + 24 * 3_600_000 }),
        };
      },
    }, validate);
    if (!choices.length) await this.ui().settle(card.cardId, { status: "submitted", resultSummary: "已记录" });
    return card.cardId;
  }

  async reviewFailures(cid: number) {
    const doc = await this.harness.snapshot(DecisionDoc, BG);
    const failures = new Map<string, { revision: number; error: string }>();
    for (const b of Object.values(doc?.bindings ?? {})) {
      if (b.conversationId === cid && b.binding.kind === "evolver" && !b.command && b.reviewError)
        failures.set(b.binding.id, { revision: b.binding.revision, error: b.reviewError });
    }
    return failures;
  }

  // Bind the native window to the Hub's own records. Check the same decision
  // again inside submit after waiting, so rejection or changed access wins.
  async #pending(tx: Tx, input: P.UiActionInput, cid: number) {
    const b = (await tx.doc(DecisionDoc)).bindings[input.cardId];
    if (!b || b.command || b.conversationId !== cid || expired(b)) throw invalid();
    const choice = b.options[input.actionId], d = b.binding;
    if (!choice || !Object.hasOwn(b.options, input.actionId)) throw invalid();
    let operation: DecisionOperation | undefined, details = "";
    if (d.kind === "evolver") {
      const run = (await tx.doc(EvolverDoc)).runs[d.id];
      if (!run || !acceptsDecision(run, d, choice === "rollback")) throw invalid();
      if (this.confirm && (choice === "adopt" || choice === "rollback" || (choice === "authorize" && run.kind !== "feedback"))) {
        const plan = makeEvolverCard(run);
        if (!plan.actions.includes(choice) || !canPublishReview(await tx.doc(KuloStateDoc), run, cid)) throw invalid();
        operation = choice === "authorize" ? (run.kind === "schedule" ? "schedule" : "experiment") : choice;
        // Reuse the decision summary without copying examples from private notifications.
        details = choice === "rollback"
          ? [plan.summary, `当前说明 · ${JSON.stringify(run.candidate!.instructions)}`,
            `原说明 · ${JSON.stringify(run.baseline.instructions)}`, "原策略已失效时恢复内置说明。"].join("\n")
          : plan.summary;
      }
    }
    if (d.kind === "background" && choice === "approve" && this.confirm) {
      const state = await tx.doc(KuloStateDoc), cfg = await tx.doc(KuloSettingsDoc);
      const current = backgroundOffer(state, cfg, safeBackground(cfg, (await tx.doc(AssistantDoc)).backgroundModel));
      if (state.topics?.root?.conversationId !== cid || !matchesBackgroundOffer(current, d.offer)) throw invalid();
      const content = (await tx.doc(UiCardsDoc)).cards[input.cardId]?.spec.elements.details?.props.text;
      if (typeof content !== "string" || !content.trim()) throw invalid();
      operation = "background";
      details = content;
    }
    if (d.kind === "source_trial" && evolverDraftBinding(await tx.doc(KuloStateDoc), cid)?.binding !== d.binding) throw invalid();
    const review = operation && { operation, details,
      fingerprint: canonicalFingerprint([input.cardId, input.revision, cid, d, choice, details]) };
    return { b, choice, review };
  }

  async #review(input: P.UiActionInput, cid: number) {
    if (!this.confirm || await this.ui().canSubmitPreflight(input, { conversationId: cid, localDecision: true }) !== "ready") return;
    const { review } = await this.harness.commit(tx => this.#pending(tx, input, cid), BG);
    if (!review) return;
    const { fingerprint, operation, details } = review;
    try {
      if ((await this.confirm(operation, fingerprint, details)).approved) return { fingerprint };
      return { fingerprint, failure: { status: 409, code: "decision_owner_cancelled", message: "已取消本机确认，本次操作未执行。" } };
    } catch (error) {
      if (!(error instanceof KuloHttpError) || error.code !== "decision_owner_unavailable") throw error;
      return { fingerprint, failure: { status: error.status, code: error.code, message: error.message } };
    }
  }

  async submit(input: P.UiActionInput, card: P.UiCardSnapshot, approverPrincipalId?: string) {
    let admitted: Bound | undefined;
    const cid = card.originConversationId;
    const owner = await this.#review(input, cid);
    const receipt = await this.ui().submit(input, { conversationId: cid }, {
      localDecision: true,
      beforeConversationSubmit: async tx => {
        const { b, choice, review } = await this.#pending(tx, input, cid);
        if (review?.fingerprint !== owner?.fingerprint) throw invalid();
        if (owner?.failure) {
          b.reviewError = owner.failure.message;
          return { declineAttempt: owner.failure };
        }
        delete b.reviewError;
        b.command = { id: input.commandId, choice, at: Date.now(),
          ...(approverPrincipalId ? { principal: canonicalFingerprint(["decision-owner", approverPrincipalId]) } : {}) };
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
      if (d.binding.kind === "observation") {
        const deliver = this.#observations.get(canonicalFingerprint([d.conversationId, d.binding]));
        if (!deliver || expired(d)) throw invalid();
        const allow = d.command.choice === "approve";
        deliver(allow);
        summary = allow ? "已允许本次只读复盘，仍需核对当前权限" : "本次未查询";
      } else summary = await this.apply(d.binding, d.conversationId, d.command.choice);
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
    this.cancelObservations();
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
    const [doc, runs, state] = await Promise.all([this.harness.snapshot(DecisionDoc, BG), this.harness.snapshot(EvolverDoc, BG),
      this.harness.snapshot(KuloStateDoc, BG)]);
    // An older Hub can offer a direct API for a Pi follow grant at the same revision.
    let current: ReturnType<typeof backgroundOffer>;
    if (state && Object.values(doc?.bindings ?? {}).some(b => !b.command && b.binding.kind === "background" && !expired(b))) {
      const [cfg, assistant] = await Promise.all([this.harness.snapshot(KuloSettingsDoc, BG), this.harness.snapshot(AssistantDoc, BG)]);
      if (cfg) current = backgroundOffer(state, cfg, safeBackground(cfg, assistant?.backgroundModel));
    }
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
      if (d.kind === "source_trial" && !Object.keys(b.options).length) continue;
      if ((d.kind === "source_trial" && (startup || !state || evolverDraftBinding(state, b.conversationId)?.binding !== d.binding)) ||
          expired(b) || (d.kind === "observation" && (startup || !this.#observations.has(canonicalFingerprint([b.conversationId, d])))) ||
          (d.kind === "background" && !matchesBackgroundOffer(current, d.offer)) ||
          (d.kind === "evolver" && !acceptsDecision(runs?.runs[d.id], d, Object.values(b.options).includes("rollback"))) ||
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
