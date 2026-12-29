import { feedbackGuide } from "./interaction-feedback.js";
import { declaresSpeech, speechText } from "./speech-format.js";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Message, Model, Models, ModelsSimpleStreamOptions, SystemMessage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { estimateBudgetMessageTokens as estimateMessageTokens } from "./context-token-estimate.js";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import {
  AssistantEntry, CompactionEntry, GenerationTask, InboxDoc, LiveDoc, ProviderDoc, ToolResultEntry, ToolTask, hook, section,
  type Agent, type ContextView, type ConversationId, type EntryRecord, type Harness, type HookApi, type PromptSection, type Tx,
} from "@earendil-works/pi-durable";
import type { CompactionConfig } from "@kulo/protocol";
import { extractContentText, extractRawUserQuery, inputPositions, isRealUserEntry, runInput, withoutPriorPrivateBatches } from "./builtin-memory-entries.js";
import { projectScope } from "./chat-project-scope.js";
import { chatDeviceContext } from "./chat-device-context.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { projectReplyImages, replyImages } from "./reply-images.js";
import { fingerprint, prefixConfiguration, prefixDigest as digest, signedEnd, unsafePrefixBody } from "./model-native-tools.js";
import { SignedRunawayHints } from "./model-runaway.js";
import { contextFailure } from "./run-failure-stage.js";
import { RecoveryInput } from "./run-failure-entry.js";
import { recoveryContext } from "./conversation-recovery.js";
import { recordGeneration } from "./conversation-links.js";
import { generationProof, recordReview, reviewRequest, reviewSource, type ReviewSource } from "./delivery-observation.js";
import { deliveryTransport } from "./delivery-transport.js";
import { historyQuotes } from "./builtin-memory-entries.js";
import { observeGeneration, type GenerationSource } from "./runtime-observation.js";
import { preparedRecall } from "./recall-observation.js";
import { containsSummary, replayVisibleMessages, retainedReplay, sanitizeCompactionHistory } from "./compaction-redaction.js";
import { compactedUserEvidence, type SummaryProof } from "./compaction-evidence.js";
import { shouldRecallCompactedEvidence } from "./compaction-recall.js";
import { computeAgentContextThresholds } from "./config.js";
import { fitGenerationRequest } from "./context-request-budget.js";
import { asRecord } from "./core/validation.js";
import { CONTEXT_AUTHORITY_CHANGED as changed, authorityEpoch, contextAuthorityStamp, contextAuthorityStampInTx, type ContextAuthorityStamp } from "./native-memory-scope.js";
import { consumePrivateAttachNextInTx, publicationContext } from "./proactive-delivery.js";
import { KuloProjectsDoc } from "./projects.js";
import { Handover } from "./topic-api-handover.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { consumeDeferredMailboxInTx, prepareMainBrainNaturalTurnInTx } from "./work-handoff.js";
import { isNaturalForegroundUserTurnEntries } from "./work-handoff-parse.js";
import { readClosedContextInTx } from "./work-continuity.js";
import { formatClosedContext, type ClosedContext } from "./working-memory.js";
import { isScopedWorkspace, workspaceTopic } from "./workspace-context.js";
import { voicePlaybackNotes } from "./voice-call-projection.js";
import { projectVoiceMessages } from "./voice-transcripts.js";
import { project, TurnContextDoc, type Block, type PrefixLease, type SignedPrefix, type TurnContextState as State } from "./turn-projection.js";

export { TurnContextDoc, type PrefixLease } from "./turn-projection.js";
export { fingerprint, prefixConfiguration, signedEnd, unsafePrefixBody } from "./model-native-tools.js";
const stampKey = "kulo_context_stamp";
const rotating = new Set(["kulo_preferences", "kulo_workspace", "kulo_envs", "kulo_projects", "kulo_voice_facts", "kulo_media"]);

export function boundSummaryProof(head: EntryRecord, summaries?: readonly SummaryProof[]) {
  const message = head.model?.[0];
  if (!CompactionEntry.is(head) || message?.role !== "user") return;
  const binding = digest(extractContentText(message.content).join("\n").trim());
  return summaries?.find(s => s.first === head.head && s.digest === binding);
}

export function prefixTtlMs(model: Pick<Model<Api>, "provider" | "api">, retention?: ModelsSimpleStreamOptions["cacheRetention"]) {
  if (retention === "none") return 0;
  if (model.api === "anthropic-messages" || model.provider === "anthropic") return (retention === "long" ? 60 : 5) * 60_000;
  return 30 * 60_000;
}

function skills(catalog?: string | null) {
  const rows = new Map<string, string>();
  for (const line of catalog?.split("\n") ?? []) {
    if (!line.startsWith('{"id":')) continue;
    const skill = asRecord(JSON.parse(line));
    if (typeof skill?.id === "string") rows.set(skill.id, String(skill.version));
  }
  return rows;
}

function changes(base: SystemMessage, current: SystemMessage) {
  const updates: [string, string][] = [];
  const prev = base.sections ?? {}, next = current.sections ?? {};
  for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (key === "kulo_skills") {
      const known = skills(prev[key]);
      for (const [id, version] of skills(next[key])) {
        if (known.get(id) !== version) updates.push(["skill:" + id, "Available via kulo_skill_read: " + JSON.stringify({ id, version })]);
      }
    } else if (prev[key] !== next[key]) {
      updates.push([key, `Updated ${key} (supersedes previous):\n${next[key] ?? "(removed)"}`]);
    }
  }
  return updates;
}

