import { purgeWorkspaceWatches } from "./workspace-watch.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import {
  changed, displaySelection, initializeSelection, modelView, parseSubconsciousInput, reconcileSelection, subconsciousChoice,
} from "./subconscious-model.js";
import { own, vals } from "./capability-helpers.js";
import { PendingChatAttachmentsDoc } from "./chat-attachment-deliveries.js";
import { projectScope } from "./chat-project-scope.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { writeDeliveryReceipt } from "./delivery-receipts.js";
import { bindPresentationAvatarUploads } from "./presentation-avatar.js";
import { KuloProjectsDoc } from "./projects.js";
import { applySettingsBlockUpdate, KuloSettingsDoc, type KuloDurableSettings } from "./settings.js";
import { ensureDefaultRootTopic, findBlockingTopicTickets, KuloStateDoc, type KuloDurableState as State } from "./state.js";
import { BuiltinMemoryDoc, invalidateMovedSummary, markSourceRevoked } from "./summary-source-doc.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { startApiContext } from "./topic-api-handover.js";
import {
  checkAssistantModel, defaultMemberAssistant, followedAssistant, initialAgentAssistant, memberAssistant, primaryAssistant,
  assertAssistantAllowed, validateTopicAssistant, withEffort, type CheckAssistantModel,
} from "./topic-assistant.js";
import { migrateProjectTopics } from "./workspace-topic-migration.js";
import { WorkspaceDiscussions } from "./workspace-discussions.js";
import { effortView, refreshEffortViews, setGroupEffort } from "./workspace-efforts.js";
import type { KuloUploadStore } from "./uploads.js";
import {
  EVERY_MEMBER, purgeWorkspaceMemory, reconcileWorkspaceEditor, workspaceAgentView, workspacePreferencesView,
} from "./workspace-memory-state.js";
import {
  agentRefreshFailed, checkRevision, childItems, invalid, workspaceAvatar, workspaceDirectories, workspaceMembers, workspaceText, workspaceTopic,
} from "./workspace-rules.js";
import {
  assertWorkspaceAgentEnabled, isGroupParticipant, isSystemSpecialist, isWorkspaceAgentEnabled, specialistConversation, specialistDefaults, systemSpecialists, type SystemSpecialist,
} from "./workspace-system-agents.js";

type Topic = P.TopicSummary;
type Agent = P.WorkspaceAgent;
type Update = [id: SystemSpecialist, old: Agent, next: Agent, effortOnly: boolean];
interface Edit {
  agent: Agent;
  updates?: Update[];
  cancel?: { tasks: D.TaskId[]; inputs: D.SubmissionId[]; sideQuestions: number[]; native: number[] };
}
interface SpecialistEdit {
  name: string;
  avatar?: string;
  assistant?: P.TopicAssistant;
  thinkingLevelOverride?: P.ThinkingEffort;
  enabled?: boolean;
  consent?: boolean;
  followChanged?: boolean;
  combined?: boolean;
}
interface Dependencies {
  harness: D.Harness;
  checkAssistantModel?: CheckAssistantModel;
  resolveAgent?: (choice: P.TopicAssistant) => { model: { modelId: string }; thinkingLevel: P.BuiltinThinkingEffort };
  uploads: KuloUploadStore;
  redact: (s: string) => string;
  busy: (tx: D.Tx, cid: number, state: State) => Promise<boolean>;
  configure: (tx: D.Tx, cid: D.ConversationId, topic: Topic, cwd?: string) => Promise<void>;
  publish: (ctx: Context) => Promise<void>;
  closeSideQuestions: (tx: D.Tx, id: string, cid: number, reason: string) => Promise<number[]>;
  abortSideQuestions: (ids: number[], ctx: Context) => Promise<void>;
  abortNative?: (cid: number) => Promise<boolean>;
  recheckVoiceTargets: () => Promise<void>;
}

// The legacy presentation settings and the first connection can also update
// Kulo. Include their versions so stale drafts cannot overwrite these changes.
function primary(st: State, cfg: KuloDurableSettings): P.WorkspaceAgent {
  const stored = st.workspaceAgents?.kulo;
  const root = st.topics?.root;
  return clone(compact({
    id: "kulo", systemRole: "kulo" as const, enabled: true, topicId: "root", name: cfg.presentation.agentName, avatar: cfg.presentation.avatar,
    bindingRevision: stored?.bindingRevision ?? 1,
    assistant: primaryAssistant(st, cfg),
    instructions: stored?.instructions ?? "", memory: stored?.memory ?? "",
    revision: (stored?.revision ?? root?.assistantRevision ?? 0) + cfg.revisions.presentation + cfg.revisions.model,
  }));
}

const unavailable = () => new KuloHttpError(404, "agent_not_found", "该 Agent 已不存在。");
const empty = () => new KuloHttpError(409, "last_member", "请先为相关话题和事项添加其他成员。");
const comparableName = (s: string) => s.normalize("NFKC").toLowerCase();
function uniqueSystemName(name: string, used: Set<string>) {
  let proposed = name;
  for (let n = 2; used.has(comparableName(proposed)); n++) proposed = name + " " + n;
  return proposed;
}
function editorView(st: State, agent: Agent) {
  // Specialist duties are compiled into the Hub. Do not expose learned notes
  // through a legacy full-document editor, or let an empty save purge them.
  if (isSystemSpecialist(agent.id)) return { ...agent, systemRole: agent.id, instructions: "", memory: "" };
  const view = workspaceAgentView(st, agent);
  if (agent.id !== "kulo") {
    delete view.systemRole;
    delete view.bindingRevision;
  }
  return view;
}
const selectAdmin = (id: unknown, members: string[]) => {
  if (id == null) return undefined;
  if (typeof id !== "string" || !members.includes(id)) invalid("管理员必须是当前成员。");
  return id;
};

function invalidateReplies(st: State, t: Topic, assistant?: P.TopicAssistant) {
  if (assistant) t.assistant = clone(assistant);
  else delete t.assistant;
  t.assistantRevision = (t.assistantRevision ?? 0) + 1;
  if (st.workspaceReplies) delete st.workspaceReplies[String(t.conversationId)];
}

// A migrated chat can regain its original access when explicitly relinked.
// Additional folders in its parent are never implicitly shared with old history.
function inheritedDirectories(item?: Topic, parent?: P.TopicCollaboration) {
  const revision = item?.collaboration?.legacyGrantRevision;
  const grants = parent?.directories ?? [];
  return revision === undefined ? grants : grants.filter(d => d.projectId === item?.projectId && d.grantRevision === revision);
}

