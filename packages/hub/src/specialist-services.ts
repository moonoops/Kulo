import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import type { HubRuntime } from "./core/hub-runtime.js";
import { EvolverService } from "./evolver.js";
import type { RecurringHost } from "./recurring-plan.js";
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
  readonly recurring: RecurringHost;
  #closed = false;
  #offering?: Promise<void>;

  constructor(private readonly hub: HubRuntime, harness: Harness, ambient: AmbientModelService, ledger: AssistantLedger,
    private readonly redact: (s: string) => string) {
    const models = new SpecialistModels(harness, ambient);
    this.requests = new SpecialistRequests(hub, redact);
    this.cards = new SpecialistCards(harness, () => hub.uiCards, (d, cid, action) => this.#decide(d, cid, action), redact);
    this.evolver = new EvolverService({
      getHarness: () => harness, ledger, resolveModels: models.resolveModels, complete: models.complete,
      getOrchestratorVersion: models.getOrchestratorVersion, redact,
      publish: this.cards.publish, removeCards: this.cards.removeCards,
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
    await this.evolver.changed();
    await this.cards.reconcile();
    if (!this.hub._rt.recovering && (await this.hub.ambientModel.status()).running) {
      void this.hub.assistantSorter.recoverUndigested().catch(e => console.error("[Kulo sorter]", this.redact(String(e))));
    }
  }
  async start() {
    await this.evolver.start();
    await this.cards.reconcile(true);
  }
  async close() {
    this.#closed = true;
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
    await this.cards.show(st.topics.root.conversationId, { kind: "background", offer }, "允许 Orchestrator 在后台处理？",
      [`使用 ${offer.provider} / ${offer.model}（${new URL(m.baseUrl).origin}）处理已授权的对话片段与来源事件，可能产生费用。`,
        "用于标题、记忆提取、群内选人和消息分拣。不会读取调度员私聊或调用工具。拒绝后可在 Agent 设置中开启。"].join("\n"));
  }

  async #decide(d: Decision, cid: number, action: Choice) {
    const hub = this.hub;
    if (this.#closed || hub._rt.closed || hub.isHandoverBarrierActive) throw new KuloHttpError(409, "hub_closing", "当前主机无法接受新操作。");
    if (d.kind === "background") {
      await hub.harness.commit(async tx => {
        if ((await tx.doc(KuloStateDoc)).topics?.root?.conversationId !== cid) throw new KuloHttpError(409, "topic_changed", "主会话已变更。");
        await chooseBackground(tx, d.offer, action === "approve");
      }, BG);
      await hub.ambientModel.bindingChanged();
      await this.bindingChanged();
      return action === "approve" ? "已允许后台处理" : "保持关闭";
    }
    if (d.kind === "evolver" && action !== "approve") {
      const out = await this.evolver.decide({ id: d.id, revision: d.revision, conversationId: cid, action });
      await this.cards.reconcile();
      if (out.phase === "stale") return "授权已失效，未执行";
      return { authorize: "已授权", adopt: "已采纳", reject: "已拒绝", rollback: "已回退", defer: "已暂缓" }[action];
    }
    if (action !== "approve" || d.kind === "evolver") return "已拒绝";
    return approveService(hub, d, cid);
  }
}