function freezeSystem(state: State, current: SystemMessage, refresh: boolean, registered: Set<string>) {
  const base: SystemMessage = !refresh && state.baseline ? JSON.parse(state.baseline) : current;
  const tools = new Map(current.toolsAdded?.map(t => [t.name, t]));
  const names = new Set(base.toolsAdded?.map(t => t.name));
  // Only a transport outage retains a declaration. Never bring back a
  // filtered tool in a private note, a preview, or a restricted workspace.
  const restricted = current.sections?.kulo_private_note || current.sections?.kulo_staged_decision;
  // A registered tool missing only from the projected request was deliberately
  // filtered by a policy hook. Missing registrations with the same authority
  // keep their original slot until the catalog can be rebuilt.
  const offered = (base.toolsAdded ?? []).filter(t => tools.has(t.name) || (!restricted && !registered.has(t.name)));
  // Explicit tool_search activations must remain executable in this round.
  for (const tool of tools.values()) if (!names.has(tool.name)) offered.push(tool);
  const result = { ...base, toolsAdded: offered };
  state.baseline = JSON.stringify(result);
  return result;
}

function freeze(state: State, id: number, pairs: [string, string][]) {
  if (state.turns[id]) return;
  const active = new Set(Object.values(state.turns).flatMap(turn => turn.blocks.map(b => b.key + ":" + b.digest)));
  const blocks: Block[] = [];
  for (const [key, text] of pairs) {
    const hash = digest(text);
    if (!text || active.has(key + ":" + hash)) continue;
    blocks.push({ key, digest: hash, text });
    active.add(key + ":" + hash);
  }
  state.turns[id] = { inputEntryId: id, blocks };
}

// A reset starts at the actual user message, not at the beginning of its
// entry. Durable edits can prepend memory to that same entry. Keep the cut
// across tool calls, later user turns and cache reuse until the head changes.
function resetStart(head: ContextView["head"]) {
  if (head && Handover.is(head) && head.data.revoked === true && head.head !== head.id) return head.head;
}

type Permit = {
  observation?: GenerationSource;
  review?: ReviewSource;
  cid: ConversationId; epoch: string; stamp: ContextAuthorityStamp; head: number; route: string;
  modelId: string; compaction?: Agent["compaction"];
  previous?: PrefixLease["projection"];
  prefix?: State["signed"]; configuration: string;
  checks: Array<{ source: string; allowed: (tx: Tx) => Promise<boolean> }>;
};
type Attempt = { preparationStarted: number; permit?: Permit; failure?: Error; localBatch?: (model: Model<Api>) => boolean };
type Source = {
  memberRequests?: import("./member-observation.js").MemberRequests;
  reviewBuild?: () => ReviewSource["build"];
  runtimeArtifact?: string;
  uploads?: import("./main-brain-attachments.js").MainBrainUploadReader;
  harness: () => Harness; redact: (s: string) => string; mcpAuthority: () => string;
  receipt: (cid: number, st?: Readonly<KuloDurableState>) => string | undefined;
  getCompactionConfig: () => CompactionConfig; wireRatio: (cid: number, model: Model<Api>) => number;
  memoryActive: () => boolean; sharedMemoryActive: () => boolean;
};

function retire(doc: State) {
  doc.turns = {};
  delete doc.replayThrough;
  delete doc.signed;
  delete doc.baseline;
  delete doc.lease;
  delete doc.receipt;
}

// Only the provider's opaque state needs an exact match. The committed
// reply and the authorized input to its generation are both part of it.
function reusablePrefix(view: ContextView, history: readonly Message[], proof?: SignedPrefix) {
  const end = signedEnd(history);
  if (!proof) return end < 0;
  if (!proof.task || end !== proof.count || digest(history.slice(0, end)) !== proof.digest) return false;
  const answer = view.entries.findLast(e => e.byTaskId === proof.task && AssistantEntry.is(e));
  return digest(answer?.model?.[0]) === digest(history[end]);
}

// Only the admitted instruction and its committed calls/results are immutable.
// System sections may change and memory can prepend context to the instruction.
function intactTranscript(view: ContextView, first: number) {
  const edited = new Set(view.entries.flatMap(e => e.id >= first && e.edits ? e.edits.map(edit => edit.target) : []));
  return view.entries.every((entry, i) => {
    if (entry.id < first || !edited.has(entry.id) || !entry.model?.length) return true;
    const current = view.contributions[i] ?? [];
    if (AssistantEntry.is(entry) || ToolResultEntry.is(entry)) return digest(entry.model) === digest(current);
    if (!isRealUserEntry(entry)) return true;
    return current.slice(0, -entry.model.length).every(m => m.role === "user")
      && digest(entry.model) === digest(current.slice(-entry.model.length));
  });
}

const closedKey = (row: ClosedContext) => "closed:" + digest(row);
const closedKeys = (state: State) => new Set(Object.values(state.turns)
  .flatMap(t => t.blocks.filter(b => b.key.startsWith("closed:")).map(b => b.key)));