export class WorkspaceCollaboration {
  readonly #d: Dependencies;
  readonly discussions: WorkspaceDiscussions;
  constructor(deps: Dependencies) {
    this.#d = deps;
    this.discussions = new WorkspaceDiscussions({ ...deps, create: (tx, st, title, scope) => this.#create(tx, st, title, scope) });
  }
  checkSubconsciousGrant?: (selection?: P.TopicAssistant) => Promise<void>;
  onSystemAgentUpdate?: (tx: D.Tx, id: SystemSpecialist, old: Agent, next: Agent, allowBackgroundInference?: boolean) => Promise<void>;
  onSystemAgentChange?: (...change: Update) => Promise<void>;
  onAgentDisabled?: (id: string) => Promise<void>;

  /** Run after the root conversation and legacy model migration, before any jobs resume. */
  ensureSystemAgents(ctx: Context = BG, legacyOrchestratorAssistant?: P.TopicAssistant) {
    return this.#d.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const cfg = await tx.doc(KuloSettingsDoc);
      const root = ensureDefaultRootTopic(st, cfg.presentation.agentName);
      st.workspaceAgents ??= {};
      const agents = st.workspaceAgents;
      // The existing root model and presentation remain authoritative, including
      // a legacy external session. Seeding must not turn a default into a pin.
      agents.kulo ??= compact({
        id: "kulo", name: cfg.presentation.agentName, avatar: cfg.presentation.avatar, topicId: root.id,
        instructions: "", memory: "", revision: root.assistantRevision ?? 0,
      });
      agents.kulo.systemRole = "kulo";
      agents.kulo.enabled = true;
      agents.kulo.bindingRevision ??= 1;
      const used = new Set([cfg.presentation.agentName, ...vals(agents).filter(a => a.id !== "kulo").map(a => a.name)].map(comparableName));
      for (const id of systemSpecialists) {
        const old = agents[id];
        if (old) {
          const t = specialistConversation(st, id);
          if (!t?.collaboration) {
            old.enabled = false;
            continue;
          }
          old.systemRole = id;
          old.bindingRevision ??= 1;
          old.enabled = id !== "evolver" || old.enabled !== false;
          t.collaboration.enabled = old.enabled;
          continue;
        }
        // Orphaned history is not a new installation. Keep it available for recovery.
        if (vals(st.topics).some(t => t.collaboration?.kind === "direct" && t.collaboration.members?.includes(id))) continue;
        const defaults = specialistDefaults[id];
        const name = uniqueSystemName(defaults.name, used);
        used.add(comparableName(name));
        const assistant = id === "orchestrator" ? legacyOrchestratorAssistant : undefined;
        if (assistant?.mainBrain) invalid("旧版后台设置不能指定外部客户端。");
        const scope: P.TopicCollaboration = {
          kind: "direct", members: [id], enabled: true, avatar: defaults.avatar, revision: 1,
        };
        const direct = await this.#create(tx, st, name, scope, assistant ?? memberAssistant(st, scope, id, cfg));
        agents[id] = compact({
          id, systemRole: id, enabled: true, bindingRevision: 1, name, avatar: defaults.avatar,
          topicId: direct.id, revision: 1, assistant, instructions: "", memory: "",
        });
      }
      await initializeSelection(tx, st, cfg);
    }, ctx);
  }

