import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import type { HubRuntime } from "./core/hub-runtime.js";
import { SourceTrials } from "./source-trials.js";
import { EvolverService } from "./evolver.js";
import type { RecurringHost } from "./recurring-plan.js";
import type { ConfirmDecision } from "./settings-owner.js";
import { KuloSettingsDoc } from "./settings.js";
import { SpecialistCards, type Decision, type Choice } from "./specialist-cards.js";
import { SpecialistRequests } from "./specialist-requests.js";
import { approveService, recurringGrant, recurringHandoffGrant, runMemberStep } from "./specialist-execution.js";
import { backgroundOffer, chooseBackground, retireAccount, safeBackground, SpecialistModels, updateBackground } from "./specialist-models.js";
import { prepareRecurringHandoff } from "./recurring-handoff.js";
import { KuloStateDoc } from "./state.js";

export class SpecialistServices {
  readonly cards: SpecialistCards;
  readonly requests: SpecialistRequests;
  readonly evolver: EvolverService;
  readonly trials: SourceTrials;
  readonly recurring: RecurringHost;
  #closed = false;
  #offering?: Promise<void>;

  constructor(private readonly hub: HubRuntime, harness: Harness, ambient: AmbientModelService, ledger: AssistantLedger,
    private readonly redact: (s: string) => string, confirm: ConfirmDecision | undefined) {
    const models = new SpecialistModels(harness, ambient);
    this.requests = new SpecialistRequests(hub, redact);
    this.cards = new SpecialistCards(harness, () => hub.uiCards, (d, cid, action) => this.#decide(d, cid, action), redact, confirm);
    const isForegroundBusy = () => hub.voiceCalls.hasActiveCalls() || hub._rt.topics.inspectBusyTopics().length > 0 ||
      Boolean(hub._rt.mainBrain?.runner.hasBusyConversations());
    this.trials = new SourceTrials(hub, this.cards, isForegroundBusy);
    this.evolver = new EvolverService({
      isForegroundBusy,
      getHarness: () => harness, ledger, resolveModels: models.resolveModels, complete: models.complete,
      getOrchestratorVersion: models.getOrchestratorVersion, redact,
      observe: (cid, first, days, signal, includeDeliveryReplies) =>
        hub.memoryRuntime.builtinMemory.history.observeForEvolver(cid, first, days,
          (d, to) => this.cards.confirmObservation(cid, d, to, signal), includeDeliveryReplies),
      reviewFailures: cid => this.cards.reviewFailures(cid),
      publish: this.cards.publish, removeCards: this.cards.removeCards, reconcileCards: () => this.cards.reconcile(),
      schedule: async p => {
        await hub.ongoingTasks.createApproved({
          requestId: p.id, evolverId: p.id, version: p.version, sourceEntryId: p.sourceEntryId, topicId: p.topicId,
          boundConversationId: p.conversationId, title: "分拣复盘", schedule: p.schedule,
          steps: [{ memberId: "evolver", instruction: "按批准的范围和预算复盘提醒" }], notify: "failure",
        });
      },
      pauseSchedule: id => hub.ongoingTasks.pauseApproved(id),
    });
    this.recurring = {
      grant: recurringGrant, handoffGrant: recurringHandoffGrant,
      handoff: input => prepareRecurringHandoff(hub, input),
      execute: async input => {
        if (input.evolverId && input.requestId === input.evolverId && input.memberId === "evolver") {
          const run = await this.evolver.periodic(input.requestId, input.runId, input.signal);
          return { deliverable: run.summary, ...(run.cost !== undefined ? { cost: run.cost } : {}) };
        }
        return runMemberStep(hub, input);
      },
    };
  }

  bind() {
    const hub = this.hub, collaboration = hub._rt.topics.collaboration;
    if (hub._rt.providerManager) hub._rt.providerManager.beforeAccountChange = id => this.retireProvider(id);
    hub.assistantLedger.setOnEventsDeleted(async ids => {
      await Promise.all([this.evolver.eventsDeleted(ids), hub.assistantCoordinator.forgetEvents(ids)]);
    });
    collaboration.onSystemAgentUpdate = updateBackground;
    collaboration.checkSubconsciousGrant = async selection => {
      if (hub.ambientModel.deploying) throw new KuloHttpError(409, "background_model_changed", "本地模型正在部署，请等待完成或先取消部署。");
      if (!selection) return;
      if (selection.mainBrain) hub.ambientModel.requireInstalled(selection.mainBrain);
      else await hub.ambientModel.requireDirect(selection.defaultProvider!, selection.defaultModel);
    };
    collaboration.onSystemAgentChange = async (id, _old, _next, effortOnly) => {
      if (id === "orchestrator" && !effortOnly) await hub.ambientModel.bindingChanged();
      await this.bindingChanged();
    };
  }
  async retireProvider(id: string) {
    const { bound, affected } = await this.hub.harness.commit(tx => retireAccount(tx, id), BG);
    if (bound) await this.hub.ambientModel.bindingChanged();
    if (affected) {
      await this.evolver.invalidateGrants();
      await this.cards.reconcile();
    }
  }
  async checkBackgroundDestination() {
    const persisted = (await this.hub.harness.snapshot(AssistantDoc, BG))?.backgroundModel;
    if (persisted?.mode === "kulo-provider" && persisted.providerId &&
        safeBackground(this.hub._rt.settingsStore.get(), persisted).mode !== "kulo-provider") {
      await this.retireProvider(persisted.providerId);
    }
  }
  async bindingChanged() {
    if (this.#closed) return;
    await this.trials.bindingChanged();
    await this.evolver.changed();
    await this.cards.reconcile();
    if (!this.hub._rt.recovering && (await this.hub.ambientModel.status()).running) {
      if (!this.hub.memoryRuntime.builtinMemory.replicaPaused) {
        void this.hub.memoryRuntime.memoryFlushExt.recoverPendingArchiveFlushes(BG)
          .catch(e => console.error("[Kulo memory]", this.redact(String(e))));
      }
      void this.hub.assistantSorter.recoverUndigested().catch(e => console.error("[Kulo sorter]", this.redact(String(e))));
    }
  }
  async start() {
    await this.evolver.start();
    await this.cards.reconcile(true);
  }
  async close() {
    this.#closed = true;
    this.cards.cancelObservations();
    await this.trials.close();
    await this.evolver.stop();
    await this.#offering;
  }

  offerBackground() {
    if (this.#closed || this.#offering || this.hub._rt.recovering) return;
    this.#offering = this.#showOffer().catch(e => console.error("[Kulo consent]", this.redact(String(e))))
      .finally(() => { this.#offering = undefined; });
  }

  async #showOffer() {
    const h = this.hub.harness;
    const [st, cfg, doc] = await Promise.all([h.snapshot(KuloStateDoc, BG), h.snapshot(KuloSettingsDoc, BG), h.snapshot(AssistantDoc, BG)]);
    if (!st || !cfg || !st.topics?.root) return;
    const offer = backgroundOffer(st, cfg, safeBackground(cfg, doc?.backgroundModel));
    if (!offer) return;
    const m = await this.hub.ambientModel.requireDirect(offer.provider, offer.model);
    if (this.#closed) return;
    await this.cards.show(st.topics.root.conversationId, { kind: "background", offer }, "允许 Kulo 使用潜意识模型在后台处理？",
      [`使用 ${offer.provider} / ${offer.model}（${new URL(m.baseUrl).origin}）处理已授权的对话片段与来源事件，可能产生费用。`,
        "用于生成标题、整理记忆、协调群聊和分拣消息。潜意识模型不能调用工具。可在 Agent 设置中更换模型。"].join("\n"));
  }

  async #decide(d: Decision, cid: number, action: Choice) {
    const hub = this.hub;
    if (this.#closed || hub._rt.closed || hub.isHandoverBarrierActive) throw new KuloHttpError(409, "hub_closing", "当前主机无法接受新操作。");
    if (d.kind === "source_trial") return this.trials.decide(d, cid, action);
    if (d.kind === "background") {
      await hub.harness.commit(async tx => {
        if ((await tx.doc(KuloStateDoc)).topics?.root?.conversationId !== cid) throw new KuloHttpError(409, "topic_changed", "主会话已变更。");
        await chooseBackground(tx, d.offer, action === "approve");
      }, BG);
      await hub.ambientModel.bindingChanged();
      await this.bindingChanged();
      return action === "approve" ? "已允许后台处理" : "未授权后台处理";
    }
    if (d.kind === "evolver" && action !== "approve") {
      const out = await this.evolver.decide({ id: d.id, revision: d.revision, proof: d.proof, conversationId: cid, action });
      await this.cards.reconcile();
      if (out.phase === "stale") return "授权已失效，未执行";
      return { authorize: "已授权", adopt: "已采纳", reject: "已拒绝", rollback: "已回退", defer: "已暂缓", stop: "已停止本次试验" }[action];
    }
    if (action !== "approve" || d.kind === "evolver" || d.kind === "observation") return "已拒绝";
    return approveService(hub, d, cid);
  }
}