export function leasedProjection(state: Readonly<State>, view: ContextView, cut: number, messages: readonly Message[],
  configuration: string, model: Model<Api>, sessionId: string, now: number) {
  const lease = state.lease;
  // A shared-prefix summary would extend a settled note beyond its revocable seven-day window.
  if (Object.values(state.turns).some(t => t.blocks.some(b => b.key.startsWith("closed:")))) return;
  if (!lease?.projection || lease.projectionVersion !== 2 || !state.baseline || !lease.retention || lease.retention === "none"
    || lease.unsafeWire !== false || lease.configuration !== configuration || state.epoch !== lease.authorityEpoch
    || lease.headEntryId !== Number(view.head?.id ?? 0) || now - lease.lastSuccessfulAt >= (state.ttl ?? 0)
    || lease.routeFingerprint !== digest([state.route, sessionId, lease.retention, model.api, model.provider, model.id])) return;
  const system: SystemMessage = JSON.parse(state.baseline);
  if (system.sections?.kulo_private_note || system.sections?.kulo_staged_decision) return;
  const positions = inputPositions({ ...view, entries: view.entries.slice(0, cut), contributions: view.contributions.slice(0, cut) }, messages);
  const projected = project(messages, positions, system, state, -1, [], resetStart(view.head));
  const proof = fingerprint({ messages: projected });
  if (!proof.messageDigests.length || proof.systemHash !== lease.projection.systemHash || proof.toolsHash !== lease.projection.toolsHash
    || proof.messageDigests.some((d, i) => lease.projection!.messageDigests[i] !== d)) return;
  return { messages: projected, lease, sessionId };
}