  migrateLegacyProjects(ctx: Context = BG) {
    return this.#d.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      await migrateProjectTopics(tx, st, await tx.doc(KuloProjectsDoc), cid => this.#d.busy(tx, cid, st),
        (title, scope) => this.#create(tx, st, title, scope));
    }, ctx);
  }

  // Subscription models may advertise capabilities only in the live catalog.
  // A custom effort maps to a virtual model ID after validation against its configured options.
  #supportsLiveEffort = (choice: P.TopicAssistant) => {
    const resolved = this.#d.resolveAgent?.(choice);
    return !resolved || resolved.model.modelId !== choice.defaultModel || resolved.thinkingLevel === choice.thinkingLevel;
  };

  async #validateAssistant(choice: P.TopicAssistant, cfg: KuloDurableSettings, agentId: string) {
    const selected = validateTopicAssistant(choice, cfg, await checkAssistantModel(choice, this.#d.checkAssistantModel), agentId);
    if (!selected.mainBrain && !this.#supportsLiveEffort(selected)) invalid("所选模型不支持这个思考强度。");
    return selected;
  }

  async backgroundSettings(status: P.AssistantBackgroundModelStatus, ctx: Context = BG) {
    return this.#d.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), cfg = await tx.doc(KuloSettingsDoc);
      if (!specialistConversation(st, "orchestrator")) return {
        backgroundModel: { ...status, legacyEditable: false, error: "潜意识模型的历史会话归属无法确认，已暂停后台处理。主对话可以继续使用。" },
        subconsciousModel: undefined,
      };
      const c = (await tx.doc(AssistantDoc)).backgroundModel;
      return {
        backgroundModel: displaySelection(st, cfg, c, status),
        subconsciousModel: modelView(st, cfg, c, primary(st, cfg).revision),
      };
    }, ctx);
  }

  /** A legacy picker can edit a direct pin or a managed installation. It cannot
   * rebind a Pi or translate the new follow mode into an independent grant. */
  legacyBackgroundRevision(expected: number | undefined, disconnect?: string, ctx: Context = BG) {
    return this.#d.harness.commit(async tx => {
      const c = (await tx.doc(AssistantDoc)).backgroundModel;
      if (disconnect && (c.mode !== "kulo-provider" || c.providerId !== disconnect)) return c.revision;
      const st = await tx.doc(KuloStateDoc), model = st.workspaceAgents?.orchestrator;
      if (!specialistConversation(st, "orchestrator")) throw changed();
      const protectedSelection = !c.engine && c.mode !== "local-managed" &&
        (model?.assistant?.mainBrain || (!model?.assistant && (c.editorBound || primaryAssistant(st, await tx.doc(KuloSettingsDoc))?.mainBrain)));
      if ((c.editorBound && expected === undefined) || (protectedSelection && !disconnect)) throw changed();
      if (expected !== undefined) checkRevision(expected, c.revision);
      return c.revision;
    }, ctx);
  }

  async #saveSubconscious(tx: D.Tx, st: State, cfg: KuloDurableSettings, raw: unknown): Promise<Update[]> {
    const old = st.workspaceAgents?.orchestrator;
    if (!old || !specialistConversation(st, "orchestrator")) throw changed();
    const c = (await tx.doc(AssistantDoc)).backgroundModel;
    const input = parseSubconsciousInput(raw, cfg, c, old);
    const same = isDeepStrictEqual(input.assistant, old.assistant ? clone(old.assistant) : null);
    // Pausing an offline or disconnected target must not require reconnecting it.
    const assistant = input.assistant && !(same && input.consent === "pause")
      ? await this.#validateAssistant(input.assistant, cfg, "orchestrator") : input.assistant ?? undefined;
    const thinkingLevelOverride = assistant ? undefined : input.thinkingLevelOverride === undefined
      ? old.thinkingLevelOverride : input.thinkingLevelOverride ?? undefined;
    const selection = subconsciousChoice(st, cfg, { ...old, assistant, thinkingLevelOverride });
    if (input.consent === "grant" && !selection) throw changed();
    if (!assistant && selection && (input.consent === "grant" || thinkingLevelOverride !== old.thinkingLevelOverride)) {
      await this.#validateAssistant(selection, cfg, "orchestrator");
    }
    if (!selection && thinkingLevelOverride && thinkingLevelOverride !== old.thinkingLevelOverride) invalid();
    await this.checkSubconsciousGrant?.(input.consent === "grant" ? selection : undefined);
    // Preserve grants for effort-only changes. The caller owns this one transaction,
    // including any role invalidation. There is no transient change of destination.
    const edit = await this.#saveSpecialist(tx, st, cfg, "orchestrator", old, {
      name: old.name, avatar: old.avatar, assistant, thinkingLevelOverride, combined: true,
    });
    const updated = await reconcileSelection(tx, st, cfg, input, !!old.assistant !== !!assistant);
    return updated ? [["orchestrator", clone(old), edit.agent, updated === "selection"]] : edit.updates ?? [];
  }

  async pinLegacyBackground(tx: D.Tx, assistant: P.TopicAssistant) {
    const st = await tx.doc(KuloStateDoc), cfg = await tx.doc(KuloSettingsDoc);
    const old = st.workspaceAgents?.orchestrator;
    if (!old) throw unavailable();
    if (old.assistant && isDeepStrictEqual(clone(old.assistant), assistant)) return;
    await this.#saveSpecialist(tx, st, cfg, "orchestrator", old, {
      name: old.name, avatar: old.avatar, assistant, combined: true,
    });
    refreshEffortViews(st, cfg, this.#supportsLiveEffort, ["orchestrator"]);
  }

  /** Account setup and the legacy root selector can also change a followed model. */
  async syncFollowingAgents(tx: D.Tx, input?: unknown) {
    const st = await tx.doc(KuloStateDoc);
    const cfg = await tx.doc(KuloSettingsDoc);
    const updates: Update[] = input === undefined ? [] : await this.#saveSubconscious(tx, st, cfg, input);
    for (const id of systemSpecialists) {
      if (id === "orchestrator" && input !== undefined) continue;
      const agent = st.workspaceAgents?.[id];
      if (!agent || agent.assistant) continue;
      const direct = specialistConversation(st, id);
      if (!direct?.collaboration) continue;
      const effective = memberAssistant(st, direct.collaboration, id, cfg);
      const override = agent.thinkingLevelOverride;
      const followingPi = id === "orchestrator" && primaryAssistant(st, cfg)?.mainBrain;
      const thinkingLevelOverride = !followingPi && override && effective.defaultModel &&
        (effective.thinkingLevel !== override || !this.#supportsLiveEffort(effective)) ? undefined : override;
      if (thinkingLevelOverride === agent.thinkingLevelOverride && isDeepStrictEqual(direct.assistant && clone(direct.assistant), effective)) continue;
      const edit = await this.#saveSpecialist(tx, st, cfg, id, agent, {
        name: agent.name, avatar: agent.avatar, enabled: agent.enabled, thinkingLevelOverride, followChanged: true, combined: id === "orchestrator",
      });
      updates.push(...(edit.updates ?? []));
    }
    if (input === undefined) await this.#syncBackground(tx, st, cfg, updates);
    refreshEffortViews(st, cfg, this.#supportsLiveEffort);
    return updates;
  }

  async #syncBackground(tx: D.Tx, st: State, cfg: KuloDurableSettings, updates: Update[]) {
    const agent = st.workspaceAgents?.orchestrator;
    if (!agent || !specialistConversation(st, "orchestrator")) return;
    const update = await reconcileSelection(tx, st, cfg);
    if (!update) return;
    const change = updates.find(u => u[0] === "orchestrator");
    if (change) change[3] = update === "selection";
    else updates.push(["orchestrator", clone(agent), clone(agent), update === "selection"]);
  }

  async publishSystemAgentChanges(updates: Update[]) {
    await Promise.all(updates.map(update => this.onSystemAgentChange?.(...update)));
  }

  async refreshFollowingAgents(ctx: Context = BG) {
    const updates = await this.#d.harness.commit(tx => this.syncFollowingAgents(tx), ctx);
    if (!updates.length) return;
    await this.publishSystemAgentChanges(updates);
    await this.#d.publish(ctx);
  }

  listAgents(ctx: Context = BG) {
    return this.#d.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const specialists = systemSpecialists.flatMap(id => specialistConversation(st, id) ? [clone(st.workspaceAgents![id]!)] : []);
      const custom = Object.entries(st.workspaceAgents ?? {}).flatMap(([id, a]) => a.id === id && id !== "kulo" && !isSystemSpecialist(id) ? [a] : []);
      return [primary(st, await tx.doc(KuloSettingsDoc)), ...specialists, ...custom.map(clone)].map(a => editorView(st, a));
    }, ctx);
  }

  getEfforts(topicId: string, ctx: Context = BG) {
    return this.#d.harness.commit(async tx =>
      effortView(await tx.doc(KuloStateDoc), await tx.doc(KuloSettingsDoc), topicId, this.#supportsLiveEffort), ctx);
  }

  // The composer edits only effort. Leave the active turn's execution snapshot
  // alone, even when the same Agent is also responding in another conversation.
  async #setDefaultEffort(tx: D.Tx, st: State, cfg: KuloDurableSettings, id: string, level: P.ThinkingEffort) {
    const updates: Update[] = [];
    const changed = [id];
    if (id === "kulo") {
      for (const key of systemSpecialists) {
        const follower = st.workspaceAgents?.[key];
        if (!follower || follower.assistant || follower.thinkingLevelOverride || !specialistConversation(st, key)) continue;
        if (defaultMemberAssistant(st, key, cfg).thinkingLevel !== level && !primaryAssistant(st, cfg)?.mainBrain) changed.push(key);
      }
    }
    for (const key of changed) {
      const agent = own(st.workspaceAgents, key);
      const topic = agent && own(st.topics, agent.topicId);
      if (!agent || !topic || topic.deletedAt != null) throw unavailable();
      const before = clone(agent);
      if (key === id) {
        const current = defaultMemberAssistant(st, id, cfg);
        if (key === "kulo" && !topic.assistant) topic.assistant = clone(current);
        if (isSystemSpecialist(key) && !agent.assistant) agent.thinkingLevelOverride = level;
        else agent.assistant = withEffort(current, level);
      }
      agent.revision++;
      if (agent.systemRole) agent.bindingRevision = (agent.bindingRevision ?? 1) + 1;
      if (isSystemSpecialist(key)) updates.push([key, before, clone(agent), true]);
      topic.collaboration ??= { kind: "direct", members: [key], revision: 1 };
      if (await this.#d.busy(tx, topic.conversationId, st)) continue;
      topic.assistant = defaultMemberAssistant(st, key, cfg);
      if (!topic.assistant.mainBrain && isWorkspaceAgentEnabled(st, key)) {
        const cwd = topic.projectId ? (await tx.doc(KuloProjectsDoc)).projects[topic.projectId]?.workspaceDir : undefined;
        await this.#d.configure(tx, topic.conversationId as D.ConversationId, topic, cwd);
      }
    }
    if (id === "kulo" || id === "orchestrator") await this.#syncBackground(tx, st, cfg, updates);
    refreshEffortViews(st, cfg, this.#supportsLiveEffort, changed);
    return updates;
  }

  async saveEffort(input: unknown, ctx: Context = BG): Promise<P.WorkspaceEffortView> {
    if (!isRecord(input)) invalid();
    const { topicId, agentId, revision, thinkingLevel } = input;
    if (typeof topicId !== "string" || typeof agentId !== "string" || typeof revision !== "string"
      || (thinkingLevel !== null && typeof thinkingLevel !== "string")) invalid();
    const result = await this.#d.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const cfg = await tx.doc(KuloSettingsDoc);
      const current = () => effortView(st, cfg, topicId, this.#supportsLiveEffort);
      const view = current();
      if (view.revision !== revision) throw new KuloHttpError(409, "collaboration_changed", "成员或思考强度已变更，请重新选择。");
      const member = view.members.find(m => m.id === agentId);
      if (!member) invalid("请选择当前会话中的成员。");
      if (thinkingLevel === null ? !view.groupId : !member.options.some(o => o.id === thinkingLevel)) invalid("所选模型不支持这个思考强度。");
      const previous = view.groupId ? member.effort ?? null : member.defaultLevel;
      if (previous === thinkingLevel) return { view };
      if (thinkingLevel !== null) {
        await this.#validateAssistant(withEffort(defaultMemberAssistant(st, agentId, cfg, st.topics?.[topicId]?.collaboration), thinkingLevel), cfg, agentId);
      }
      let updates: Update[] = [];
      if (view.groupId) setGroupEffort(st, view.groupId, agentId, thinkingLevel);
      else updates = await this.#setDefaultEffort(tx, st, cfg, agentId, thinkingLevel!);
      return { view: current(), updates };
    }, ctx);
    if (result.updates) {
      await this.publishSystemAgentChanges(result.updates);
      await this.#d.publish(ctx);
    }
    return result.view;
  }

  async getPreferences(ctx: Context = BG): Promise<P.WorkspacePreferences> {
    const st = await this.#d.harness.snapshot(KuloStateDoc, ctx);
    return workspacePreferencesView(st);
  }

  savePreferences(input: unknown, ctx: Context = BG) {
    if (!isRecord(input)) invalid();
    const text = workspaceText(input.text, 16000, this.#d.redact);
    return this.#d.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const revision = st.workspacePreferences?.revision ?? 0;
      checkRevision(input.revision, revision);
      const previous = st.workspacePreferences?.text ?? "", count = st.workspaceMemory?.entries.length;
      const manual = reconcileWorkspaceEditor(st, EVERY_MEMBER, text, previous);
      if ((previous && !manual) || count !== st.workspaceMemory?.entries.length) markSourceRevoked(await tx.doc(BuiltinMemoryDoc));
      st.workspacePreferences = { revision: revision + 1, text: manual };
      if (st.workspaceMemory) delete st.workspaceMemory.sharedNeedsReview;
      return workspacePreferencesView(st);
    }, ctx);
  }

  async #ensureIdle(tx: D.Tx, st: State, topic: Topic, requireSettled = false) {
    if (await this.#d.busy(tx, topic.conversationId, st)
      || (requireSettled && findBlockingTopicTickets(st, topic.id, topic.conversationId).length)) {
      throw new KuloHttpError(409, "collaboration_busy", "请等待相关对话或任务结束后再修改。");
    }
  }

  // Allocate and link the conversation in one commit. A failed edit cannot leave
  // a second private conversation behind on retries.
  async #create(tx: D.Tx, st: State, title: string, collaboration: P.TopicCollaboration,
    assistant?: P.TopicAssistant, projectId?: string | null): Promise<Topic> {
    const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const project = projectId ? (await tx.doc(KuloProjectsDoc)).projects[projectId] : undefined;
    const now = Date.now();
    const id = `topic-${conv.id}`;
    st.conversationToTopic![String(conv.id)] = id;
    st.topics![id] = compact({
      id, conversationId: Number(conv.id), createdAt: now, updatedAt: now, title, collaboration, assistant, projectId: project?.id,
    });
    await this.#d.configure(tx, conv.id, st.topics![id]!, project?.workspaceDir);
    return st.topics![id]!;
  }

  async #updateAgentConversations(
    tx: D.Tx, st: State, id: string, direct: Topic, assistant: P.TopicAssistant | undefined, change: "disable" | "enable" | "rebind",
  ) {
    const cancel: NonNullable<Edit["cancel"]> = { tasks: [], inputs: [], sideQuestions: [], native: [] };
    for (const t of vals(st.topics)) {
      const c = t.collaboration;
      if (t.deletedAt != null || !c?.members.includes(id)) continue;
      const key = String(t.conversationId);
      const reply = st.workspaceReplies?.[key];
      const speaker = t.id === direct.id || reply?.author.id === id;
      if (change === "disable") {
        purgeWorkspaceWatches(st, t.conversationId, id);
        for (const [k, lane] of Object.entries(st.workspaceLanes ?? {})) {
          if (lane.groupCid !== t.conversationId || lane.memberId !== id) continue;
          const task = (await tx.doc(D.LiveDoc, Number(k) as D.ConversationId)).run?.taskId;
          if (task) cancel.tasks.push(task);
          if (lane.assistant.mainBrain) cancel.native.push(+k);
          if (st.workspaceRuns) delete st.workspaceRuns[k];
          lane.revision = -1;
        }
        // Keep the speaker marker until the abort settles. A late tool must
        // still see the disabled identity. Never abort a different speaker.
        if (speaker) {
          const cid = t.conversationId as D.ConversationId;
          if (t.assistant?.mainBrain) cancel.native.push(cid);
          cancel.sideQuestions.push(...await this.#d.closeSideQuestions(tx, t.id, cid, "Agent 已关闭"));
          const task = (await tx.doc(D.LiveDoc, cid)).run?.taskId;
          if (task) cancel.tasks.push(task);
          for (const input of (await tx.doc(D.InboxDoc, cid)).items) {
            if (input.mode !== "write") cancel.inputs.push(input.id);
          }
          if (st.pausedChats) delete st.pausedChats[key];
          if (reply) {
            reply.remaining = [];
            delete reply.remainingEfforts;
          }
        } else if (reply?.remaining.includes(id)) {
          reply.remaining = reply.remaining.filter(other => other !== id);
          if (reply.remainingEfforts) reply.remainingEfforts = reply.remainingEfforts.filter(e => e.id !== id);
        }
      } else if (speaker || reply?.remaining.includes(id)) {
        await this.#ensureIdle(tx, st, t);
      }
      if (speaker || reply?.remaining.includes(id)) {
        if (change === "disable") t.assistantRevision = (t.assistantRevision ?? 0) + 1;
        else invalidateReplies(st, t, t.id === direct.id ? assistant : undefined);
      }
      if (change !== "rebind") c.revision++;
    }
    if (change !== "disable") return;
    const pending = await tx.doc(PendingChatAttachmentsDoc);
    for (const [key, draft] of Object.entries(pending.messages)) {
      const target = draft as typeof draft & { workspaceAuthor?: P.WorkspaceAuthor; remaining?: string[] };
      if (draft.topicId !== direct.id && target.workspaceAuthor?.id !== id && !target.remaining?.includes(id)) continue;
      await writeDeliveryReceipt(tx, draft.receipt, { topicId: draft.topicId, conversationId: draft.conversationId },
        "admitted", { error: "workspace_agent_disabled" });
      delete pending.messages[key];
    }
    return cancel;
  }

  async #saveSpecialist(
    tx: D.Tx, st: State, cfg: KuloDurableSettings, id: SystemSpecialist, old: Agent, edit: SpecialistEdit,
  ): Promise<Edit> {
    const { name, avatar, assistant, thinkingLevelOverride, enabled = old.enabled !== false, consent, followChanged } = edit;
    const direct = specialistConversation(st, id);
    if (!direct?.collaboration || direct.archived) throw unavailable();
    const previous = direct.assistant && clone(direct.assistant);
    const modelChanged = !!followChanged || old.thinkingLevelOverride !== thinkingLevelOverride
      || !isDeepStrictEqual(assistant, old.assistant && clone(old.assistant));
    const toggled = enabled !== (old.enabled !== false);
    const changed = modelChanged || toggled;
    const cancel = changed ? await this.#updateAgentConversations(tx, st, id, direct, assistant,
      !toggled ? "rebind" : enabled ? "enable" : "disable") : undefined;
    direct.collaboration.enabled = enabled;
    direct.title = name;
    if (avatar) direct.collaboration.avatar = avatar;
    else delete direct.collaboration.avatar;
    const next = compact({
      id, name, avatar, topicId: direct.id, systemRole: id, enabled, assistant, thinkingLevelOverride, instructions: "", memory: "",
      revision: old.revision + 1, bindingRevision: (old.bindingRevision ?? 1) + Number(changed),
    });
    const before = clone(old);
    st.workspaceAgents![id] = next;
    if (changed) {
      direct.assistant = memberAssistant(st, direct.collaboration, id, cfg);
      if (enabled) await this.#d.configure(tx, direct.conversationId as D.ConversationId, direct);
    }
    // Effort changes invalidate cached runs but leave the destination and its background consent intact.
    const current = direct.assistant;
    const effortOnly = consent === undefined && !toggled && !!before.assistant === !!assistant
      && !!previous && !!current && (previous.mainBrain
        ? previous.mainBrain.provider === current.mainBrain?.provider && previous.mainBrain.clientId === current.mainBrain.clientId
          && previous.mainBrain.modelId === current.mainBrain.modelId
        : !current.mainBrain && previous.defaultModel === current.defaultModel && previous.defaultProvider === current.defaultProvider);
    const update: Update | undefined = changed || consent !== undefined ? [id, before, clone(next), effortOnly] : undefined;
    if (update && !edit.combined) await this.onSystemAgentUpdate?.(tx, id, before, update[2], consent);
    return { agent: clone(next), updates: update && [update], cancel };
  }

  async saveAgent(input: unknown, ownerId?: string, ctx: Context = BG) {
    if (!isRecord(input)) invalid();
    const { id: requestedId, assistant: model, allowBackgroundInference: consent, enabled } = input;
    if (requestedId !== undefined && typeof requestedId !== "string") invalid();
    const specialist = isSystemSpecialist(requestedId);
    const combined = input.subconsciousModel !== undefined;
    if (combined && requestedId !== "kulo") invalid();
    const onlyBackground = combined && input.name === undefined;
    if (onlyBackground && Object.keys(input).some(k => !["id", "revision", "subconsciousModel"].includes(k))) invalid();
    const effort = input.thinkingLevelOverride;
    if (effort != null && (!specialist || typeof effort !== "string")) invalid("思考强度无效。");
    if (input.systemRole !== undefined && (input.systemRole !== requestedId || (!specialist && requestedId !== "kulo"))) invalid();
    if (enabled !== undefined) {
      const alwaysEnabled = requestedId === "kulo" || requestedId === "orchestrator";
      if (typeof enabled !== "boolean" || !requestedId) invalid();
      if (alwaysEnabled && !enabled) invalid("Kulo 和内置计划管理服务必须保持启用。");
    }
    if (consent !== undefined && (requestedId !== "orchestrator" || typeof consent !== "boolean")) invalid();
    const name = onlyBackground ? "" : workspaceText(input.name, 80, this.#d.redact, true);
    if (["all", "所有人", "全体成员", "全员"].includes(comparableName(name)) || comparableName(name).startsWith("@")) invalid("请更换 Agent 名称。");
    const partial = combined || specialist || (enabled !== undefined && requestedId !== "kulo");
    const instructions = partial && input.instructions === undefined ? undefined : workspaceText(input.instructions, 32000, this.#d.redact);
    const memory = partial && input.memory === undefined ? undefined : workspaceText(input.memory, 32000, this.#d.redact);
    if (specialist && (instructions || memory)) invalid("系统成员的职责和记忆由主机管理。");
    const result = await this.#d.harness.commit(async (tx): Promise<Edit> => {
      const st = await tx.doc(KuloStateDoc);
      const cfg = await tx.doc(KuloSettingsDoc);
      ensureDefaultRootTopic(st, cfg.presentation.agentName);
      const id = requestedId ?? `agent-${randomUUID()}`;
      const main = primary(st, cfg);
      const old = id === "kulo" ? main : own(st.workspaceAgents, id);
      if (requestedId !== undefined && !old) throw unavailable();
      checkRevision(input.revision, old?.revision);
      if (onlyBackground) {
        const updates = await this.#saveSubconscious(tx, st, cfg, input.subconsciousModel);
        refreshEffortViews(st, cfg, this.#supportsLiveEffort, ["orchestrator"]);
        return { agent: editorView(st, main), updates };
      }
      if (id === "orchestrator" && (model !== undefined || consent !== undefined || effort !== undefined) &&
        (await tx.doc(AssistantDoc)).backgroundModel.editorBound) throw changed();
      if (consent === true || input.expectedModelRevision !== undefined) {
        checkRevision(input.expectedModelRevision, cfg.revisions.model);
      }
      if (input.expectedRolesRevision !== undefined) checkRevision(input.expectedRolesRevision, cfg.revisions.roles);
      if ([main, ...vals(st.workspaceAgents).filter(a => a.id !== "kulo")]
        .some(a => a.id !== id && comparableName(a.name) === comparableName(name))) {
        const reserved = comparableName(st.workspaceAgents?.orchestrator?.name ?? "") === comparableName(name);
        throw new KuloHttpError(409, "agent_name_in_use", reserved ? "该名称已保留，请换一个名称。" : "该名称已被其他 Agent 使用。");
      }
      const avatar = workspaceAvatar(input.avatar, old?.avatar);
      const initial = old ? old.assistant && clone(old.assistant) : main.assistant;
      let assistant: P.TopicAssistant | undefined;
      if (specialist && model === null) {
        assistant = undefined;
      } else if (model == null || (initial && isDeepStrictEqual(model, initial))) {
        if (model && initial) assertAssistantAllowed(initial, id);
        assistant = old ? initial
          : initialAgentAssistant(initial, cfg, await checkAssistantModel(initial, this.#d.checkAssistantModel));
      } else {
        if (!isRecord(model)) invalid("请选择可用的模型。");
        assistant = await this.#validateAssistant(model as unknown as P.TopicAssistant, cfg, id);
      }
      if (isSystemSpecialist(id) && old) {
        const mb = assistant?.mainBrain;
        if (mb) {
          if (mb.provider !== "acp:pi" || !mb.clientId || !P.isPiModelId(mb.modelId) ||
            !P.FALLBACK_EXTERNAL_EFFORTS.pi!.includes(mb.thinkingLevel)) invalid("系统成员仅支持直连模型或已验证的 Pi。");
          if (consent) checkRevision(input.expectedRolesRevision, cfg.revisions.roles);
        }
        const changedAvatar = avatar && old.avatar !== avatar;
        if (effort != null && effort !== old.thinkingLevelOverride) {
          const followed = followedAssistant(st, cfg);
          if (assistant || !followed) invalid("请选择跟随 Kulo 的直连模型。");
          await this.#validateAssistant({ ...followed, thinkingLevel: effort }, cfg, id);
        }
        const thinkingLevelOverride = assistant ? undefined : effort === undefined ? old.thinkingLevelOverride : effort ?? undefined;
        const edit = await this.#saveSpecialist(tx, st, cfg, id, old, { name, avatar, assistant, thinkingLevelOverride, enabled, consent });
        refreshEffortViews(st, cfg, this.#supportsLiveEffort, [id]);
        if (avatar && changedAvatar) bindPresentationAvatarUploads(this.#d.uploads, { avatar }, ownerId);
        return edit;
      }
      const active = id === "kulo" || (enabled ?? old?.enabled ?? true);
      const toggled = active !== (old?.enabled !== false);
      let cancel: Edit["cancel"];
      const direct: P.TopicCollaboration = {
        kind: "direct", members: [id], ...(id !== "kulo" && { enabled: active }), ...(avatar && { avatar }),
        revision: (old ? st.topics?.[old.topicId]?.collaboration?.revision ?? 0 : 0) + 1,
      };
      let topic: Topic;
      if (old) {
        const previous = own(st.topics, old.topicId);
        if (!previous || previous.deletedAt != null) throw unavailable();
        topic = previous;
        if (toggled) {
          if (topic.archived || topic.collaboration?.kind !== "direct" || topic.collaboration.members.length !== 1 ||
            topic.collaboration.members[0] !== id) throw unavailable();
          cancel = await this.#updateAgentConversations(tx, st, id, topic, assistant, active ? "enable" : "disable");
          if (assistant) topic.assistant = clone(assistant);
        } else {
          for (const t of vals(st.topics)) {
            if (t.deletedAt != null || (t.id !== topic.id && !t.collaboration?.members.includes(id))) continue;
            await this.#ensureIdle(tx, st, t);
            invalidateReplies(st, t, t.id === topic.id ? assistant : t.collaboration?.legacyAssistant);
          }
        }
        topic.collaboration = direct;
        topic.title = id === "kulo" ? `与 ${name} 对话` : name;
      } else {
        topic = await this.#create(tx, st, name, direct, assistant);
      }
      const revision = (old?.revision ?? 0) + 1 - (id === "kulo" ? cfg.revisions.presentation + cfg.revisions.model : 0);
      if (id === "kulo" && (name !== main.name || avatar !== main.avatar)) {
        applySettingsBlockUpdate(cfg, "presentation", cfg.revisions.presentation, {
          agentName: name, workbenchName: cfg.presentation.workbenchName, avatar: avatar ?? null,
        });
      }
      if (avatar && old?.avatar !== avatar) bindPresentationAvatarUploads(this.#d.uploads, { avatar }, ownerId);
      st.workspaceAgents ??= {};
      const count = st.workspaceMemory?.entries.length;
      const manual = memory === undefined ? old?.memory ?? "" : reconcileWorkspaceEditor(st, id, memory, old?.memory ?? "");
      if ((old?.memory && !manual) || count !== st.workspaceMemory?.entries.length) markSourceRevoked(await tx.doc(BuiltinMemoryDoc));
      st.workspaceAgents[id] = compact({
        id, name, avatar, topicId: topic.id, revision, assistant, instructions: instructions ?? old?.instructions ?? "", memory: manual,
        ...(id === "kulo" ? {
          systemRole: "kulo" as const, enabled: true,
          bindingRevision: (main.bindingRevision ?? 1) + Number(!isDeepStrictEqual(main.assistant, assistant)),
        } : { enabled: active, bindingRevision: toggled ? (old?.bindingRevision ?? 0) + 1 : old?.bindingRevision }),
      });
      const updates = id === "kulo" ? await this.syncFollowingAgents(tx, input.subconsciousModel) : undefined;
      refreshEffortViews(st, cfg, this.#supportsLiveEffort, [id, ...(updates ?? []).map(u => u[0])]);
      // Private delegation can relay a result before another user message configures the conversation.
      if (old && active && assistant?.defaultModel && !assistant.mainBrain && (toggled || !isDeepStrictEqual(initial, assistant))) {
        const cwd = topic.projectId ? (await tx.doc(KuloProjectsDoc)).projects[topic.projectId]?.workspaceDir : undefined;
        await this.#d.configure(tx, topic.conversationId as D.ConversationId, topic, cwd);
      }
      if (id === "kulo" && assistant && !assistant.mainBrain &&
          (main.assistant?.mainBrain || main.assistant?.defaultProvider !== assistant.defaultProvider || main.assistant?.defaultModel !== assistant.defaultModel)) {
        await startApiContext(tx, topic.conversationId, null);
      }
      return { agent: editorView(st, id === "kulo" ? primary(st, cfg) : clone(st.workspaceAgents[id]!)), updates, cancel };
    }, ctx);
    try {
      await this.#publishAgentEdit(result, ctx);
    } catch (cause) {
      agentRefreshFailed(cause);
    }
    return result.agent;
  }

  async #publishAgentEdit(result: Edit, ctx: Context) {
    if (result.updates?.length || result.cancel) {
      const h = this.#d.harness;
      await Promise.all([
        this.publishSystemAgentChanges(result.updates ?? []),
        result.cancel && this.onAgentDisabled?.(result.agent.id),
        result.cancel && this.#d.abortSideQuestions(result.cancel.sideQuestions, BG),
        result.cancel && this.#d.recheckVoiceTargets(),
        ...(result.cancel?.native ?? []).map(cid => this.#d.abortNative?.(cid)),
        ...(result.cancel?.inputs ?? []).map(async sid => (await h.submission(sid, BG))?.abort(BG)),
        ...(result.cancel?.tasks ?? []).map(tid => h.abortTask(tid, BG)),
      ]);
    }
    await this.#d.publish(ctx);
  }

  async deleteAgent(id: string, revision: unknown, ctx: Context = BG) {
    if (id === "kulo") throw new KuloHttpError(409, "primary_agent", "不能删除主 Agent。");
    if (isSystemSpecialist(id)) throw new KuloHttpError(409, "system_agent", "不能删除系统 Agent。");
    const sideQuestions = await this.#d.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const agent = own(st.workspaceAgents, id);
      if (!agent) throw unavailable();
      checkRevision(revision, agent.revision);
      const direct = own(st.topics, agent.topicId);
      if (!direct || direct.deletedAt != null || direct.collaboration?.kind !== "direct") throw unavailable();
      for (const t of vals(st.topics)) {
        const c = t.collaboration;
        if (t.deletedAt != null || !c?.members.includes(id)) continue;
        await this.#ensureIdle(tx, st, t, true);
        purgeWorkspaceWatches(st, t.conversationId, id);
        invalidateReplies(st, t);
        if (t.id === agent.topicId) continue;
        c.members = c.members.filter(member => member !== id);
        if (c.thinkingLevels) {
          delete c.thinkingLevels[id];
          if (!Object.keys(c.thinkingLevels).length) delete c.thinkingLevels;
        }
        if (!c.members.length) throw empty();
        if (c.adminId === id) delete c.adminId;
        c.revision++;
      }
      // Removing the direct-chat scope must not turn its transcript into a
      // source of personal history for other Agents. Keep the visible archive.
      await invalidateMovedSummary(tx, direct.conversationId);
      await startApiContext(tx, direct.conversationId, null);
      delete direct.collaboration;
      direct.archived = true;
      direct.updatedAt = Date.now();
      purgeWorkspaceMemory(st, e => e.owner === id);
      delete st.workspaceAgents![id];
      return this.#d.closeSideQuestions(tx, direct.id, direct.conversationId, "Agent 已删除");
    }, ctx);
    await this.#d.abortSideQuestions(sideQuestions, ctx);
    await this.#d.publish(ctx);
    return { deleted: id };
  }

  async #updateItems(tx: D.Tx, st: State, parentId: string, parent: P.TopicCollaboration) {
    for (const t of childItems(st, parentId)) {
      const c = t.collaboration!;
      const members = c.members.filter(id => parent.members.includes(id));
      if (!members.length) throw empty();
      const admin = parent.adminId && members.includes(parent.adminId) ? parent.adminId : undefined;
      const directories = inheritedDirectories(t, parent);
      const directoriesChanged = !isDeepStrictEqual(clone(c.directories ?? []), directories);
      if (members.length === c.members.length && c.adminId === admin && !directoriesChanged) continue;
      await this.#ensureIdle(tx, st, t, directoriesChanged);
      if (directoriesChanged) purgeWorkspaceWatches(st, t.conversationId);
      else for (const id of c.members) if (!members.includes(id)) purgeWorkspaceWatches(st, t.conversationId, id);
      c.members = members;
      if (admin) c.adminId = admin;
      else delete c.adminId;
      if (directories.length) c.directories = clone(directories);
      else delete c.directories;
      c.revision++;
      invalidateReplies(st, t, c.legacyAssistant);
    }
  }

  async saveTopic(input: unknown, ownerId?: string, ctx: Context = BG, source: "desktop" | "mobile" = "desktop") {
    if (!isRecord(input)) invalid();
    const topic = await this.#d.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const cfg = await tx.doc(KuloSettingsDoc);
      ensureDefaultRootTopic(st, cfg.presentation.agentName);
      const old = input.id === undefined ? undefined : workspaceTopic(st, input.id);
      const previous = old?.collaboration;
      checkRevision(input.revision, old ? previous?.revision ?? 0 : undefined);
      const title = workspaceText(input.title === undefined ? old?.title : input.title, 120, this.#d.redact, true);
      if (input.parentId !== undefined && old && input.parentId !== previous?.parentId) invalid("不能更改事项所属话题。");
      const parentId = input.parentId === undefined ? previous?.parentId : input.parentId;
      const parent = parentId === undefined ? undefined : workspaceTopic(st, parentId);
      if (source === "mobile") {
        // Check the actual target inside the revision-checked transaction.
        if (old) {
          const field = previous?.kind === "topic" ? "members" : previous?.kind === "item" ? "done" : undefined;
          if (!field || !Object.hasOwn(input, field) || Object.keys(input).some(k => !["id", "revision", field].includes(k))) {
            invalid("手机上只能调整群成员或标记事项完成状态。");
          }
        } else if (parent) {
          if (parent.collaboration?.kind !== "topic" || input.members !== undefined || input.done !== undefined) invalid("请在群聊下新建事项。");
        } else if (!Array.isArray(input.members)) invalid("请选择群成员。");
      }
      if (parent?.collaboration?.kind === "item" || parent?.draft) invalid("请选择已有话题。");
      if (parent && (input.avatar !== undefined || input.note !== undefined || input.directories !== undefined || input.adminId !== undefined)) {
        invalid("请在所属话题中调整头像、说明、管理员和目录。");
      }
      if (input.done !== undefined && (!parent || typeof input.done !== "boolean")) invalid("只有事项可标记完成。");
      // Completion only marks the item. A revoked directory must still block new
      // access and dispatch, but it cannot prevent recording completed work.
      if (old && previous?.kind === "item" && typeof input.done === "boolean"
          && Object.keys(input).every(k => ["id", "revision", "done"].includes(k))) {
        previous.done = input.done;
        previous.revision++;
        old.updatedAt = Date.now();
        return clone(old);
      }
      const inherited = parent?.collaboration;
      const inheritedMembers = inherited?.members.filter(id => isGroupParticipant(st, id));
      if (!old && inheritedMembers?.length === 0) invalid("请先为所属话题添加一位可参与对话的成员。");
      const members = workspaceMembers(input.members === undefined ? previous?.members ?? inheritedMembers ?? ["kulo"] : input.members, st, parent, previous);
      for (const id of members) if (!previous?.members.includes(id)) assertWorkspaceAgentEnabled(st, id);
      const adminId = parent
        ? (inherited?.adminId && members.includes(inherited.adminId) ? inherited.adminId : undefined)
        : selectAdmin(input.adminId === undefined ? previous?.adminId : input.adminId, members);
      if (!parent && adminId === "orchestrator" && adminId !== previous?.adminId) invalid("请选择能参与对话的成员担任管理员。");
      if (adminId && adminId !== previous?.adminId) assertWorkspaceAgentEnabled(st, adminId);
      const avatar = workspaceAvatar(input.avatar, previous?.avatar);
      const note = input.note === undefined ? previous?.note : workspaceText(input.note, 32000, this.#d.redact);
      const projects = await tx.doc(KuloProjectsDoc);
      const legacy = parent?.projectId ?? old?.projectId;
      if (legacy) projectScope({ projectId: legacy, collaboration: previous ?? inherited }, projects);
      const directories = workspaceDirectories(parent ? inheritedDirectories(old, inherited)
        : input.directories === undefined ? previous?.directories ?? [] : input.directories, projects);
      const collab: P.TopicCollaboration = compact({
        kind: parent ? "item" as const : "topic" as const, revision: (previous?.revision ?? 0) + 1,
        members, adminId, avatar, parentId: parent?.id, note: note || undefined,
        done: parent ? (typeof input.done === "boolean" ? input.done : old ? previous?.done : false) : undefined,
        legacyGrantRevision: previous?.legacyGrantRevision,
        directories: directories.length ? directories : undefined,
      });
      if (!parent && previous?.thinkingLevels) {
        const pins = Object.entries(previous.thinkingLevels).filter(([id]) => members.includes(id));
        if (pins.length) collab.thinkingLevels = Object.fromEntries(pins);
      }
      let t: Topic;
      if (old) {
        t = old;
        const directoriesChanged = !isDeepStrictEqual(clone(previous?.directories ?? []), directories);
        const selectionChanged = !isDeepStrictEqual(clone(previous?.members ?? ["kulo"]), members) || previous?.adminId !== adminId;
        const legacyAssistant = previous ? previous.legacyAssistant : old.assistant;
        if (!selectionChanged && legacyAssistant) collab.legacyAssistant = clone(legacyAssistant);
        if (directoriesChanged || selectionChanged || previous?.note !== collab.note || !previous) {
          await this.#ensureIdle(tx, st, t, directoriesChanged);
          if (directoriesChanged) purgeWorkspaceWatches(st, t.conversationId);
          else for (const id of previous?.members ?? []) if (!members.includes(id)) purgeWorkspaceWatches(st, t.conversationId, id);
          // A classic conversation keeps its explicit AI until the owner changes
          // the participants. Merely editing a title or TOPIC.md cannot replace it.
          invalidateReplies(st, t, selectionChanged ? undefined : t.assistant);
        }
        if (previous?.members.some(id => !members.includes(id)) || previous?.directories?.some(ref =>
          !directories.some(next => next.projectId === ref.projectId && next.grantRevision === ref.grantRevision))) {
          markSourceRevoked(await tx.doc(BuiltinMemoryDoc));
        }
        if (!parent) await this.#updateItems(tx, st, t.id, collab);
        t.title = title;
        t.collaboration = collab;
        t.updatedAt = Date.now();
        delete t.draft;
        const jobs = st.topicTitles?.[t.id];
        if (jobs?.status === "pending" || jobs?.status === "failed") jobs.status = "cancelled";
      } else {
        t = await this.#create(tx, st, title, collab, undefined, legacy);
      }
      if (avatar && previous?.avatar !== avatar) bindPresentationAvatarUploads(this.#d.uploads, { avatar }, ownerId);
      return clone(t);
    }, ctx);
    await this.#d.publish(ctx);
    return topic;
  }
}