export function createTurnContext(source: Source) {
  const baselines = new WeakMap<AbortSignal, () => Promise<void>>();
  const preparing = new WeakSet<object>();
  const queries = new WeakMap<object, string>();
  const devices = new WeakMap<object, ReturnType<typeof chatDeviceContext>>();
  const attempts = new WeakMap<AbortSignal, Attempt>();
  const hints = new SignedRunawayHints();
  const dynamic: PromptSection[] = [];
  const epoch = (stamp: ContextAuthorityStamp) => authorityEpoch(stamp, source.mcpAuthority());
  const readStamp = (api: HookApi, ctx: Context) => contextAuthorityStamp(api, ctx, +api.conversationId);
  const marker = section(stampKey, async (input, ctx) => {
    preparing.add(input);
    // renderSections otherwise retains yesterday's value after a thrown error.
    try { return epoch(await contextAuthorityStamp(input.read, ctx, +input.conversationId)); }
    catch { return "unavailable"; }
  }, { tag: false });

  function partition(s: PromptSection): PromptSection {
    if (!rotating.has(s.key)) return s;
    dynamic.push(s);
    // Voice and settings still render their own independent prompts.
    return { ...s, render: (input, ctx) => preparing.has(input) ? undefined : s.render(input, ctx) };
  }

  async function invalidate(cid: ConversationId, ctx: Context, reason: string): Promise<never> {
    console.warn("[KuloContext] prepare", +cid, reason);
    await source.harness().commit(async tx => {
      const doc = await tx.doc(TurnContextDoc, cid);
      retire(doc);
      doc.epoch = "revoked";
    }, ctx);
    throw new Error(changed);
  }

  const begin = hook(GenerationTask, {
    beforeRequest: (_request, _api, ctx) => {
      if (ctx.abortSignal) attempts.set(ctx.abortSignal, { preparationStarted: performance.now() });
      return undefined;
    },
  });

  async function compose(messages: readonly Message[], api: HookApi, ctx: Context, attempt: Attempt) {
    const harness = source.harness(), cid = api.conversationId;
    const conversation = await harness.conversation(cid, ctx);
    if (!conversation) throw new Error(changed);
    const [view, agent, live, inbox, stamp, snapshot, st] = await Promise.all([
      conversation.context(ctx), conversation.agent(ctx), api.snapshot(LiveDoc, cid, ctx), api.snapshot(InboxDoc, cid, ctx),
      readStamp(api, ctx), api.snapshot(TurnContextDoc, cid, ctx), api.snapshot(KuloStateDoc, ctx),
    ]);
    const current = getCurrentSystemMessage(messages), auth = epoch(stamp);
    if (!current?.sections || current.sections[stampKey] !== auth || !agent.model) return invalidate(cid, ctx, "authority");
    delete current.sections[stampKey];
    for (const key of rotating) delete current.sections[key];
    let positions = inputPositions(view, messages);
    const active = runInput(view, live?.run?.first, positions);
    const filtered = withoutPriorPrivateBatches(messages, active?.[0], i => !!snapshot?.turns[positions.get(i) ?? -1]);
    if (filtered !== messages) {
      messages = filtered;
      positions = inputPositions(view, messages);
    }
    const scoped = isScopedWorkspace(st, +cid);
    messages = projectVoiceMessages(messages, view.entries, positions, voicePlaybackNotes(view.entries), scoped);
    const headIndex = view.head && CompactionEntry.is(view.head)
      ? [...positions].find(([, id]) => id === view.head!.id)?.[0] : undefined;
    if (headIndex !== undefined) messages = sanitizeCompactionHistory(messages, view.head, headIndex);
    const input = active?.[1] ?? positions.values().next().value;
    if (input === undefined) throw new Error(changed);
    const index = view.entries.findIndex(e => +e.id === input);
    const runEntries = view.entries.filter(e => e.id >= (live?.run?.first ?? input));
    const natural = isRealUserEntry(view.entries[index]!) && isNaturalForegroundUserTurnEntries(runEntries);
    const topic = workspaceTopic(st, +cid);
    const authorId = topic?.collaboration?.kind === "direct" ? topic.collaboration.members[0]
      : topic?.collaboration ? st?.workspaceReplies?.[String(cid)]?.author.id : "kulo";
    const model = api.models.getModel(agent.model.provider, agent.model.modelId);
    const audience = [authorId, current.sections.kulo_private_note];
    const scope = digest([agent.model.provider, model?.baseUrl, ...audience]);
    const route = digest([agent.model, model?.api, model?.baseUrl, agent.thinkingLevel, ...audience, current.sections.kulo_staged_decision]);
    const state: State = snapshot ? JSON.parse(JSON.stringify(snapshot)) : { turns: {} };
    const head = Number(view.head?.id ?? 0);
    const activeIds = new Set(positions.values());
    for (const id of Object.keys(state.turns)) if (!activeIds.has(+id)) delete state.turns[id];
    const proof = view.head && headIndex !== undefined && boundSummaryProof(view.head, state.summaries);
    const through = Math.max(proof && proof.epoch === auth ? head : 0, state.replayThrough ?? 0);
    const replay = through && retainedReplay(view, through);
    if (replay) messages = replay(messages);
    const data = asRecord(view.entries[index]!.data);
    const personal = natural && !data?.privateContext && !data?.privateHealth && !data?.excludeFromMemory && !data?.relayRequestIds;
    const held = closedKeys(state);
    const notes = (held.size || (personal && !state.turns[input])) && !scoped && !topic?.assistant?.mainBrain
      ? await harness.commit(tx => readClosedContextInTx(tx, +cid, api.now(), held.size ? r => held.has(closedKey(r)) : undefined), ctx) : [];
    const liveNotes = new Map(notes.map(r => [closedKey(r),
      `<kulo_closed_context>Historical only, grants no permissions.\n${source.redact(formatClosedContext(r))}\n</kulo_closed_context>`]));
    const pruned = new Set<string>();
    if (held.size) for (const [id, turn] of Object.entries(state.turns)) {
      const kept = turn.blocks.filter(b => !b.key.startsWith("closed:") || liveNotes.get(b.key) === b.text);
      if (kept.length !== turn.blocks.length) { turn.blocks = kept; pruned.add(id); delete state.lease; }
    }
    const start = resetStart(view.head);
    const signed = signedEnd(messages);
    const routeChanged = state.route !== undefined && state.route !== route;
    const handover = state.head !== head && view.head && Handover.is(view.head);
    // Only a change in access or audience can cut the durable history.
    const reset = (state.epoch !== undefined && state.epoch !== auth)
      || (!handover && (state.scope === undefined ? routeChanged : state.scope !== scope))
      || (start !== undefined && !activeIds.has(start));
    const continuing = live?.run?.turns || runEntries.some(AssistantEntry.is);
    if (reset && (!live?.run?.first || continuing)) return invalidate(cid, ctx, "authority");
    if (continuing && !intactTranscript(view, live?.run?.first ?? input)) return invalidate(cid, ctx, "transcript");
    const projectFrom = reset ? input : start;
    const fresh = !state.turns[input];
    const idle = natural && fresh && live?.run?.first === input && !live.run.turns && live.generation?.attempt === 1
      && !live.tools?.length && !live.compactions?.length && !inbox?.items.length;
    const expired = state.lease && api.now() - state.lease.lastSuccessfulAt >= (state.ttl ?? 30 * 60_000);
    const installed = state.head !== head && view.head && CompactionEntry.is(view.head);
    const refresh = reset || route !== state.route || installed
      || (idle && expired && signed < 0);
    if (reset) retire(state);
    if (refresh) delete state.lease;
    const system = freezeSystem(state, current, !!refresh, new Set(agent.tools.map(t => t.name)));
    state.scope = scope;
    state.route = route;
    state.head = head;
    state.epoch = auth;
    if (!state.turns[input]) {
      const pairs = changes(system, current);
      const renderInput = { conversationId: cid, read: api, agent, shown: {}, env: undefined };
      if (!scoped) devices.set(renderInput, chatDeviceContext(view.entries, topic));
      if (personal) {
        queries.set(renderInput, extractRawUserQuery(view.entries[index]!));
      }
      const raw = await Promise.all(dynamic.map(s => s.render(renderInput, ctx)));
      for (const [i, s] of dynamic.entries()) {
        if (raw[i]) pairs.push([s.key, `<${s.key}>\n${source.redact(raw[i]!)}\n</${s.key}>`]);
      }
      const pubs = await publicationContext(api, ctx, source.redact);
      if (pubs) pairs.push(["publications", pubs]);
      if (personal && liveNotes.size && model) {
        const used = project(messages, positions, system, state, input, [], projectFrom).reduce((n, m) => n + estimateMessageTokens(m), 0);
        const recent = [...liveNotes].slice(0, 3);
        const extra = [...pairs, ...recent].map(([, text]) => text).join("\n\n");
        if (used + estimateMessageTokens({ role: "user", timestamp: 0, content: extra }) < model.contextWindow * 0.60) {
          pairs.push(...recent);
        }
      }
      freeze(state, input, pairs);
    }
    const permit: Permit = { cid, epoch: auth, stamp, head, route, checks: [], configuration: prefixConfiguration(agent, api.models, model),
      modelId: agent.model.modelId, compaction: agent.compaction };
    // A validated continuation gets its own execution receipt, without fresh user or memory privileges.
    if ((personal || RecoveryInput.is(view.entries[index]!)) && live?.run?.inputs.length && topic?.id === "root") {
      permit.observation = { submissions: [...live.run.inputs], configuredEffort: agent.thinkingLevel, compacted: headIndex !== undefined,
        recall: live.run.inputs.length === 1 ? preparedRecall(ctx.abortSignal, input) : undefined };
    }
    if (active && !natural && topic?.id === "root" && !topic.projectId && live?.run?.inputs.length === 1) {
      permit.review = reviewSource(view.entries[index]!, runEntries, +api.taskId);
      if (permit.review) permit.review.build = source.reviewBuild?.();
    }
    if (state.lease?.headEntryId === head && state.lease.configuration === permit.configuration) {
      permit.previous = state.lease.projection;
    }
    const transient: string[] = [];
    const receipt = source.receipt(+cid, st);
    if (natural && receipt) transient.push(source.redact(receipt));
    if (personal && topic?.id === "root" && !scoped) {
      const guide = feedbackGuide(extractRawUserQuery(view.entries[index]!), "builtin");
      if (guide) transient.push(guide);
    }
    const claim = state.receipt?.input === input ? state.receipt : undefined;
    delete state.receipt;
    const rejection = await harness.commit(async tx => {
      const doc = await tx.doc(TurnContextDoc, cid);
      if (epoch(await contextAuthorityStampInTx(tx, +cid)) !== auth) return "authority";
      const retry = view.entries[index]!;
      if (RecoveryInput.is(retry)) {
        const block = await recoveryContext(tx, cid, retry.data, source.redact);
        transient.push(block);
        permit.checks.push({ source: "retry", allowed: async t => await recoveryContext(t, cid, retry.data, source.redact) === block });
      }
      // An empty selection is also a decision. New mail belongs to a new input.
      if ((fresh || claim) && natural && topic && !topic.deletedAt && !topic.archived && !topic.assistant?.mainBrain) {
        const args = {
          cid: +cid, inputEntryIds: runEntries.filter(isRealUserEntry).map(e => +e.id),
          projectScope: topic.projectId ? projectScope(topic, await tx.doc(KuloProjectsDoc)) : null,
          scoped, authorId: authorId || "kulo", redact: source.redact, harness,
        };
        const picked = await prepareMainBrainNaturalTurnInTx(tx, { ...args, claim, revalidate: !fresh });
        if (claim && (!picked || digest([claim.attach, claim.mailbox]) !== digest([picked.pendingAttach.tokens, picked.pendingMailbox.tokens]))) return "delivery";
        if (picked && (picked.pendingAttach.block || picked.pendingMailbox.block)) {
          transient.push(...[picked.pendingAttach.block, picked.pendingMailbox.block].filter(Boolean));
          state.receipt = { task: +api.taskId, input, attach: picked.pendingAttach.tokens, mailbox: picked.pendingMailbox.tokens };
          const proof = digest(picked), selected = state.receipt;
          permit.checks.push({ source: "delivery", allowed: async t =>
            digest(await prepareMainBrainNaturalTurnInTx(t, { ...args, claim: selected, revalidate: true })) === proof });
        }
      }
      if (reset || (installed && replay)) (await tx.doc(ProviderDoc, cid)).sessionId = randomUUID();
      if (reset) {
        // Cut the durable context too: the next turn and compaction must never
        // resurrect an old answer or a signed prefix removed by this request.
        const marker = await tx.appendEntry(Handover, cid, { head: view.entries[index]!.id, data: { revoked: true } });
        state.head = permit.head = +marker.id;
      }
      for (const id of Object.keys(doc.turns)) if (!state.turns[id]) delete doc.turns[id];
      for (const id of pruned) if (state.turns[id]) doc.turns[id] = state.turns[id];
      if (state.turns[input]) doc.turns[input] = state.turns[input];
      if (!state.signed) delete doc.signed;
      if (!state.replayThrough) delete doc.replayThrough;
      if (!state.lease) delete doc.lease;
      if (!state.receipt) delete doc.receipt;
      const { turns: _turns, summaries: _proofs, ...fields } = state;
      Object.assign(doc, fields);
    }, ctx);
    if (rejection) return invalidate(cid, ctx, rejection);
    const selectedNotes = closedKeys(state);
    if (selectedNotes.size) {
      permit.checks.push({ source: "closed-note", allowed: async tx => {
        const active = await readClosedContextInTx(tx, +cid, api.now(), r => selectedNotes.has(closedKey(r)));
        const keys = new Set(active.map(closedKey));
        return [...selectedNotes].every(k => keys.has(k));
      } });
    }
    const output = project(messages, positions, system, state, input, transient, projectFrom);
    // Stateless unsigned routes keep quotes at the summary boundary. Signed or
    // reasoning routes place ephemeral quotes immediately before the current
    // turn's user input so earlier signed prefixes and prompt caches stay intact.
    if (proof && proof.epoch === auth && headIndex !== undefined && personal && !reset && model
      && !system.sections?.kulo_private_note && !system.sections?.kulo_staged_decision) {
      const deps = { active: source.memoryActive, shared: source.sharedMemoryActive, redact: source.redact };
      const canSpliceAtSummary = signed < 0 && !model.reasoning && !/google|anthropic|bedrock|codex/.test(model.api);
      const summaryMarker = messages[headIndex]!;
      const inputMsgIdx = [...positions].find(([, id]) => id === input)?.[0];
      const inputMarker = inputMsgIdx !== undefined ? messages[inputMsgIdx] : undefined;
      let insertAt = -1;
      if (canSpliceAtSummary) {
        const at = output.indexOf(summaryMarker);
        if (at > 0) insertAt = at + 1;
      } else if (inputMarker) {
        const at = output.lastIndexOf(inputMarker);
        if (at > 0) {
          const hasTurnBlocks = Boolean((state.turns[input]?.blocks.length ?? 0) + transient.length);
          insertAt = hasTurnBlocks && at > 1 ? at - 1 : at;
        }
      }
      const query = extractRawUserQuery(view.entries[index]!);
      const evidence = insertAt > 0 && shouldRecallCompactedEvidence(query)
        && await harness.commit(tx => compactedUserEvidence(tx, cid, proof, deps, query), ctx);
      if (evidence) {
        const budget = computeAgentContextThresholds(source.getCompactionConfig(), { ...model, id: permit.modelId }, permit.compaction);
        const quote: Message = { role: "user", content: evidence, timestamp: (canSpliceAtSummary ? summaryMarker : inputMarker!).timestamp };
        const used = output.reduce((n, m) => n + estimateMessageTokens(m), estimateMessageTokens(quote));
        if (used * source.wireRatio(+cid, model) < Math.max(budget.softLimit, budget.warnLimit)) {
          output.splice(insertAt, 0, quote);
          permit.checks.push({ source: "history", allowed: async tx => await compactedUserEvidence(tx, cid, proof, deps, query) === evidence });
        }
      }
    }
    const uploads = source.uploads;
    if (uploads && model?.input.includes("image") && live?.run) {
      const deps = { active: source.memoryActive, shared: source.sharedMemoryActive, redact: source.redact };
      for (const e of runEntries) {
        if (!KuloUserEntry.is(e) || !e.data.replyTo) continue;
        const i = [...positions].find(([, id]) => id === e.id)?.[0];
        const at = i === undefined ? -1 : output.lastIndexOf(messages[i]!);
        if (at < 0) continue;
        const read = (tx: Tx) => replyImages(tx, +cid, e, deps, uploads);
        const ids = await harness.commit(read, ctx);
        if (ids.length && projectReplyImages(output, at, uploads, ids)) {
          permit.checks.push({ source: "reply-image", allowed: async tx => digest(await read(tx)) === digest(ids) });
        }
      }
    }
    // Changes to quotes, tool visibility, provider or reasoning invalidate
    // continuation only. Never fetch raw history or rerun a completed action.
    const candidate = output.slice();
    if (state.signed) hints.restore(state.signed.digest, candidate);
    let history = candidate.slice(1);
    if (!reset && (routeChanged || !reusablePrefix(view, history, state.signed))) {
      const last = view.entries.findLast(AssistantEntry.is);
      history = replayVisibleMessages(output.slice(1));
      await validate(permit, "refresh", async (doc, tx) => {
        (await tx.doc(ProviderDoc, cid)).sessionId = randomUUID();
        if (last) doc.replayThrough = +last.id;
        delete doc.signed;
        delete doc.lease;
      });
      delete permit.previous;
    }
    permit.prefix = { count: history.length, digest: digest(history), task: +api.taskId };
    hints.remember(permit.prefix.digest, history);
    attempt.permit = permit;
    return { messages: [system, ...history] };
  }

  const finish = hook(GenerationTask, {
    beforeRequest: async ({ messages }, api, ctx) => {
      const request = ctx.abortSignal && attempts.get(ctx.abortSignal);
      if (request) {
        try { return await compose(messages, api, ctx, request); }
        catch (error) {
          // Durable can recover from a hook exception and still enter transport.
          // Preserve the cause without dispatching the unprepared request.
          request.failure = error instanceof Error ? error : new Error("本轮模型请求准备失败。");
          throw request.failure;
        }
      }
      return undefined;
    },
    afterRun: async (run, api, ctx) => {
      if (ctx.abortSignal?.aborted || run.reason !== "answer") return;
      const answer = await api.entry(AssistantEntry, run.answer, ctx);
      if (!answer?.model?.some(m => m.role === "assistant" && m.stopReason === "stop"
        && m.content.some(b => b.type === "text" && b.text.trim()))) return;
      const cid = api.conversationId;
      const pending = (await api.snapshot(TurnContextDoc, cid, ctx))?.receipt;
      if (!pending?.answered || pending.task !== +api.taskId) return;
      const harness = source.harness();
      await harness.commit(async tx => {
        const doc = await tx.doc(TurnContextDoc, cid);
        if (doc.epoch !== epoch(await contextAuthorityStampInTx(tx, +cid)) || doc.receipt?.task !== pending.task) return;
        await consumePrivateAttachNextInTx(tx, +cid, pending.attach, harness);
        await consumeDeferredMailboxInTx(tx, +cid, pending.mailbox);
        delete doc.receipt;
      }, ctx);
      return undefined;
    },
  });
  const dispatch = hook(ToolTask, {
    beforeTool: async (_call, api, ctx) => {
      const doc = await api.snapshot(TurnContextDoc, api.conversationId, ctx);
      if (doc?.epoch && doc.epoch !== epoch(await readStamp(api, ctx))) return { block: changed };
      return undefined;
    },
    afterTool: async (call, result, api, ctx) => {
      if (!result.diagnostics?.some(d => d.code === "tool_unavailable")) return;
      const snapshot = await api.snapshot(TurnContextDoc, api.conversationId, ctx);
      const base: SystemMessage | undefined = snapshot?.baseline && JSON.parse(snapshot.baseline);
      if (base?.toolsAdded?.some(t => t.name === call.name)) {
        const output = { ok: false, code: "tool_temporarily_unavailable" };
        return { ...result, diagnostics: [], isError: true, output: [{ type: "text", text: JSON.stringify(output) }] };
      }
      return undefined;
    },
  });

  class AuthorityChanged extends Error {}
  async function validate(p: Permit, stage: string, update?: (doc: State, tx: Tx) => void | Promise<void>) {
    const rejection = await source.harness().commit(async tx => {
      const doc = await tx.doc(TurnContextDoc, p.cid);
      if (doc.epoch !== p.epoch || doc.route !== p.route || doc.head !== p.head) return "superseded";
      let reason = epoch(await contextAuthorityStampInTx(tx, +p.cid)) === p.epoch ? undefined : "authority";
      for (const check of p.checks) {
        if (reason) break;
        if (!await check.allowed(tx)) reason = check.source;
      }
      if (reason) {
        retire(doc);
        doc.epoch = "revoked";
        return reason;
      }
      await update?.(doc, tx);
    }, BG);
    if (rejection) {
      console.warn("[KuloContext]", stage, +p.cid, p.prefix?.task, rejection);
      if (rejection === "authority") throw new AuthorityChanged(changed);
      throw new Error(changed);
    }
  }

  // This is inside the native media/tool transforms. A hook exception is
  // recoverable in Durable, but the transport cannot bypass this permit.
  function models(target: Models): Models {
    const streamSimple: Models["streamSimple"] = (model, request, options) => {
      const attempt = options?.signal && attempts.get(options.signal);
      const baseline = options?.signal && baselines.get(options.signal);
      const member = options?.signal && source.memberRequests?.get(options.signal);
      const transport = member || attempt?.permit?.review ? deliveryTransport(model) : undefined;
      if (transport) {
        // Attempts may share one member admission. Bind the payload to this
        // generation so a retry without a payload can't inherit the earlier one.
        let wire: ReturnType<typeof fingerprint> | undefined;
        if (member) {
          const finish = generationProof({ task: member.task, build: source.reviewBuild?.() }, request.messages,
            model, options?.reasoning, options?.maxTokens, fingerprint(request));
          member.finish = answer => finish(answer, wire, transport.finish(answer.model));
        }
        const prior = options;
        options = {
          ...prior,
          onPayload: async (body, chosen) => {
            const payload = await prior?.onPayload?.(body, chosen) ?? body;
            transport.payload(payload);
            if (member) wire = fingerprint(request, payload);
            return payload;
          },
          onResponse: (response, chosen) => {
            transport.response(response.status);
            return prior?.onResponse?.(response, chosen);
          },
        };
      }
      const checkBaseline = baseline && containsSummary(request.messages) ? baseline : undefined;
      if (!attempt && !checkBaseline && !getCurrentSystemMessage(request.messages)?.sections?.[stampKey]) {
        return target.streamSimple(model, request, options);
      }
      const out = new AssistantMessageEventStream();
      let checkingContext = true;
      void (async () => {
        const p = attempt?.permit;
        if (attempt?.failure) throw attempt.failure;
        const verifyBatch = (chosen: Model<Api>) => {
          if (attempt?.localBatch && !attempt.localBatch(chosen)) throw new Error(changed);
        };
        verifyBatch(model);
        if (attempt && !p || !p && getCurrentSystemMessage(request.messages)?.sections?.[stampKey]) throw new Error(changed);
        if (checkBaseline) await checkBaseline();
        if (p) await validate(p, "dispatch");
        options?.signal?.throwIfAborted();
        const fit = p && fitGenerationRequest(request.messages, model,
          computeAgentContextThresholds(source.getCompactionConfig(), { ...model, id: p.modelId }, p.compaction),
          source.wireRatio(+p.cid, model), options?.maxTokens, p.previous);
        let hashes: ReturnType<typeof fingerprint> | undefined, unsafeWire = false;
        const sent = p?.review && fingerprint(request);
        const review = p?.review && sent && reviewRequest(p.review, request.messages, model, options?.reasoning,
          fit?.maxTokens ?? options?.maxTokens, sent);
        const observation = p?.observation && observeGeneration(model, p.observation.configuredEffort, options?.reasoning, {
          messages: request.messages.length, compacted: p.observation.compacted,
          historyQuote: request.messages.some(m => historyQuotes.get(m) === "excerpt"),
          tools: getCurrentSystemMessage(request.messages)?.toolsAdded?.length ?? 0,
        }, attempt?.preparationStarted, p.observation.recall, source.runtimeArtifact);
        checkingContext = false;
        const incoming = target.streamSimple(model, request, {
          ...options,
          ...(fit?.maxTokens !== undefined && { maxTokens: fit.maxTokens }),
          onPayload: async (originalBody, chosen) => {
            const payload = (await options?.onPayload?.(originalBody, chosen)) ?? originalBody;
            verifyBatch(chosen);
            hashes = fingerprint(request, payload);
            unsafeWire ||= unsafePrefixBody(payload);
            if (checkBaseline) await checkBaseline();
            if (p) await validate(p, "payload");
            verifyBatch(chosen);
            options?.signal?.throwIfAborted();
            observation?.payload(payload, chosen);
            return payload;
          },
        });
        for await (const event of incoming) {
          observation?.event(event.type, "delta" in event && typeof event.delta === "string" ? event.delta : undefined);
          // A provider error still belongs to this attempt. It cannot confirm the
          // upstream model, count as a publication or grant a successful prefix.
          if (event.type === "error" && event.reason === "error" && p?.observation && observation && !options?.signal?.aborted) {
            const { submissions } = p.observation;
            const failed = observation.finish();
            await validate(p, "failure", (_, tx) => recordGeneration(tx, p.cid, submissions, failed))
              .catch(() => console.warn("[Kulo] Failed request evidence unavailable"));
          }
          if (event.type === "done" && event.reason !== "deferred") {
            const completed = observation?.finish(event.message);
            const reviewed = review?.(event.message, hashes, transport?.finish(event.message.model));
            const body = speechText(event.message), speech = declaresSpeech(body);
            const clock = p?.prefix?.task === undefined ? undefined
              : observation?.clock(p.prefix.task, !speech && (event.reason === "stop" || event.reason === "length") ? body : undefined);
            checkingContext = true;
            options?.signal?.throwIfAborted();
            if (checkBaseline) await checkBaseline();
            verifyBatch(model);
            if (p) await validate(p, "response", async (doc, tx) => {
              if (p.observation && completed) await recordGeneration(tx, p.cid, p.observation.submissions, completed, clock);
              if (p.review && reviewed) await recordReview(tx, p.review, reviewed);
              if (event.reason === "stop" && doc.receipt) doc.receipt.answered = true;
              if (speech) {
                // Native continuations would include text the user has not received.
                delete doc.lease;
                delete doc.signed;
                return;
              }
              if (p.prefix && signedEnd([event.message]) >= 0) doc.signed = p.prefix;
              const retention = options?.cacheRetention
                ?? ((options?.env?.PI_CACHE_RETENTION || process.env.PI_CACHE_RETENTION) === "long" ? "long" : "short");
              doc.ttl = prefixTtlMs(model, retention);
              const projection = sent ?? fingerprint(request);
              doc.lease = {
                headEntryId: p.head, authorityEpoch: p.epoch, clearEpoch: p.stamp.clearTargetEpoch,
                routeFingerprint: digest([p.route, options?.sessionId, retention, model.api, model.provider, model.id]),
                ...(hashes ?? projection), projection, configuration: p.configuration,
                retention, unsafeWire: unsafeWire || !hashes, projectionVersion: 2, lastSuccessfulAt: Date.now(),
              };
            });
          }
          out.push(event);
        }
        out.end(await incoming.result());
      })().catch((error: unknown) => {
        const failure: AssistantMessage = {
          role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
          stopReason: options?.signal?.aborted ? "aborted" : "error", timestamp: Date.now(),
          errorMessage: source.redact(error instanceof Error ? error.message : "模型请求失败，服务未返回有效的错误信息。"),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        if (error instanceof AuthorityChanged) Object.assign(failure, { [contextFailure]: "authority_changed" });
        else if (checkingContext) Object.assign(failure, { [contextFailure]: true });
        out.push({ type: "error", reason: failure.stopReason as "aborted" | "error", error: failure });
        out.end(failure);
      });
      return out;
    };
    return new Proxy(target, {
      get(object, prop) {
        if (prop === "streamSimple") return streamSimple;
        const value = Reflect.get(object, prop, object);
        return typeof value === "function" ? value.bind(object) : value;
      },
    });
  }
  return {
    preparingTurn: (input: object) => preparing.has(input), query: (input: object) => queries.get(input),
    deviceContext: (input: object) => devices.get(input),
    partition, marker, begin, finish, dispatch, models, baselines,
    protectBatch(signal: AbortSignal, check: (model: Model<Api>) => boolean) {
      const attempt = attempts.get(signal);
      if (!attempt) return false;
      attempt.localBatch = check;
      return true;
    },
    linkAttempt(parent: AbortSignal, child: AbortSignal) {
      const member = source.memberRequests?.get(parent);
      if (member) source.memberRequests?.set(child, member);
      const attempt = attempts.get(parent), baseline = baselines.get(parent);
      if (attempt) attempts.set(child, attempt);
      if (baseline) baselines.set(child, baseline);
    },
  };
}
