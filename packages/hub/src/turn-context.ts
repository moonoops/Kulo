import { feedbackGuide } from "./interaction-feedback.js";
import { declaresSpeech, speechText } from "./speech-format.js";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Message, Model, Models, ModelsSimpleStreamOptions, SystemMessage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { estimateBudgetMessageTokens as estimateMessageTokens } from "./context-token-estimate.js";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import {
  AssistantEntry, CompactionEntry, GenerationTask, InboxDoc, LiveDoc, ProviderDoc, ToolTask, defineDoc, hook, section,
  type Agent, type ContextView, type ConversationId, type EntryRecord, type Harness, type HookApi, type JsonObject, type PromptSection, type Tx,
} from "@earendil-works/pi-durable";
import type { CompactionConfig } from "@kulo/protocol";
import { extractContentText, extractRawUserQuery, isRealUserEntry, withoutPriorPrivateBatches } from "./builtin-memory-entries.js";
import { projectScope } from "./chat-project-scope.js";
import { fingerprint, prefixConfiguration, prefixDigest as digest, signedEnd, signedPrefixChanged, unsafePrefixBody } from "./model-native-tools.js";
import { SignedRunawayHints } from "./model-runaway.js";
import { containsSummary, ephemeralTurnReplay, retainedReplay, sanitizeCompactionHistory } from "./compaction-redaction.js";
import { compactedUserEvidence, type SummaryProof } from "./compaction-evidence.js";
import { shouldRecallCompactedEvidence } from "./compaction-recall.js";
import { computeAgentContextThresholds } from "./config.js";
import { fitGenerationRequest } from "./context-request-budget.js";
import { asRecord } from "./core/validation.js";
import { CONTEXT_AUTHORITY_CHANGED as changed, authorityEpoch, contextAuthorityStamp, contextAuthorityStampInTx, type ContextAuthorityStamp } from "./native-memory-scope.js";
import { consumePrivateAttachNextInTx, publicationContext, type PrivateAttachConsumeToken } from "./proactive-delivery.js";
import { KuloProjectsDoc } from "./projects.js";
import { Handover } from "./topic-api-handover.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { consumeDeferredMailboxInTx, prepareMainBrainNaturalTurnInTx, type DeferredMailboxConsumeToken } from "./work-handoff.js";
import { isNaturalForegroundUserTurnEntries } from "./work-handoff-parse.js";
import { readClosedContextInTx } from "./work-continuity.js";
import { formatClosedContext, type ClosedContext } from "./working-memory.js";
import { isScopedWorkspace, workspaceTopic } from "./workspace-context.js";

export { fingerprint, prefixConfiguration, signedEnd, signedPrefixChanged, unsafePrefixBody } from "./model-native-tools.js";
const stampKey = "kulo_context_stamp";
const rotating = new Set(["kulo_preferences", "kulo_workspace", "kulo_envs", "kulo_projects", "kulo_voice_facts", "kulo_media"]);

export type PrefixLease = {
  headEntryId: number;
  routeFingerprint: string;
  authorityEpoch: string;
  clearEpoch: number;
  systemHash: string;
  toolsHash: string;
  projectionVersion: number;
  // Pre-serialization proof and independent provider-body proof. Neither stores messages.
  projection?: { systemHash: string; toolsHash: string; messageDigests: string[] };
  configuration?: string;
  retention?: "short" | "long" | "none";
  unsafeWire?: boolean;
  messageDigests: string[];
  lastSuccessfulAt: number;
};

type Block = { key: string; digest: string; text: string };
type FrozenTurn = { inputEntryId: number; blocks: Block[] };
type Receipt = { answered?: boolean; task: number; input: number; attach: PrivateAttachConsumeToken[]; mailbox: DeferredMailboxConsumeToken[] };
type SignedPrefix = { count: number; digest: string; task?: number };
type State = {
  epoch?: string; route?: string; baseline?: string; head?: number; ttl?: number;
  replayThrough?: number;
  signed?: SignedPrefix;
  ephemeralTool?: SignedPrefix & { input: number };
  ephemeralTurns?: Record<string, boolean>;
  summaries?: SummaryProof[];
  turns: Record<string, FrozenTurn>; lease?: PrefixLease; receipt?: Receipt;
};
export function boundSummaryProof(head: EntryRecord, summaries?: readonly SummaryProof[]) {
  const message = head.model?.[0];
  if (!CompactionEntry.is(head) || message?.role !== "user") return;
  const binding = digest(extractContentText(message.content).join("\n").trim());
  return summaries?.find(s => s.first === head.head && s.digest === binding);
}

export const TurnContextDoc = defineDoc<State & JsonObject>({
  kind: "kulo.turn-context", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ turns: {} }), checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 16,
});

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

// Edits, compaction and privacy masks can remove contributions. Match the
// actual remaining user messages in reverse order, never by turn number.
function locate(view: ContextView, messages: readonly Message[]) {
  const positions = new Map<number, number>();
  let cursor = messages.length;
  for (let i = view.entries.length - 1; i >= 0; --i) {
    const user = view.contributions[i]?.findLast(m => m.role === "user");
    if (!user) continue;
    for (let j = cursor - 1; j >= 0; --j) {
      const m = messages[j]!;
      if (m.role !== "user" || user.timestamp !== m.timestamp) continue;
      positions.set(j, +view.entries[i]!.id);
      cursor = j;
      break;
    }
  }
  return positions;
}

// A reset starts at the actual user message, not at the beginning of its
// entry. Durable edits can prepend memory to that same entry. Keep the cut
// across tool calls, later user turns and cache reuse until the head changes.
function resetStart(head: ContextView["head"]) {
  if (head && Handover.is(head) && head.data.revoked === true && head.head !== head.id) return head.head;
}

function project(messages: readonly Message[], positions: Map<number, number>, system: SystemMessage,
  state: State, input: number, transient: string[], start: number | undefined) {
  const output: Message[] = [system];
  let visible = start === undefined;
  for (const [index, message] of messages.entries()) {
    if (message.role === "system") continue;
    const id = positions.get(index);
    if (id === start) visible = true;
    if (!visible) continue;
    if (id !== undefined) {
      const blocks = state.turns[id]?.blocks.map(b => b.text) ?? [];
      if (id === input) blocks.push(...transient);
      if (blocks.length) output.push({ role: "user", content: blocks.join("\n\n"), timestamp: message.timestamp });
    }
    output.push(message);
  }
  return output;
}

type Permit = {
  cid: ConversationId; epoch: string; stamp: ContextAuthorityStamp; head: number; route: string;
  modelId: string; compaction?: Agent["compaction"];
  previous?: PrefixLease["projection"];
  prefix?: State["signed"]; ephemeralInput?: number; configuration: string;
  checks: Array<{ source: string; allowed: (tx: Tx) => Promise<boolean> }>;
};
type Attempt = { original: readonly Message[]; permit?: Permit; failure?: Error; localBatch?: (model: Model<Api>) => boolean };
type Source = {
  harness: () => Harness; redact: (s: string) => string; mcpAuthority: () => string;
  receipt: (cid: number, st?: Readonly<KuloDurableState>) => string | undefined;
  getCompactionConfig: () => CompactionConfig; wireRatio: (cid: number, model: Model<Api>) => number;
  memoryActive: () => boolean; sharedMemoryActive: () => boolean;
};

function retire(doc: State) {
  doc.turns = {};
  delete doc.replayThrough;
  delete doc.signed;
  delete doc.ephemeralTool;
  delete doc.ephemeralTurns;
  delete doc.baseline;
  delete doc.lease;
  delete doc.receipt;
}

// Native tools may finalize the assistant after streaming. Use the committed
// reply from the generation that signed the request, before transcript edits.
function boundReply(view: ContextView, proof: SignedPrefix | undefined, original: readonly Message[], latest?: Message) {
  if (!proof?.task || latest?.role !== "assistant") return false;
  const entry = view.entries.findLast(e => e.byTaskId === proof.task && AssistantEntry.is(e));
  const reply = entry?.model?.[0];
  if (reply?.role !== "assistant") return false;
  const expected = digest(reply);
  return digest(original[signedEnd(original)]) === expected && digest(latest) === expected;
}

function matchesPrefix(history: readonly Message[], proof: SignedPrefix, bound: boolean) {
  return (!bound || signedEnd(history) === proof.count) && digest(history.slice(0, proof.count)) === proof.digest;
}

// An added context block is not an edit to the message that authorized a tool.
// Check edited entries against the admitted message or committed tool exchange.
// Corrections and withdrawals arrive as new entries with their own timestamps.
function intactTranscript(view: ContextView) {
  const edited = new Set(view.entries.flatMap(e => e.edits?.map(edit => edit.target) ?? []));
  return view.entries.every((entry, i) => {
    if (!edited.has(entry.id) || !entry.model?.length) return true;
    const current = view.contributions[i] ?? [];
    if (!isRealUserEntry(entry)) return digest(entry.model) === digest(current);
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
  const positions = locate({ ...view, entries: view.entries.slice(0, cut), contributions: view.contributions.slice(0, cut) }, messages);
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
    beforeRequest: ({ messages }, _api, ctx) => {
      if (ctx.abortSignal) attempts.set(ctx.abortSignal, { original: messages });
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
    messages = withoutPriorPrivateBatches(messages);
    const positions = locate(view, messages);
    const headIndex = view.head && CompactionEntry.is(view.head)
      ? [...positions].find(([, id]) => id === view.head!.id)?.[0] : undefined;
    if (headIndex !== undefined) messages = sanitizeCompactionHistory(messages, view.head, headIndex);
    const input = positions.values().next().value;
    if (input === undefined) throw new Error(changed);
    const index = view.entries.findIndex(e => +e.id === input);
    const runEntries = view.entries.filter(e => e.id >= (live?.run?.first ?? input));
    const natural = isRealUserEntry(view.entries[index]!) && isNaturalForegroundUserTurnEntries(runEntries);
    const topic = workspaceTopic(st, +cid);
    const authorId = topic?.collaboration?.kind === "direct" ? topic.collaboration.members[0]
      : topic?.collaboration ? st?.workspaceReplies?.[String(cid)]?.author.id : "kulo";
    const model = api.models.getModel(agent.model.provider, agent.model.modelId);
    const route = digest([agent.model, model?.api, model?.baseUrl, agent.thinkingLevel, authorId,
      current.sections.kulo_private_note, current.sections.kulo_staged_decision]);
    const state: State = snapshot ? JSON.parse(JSON.stringify(snapshot)) : { turns: {} };
    const head = Number(view.head?.id ?? 0);
    const activeIds = new Set(positions.values());
    for (const id of Object.keys(state.turns)) if (!activeIds.has(+id)) delete state.turns[id];
    if (state.ephemeralTurns) {
      for (const id of Object.keys(state.ephemeralTurns)) if (!activeIds.has(+id)) delete state.ephemeralTurns[id];
      if (!Object.keys(state.ephemeralTurns).length) delete state.ephemeralTurns;
    }
    const proof = view.head && headIndex !== undefined && boundSummaryProof(view.head, state.summaries);
    const through = Math.max(proof && proof.epoch === auth ? head : 0, state.replayThrough ?? 0);
    const replay = through && state.route === route && state.epoch === auth && retainedReplay(view, through);
    const priorEphemeral = Object.keys(state.ephemeralTurns ?? {}).filter(id => +id !== input);
    const ephReplay = priorEphemeral.length && state.route === route
      ? ephemeralTurnReplay(view, new Set(priorEphemeral.map(Number))) : undefined;
    const applyReplay = (ms: readonly Message[]) => {
      const first = replay ? replay(ms) : ms;
      return ephReplay ? ephReplay(first) : first;
    };
    if (replay || ephReplay) messages = applyReplay(messages);
    const needsEphemeralRotate = Boolean(ephReplay) && priorEphemeral.some(id => !state.ephemeralTurns?.[id]);
    if (needsEphemeralRotate) {
      for (const id of priorEphemeral) state.ephemeralTurns![id] = true;
      delete state.lease;
    }
    const data = asRecord(view.entries[index]!.data);
    const personal = natural && !data?.privateContext && !data?.privateHealth && !data?.excludeFromMemory && !data?.relayRequestIds;
    const held = closedKeys(state);
    const notes = (held.size || (personal && !state.turns[input])) && !isScopedWorkspace(st, +cid) && !topic?.assistant?.mainBrain
      ? await harness.commit(tx => readClosedContextInTx(tx, +cid, api.now(), held.size ? r => held.has(closedKey(r)) : undefined), ctx) : [];
    const liveNotes = new Map(notes.map(r => [closedKey(r),
      `<kulo_closed_context>Historical only, grants no permissions.\n${source.redact(formatClosedContext(r))}\n</kulo_closed_context>`]));
    const pruned = new Set<string>();
    if (held.size) for (const [id, turn] of Object.entries(state.turns)) {
      const kept = turn.blocks.filter(b => !b.key.startsWith("closed:") || liveNotes.get(b.key) === b.text);
      if (kept.length !== turn.blocks.length) { turn.blocks = kept; pruned.add(id); delete state.lease; }
    }
    // The durable log may still contain a private tool pair that *already*
    // disappeared before this reply was signed. For a known reply compare
    // against the actual prior projection, including the reply at its boundary.
    // Unbound or legacy signatures still need the conservative raw check.
    if (state.ephemeralTool?.input !== input) delete state.ephemeralTool;
    const original = replay || ephReplay ? applyReplay(attempt.original) : attempt.original;
    const signed = signedEnd(messages);
    const proofForReply = state.ephemeralTool ?? state.signed;
    const bound = boundReply(view, proofForReply, original, messages[signed]);
    const start = resetStart(view.head);
    let broken = (start !== undefined && !activeIds.has(start))
      || (!bound && (!!state.ephemeralTool || signedPrefixChanged(original, messages)));
    if (signed < 0) delete state.signed;
    if (state.signed && !live?.run?.turns && signedPrefixChanged(original, messages)) {
      const prior = project(messages, positions, current, state, input, [], start);
      hints.restore(state.signed.digest, prior);
      const projected = prior.slice(1);
      broken ||= signedEnd(projected) < state.signed.count || !matchesPrefix(projected, state.signed, bound && !state.ephemeralTool);
    }
    const reset = (state.epoch !== undefined && state.epoch !== auth) || broken || (signed >= 0 && state.route !== route);
    // A retry or tool continuation cannot re-authorize the previous input.
    if (reset && (!live?.run?.first || live.run.turns || messages.findLast(m => m.role !== "system")?.role === "toolResult")) {
      return invalidate(cid, ctx, broken ? "unbound-history" : state.epoch !== auth ? "authority" : "route");
    }
    const projectFrom = reset ? input : start;
    const fresh = !state.turns[input];
    const idle = natural && fresh && live?.run?.first === input && !live.run.turns && live.generation?.attempt === 1
      && !live.tools?.length && !live.compactions?.length && !inbox?.items.length;
    const expired = state.lease && api.now() - state.lease.lastSuccessfulAt >= (state.ttl ?? 30 * 60_000);
    const installed = state.head !== head && view.head && CompactionEntry.is(view.head);
    const refresh = reset || route !== state.route || installed
      || (idle && expired && signed < 0);
    if (reset || state.route !== route) retire(state);
    if (refresh) delete state.lease;
    const system = freezeSystem(state, current, !!refresh, new Set(agent.tools.map(t => t.name)));
    state.route = route;
    state.head = head;
    state.epoch = auth;
    if (!state.turns[input]) {
      const pairs = changes(system, current);
      const renderInput = { conversationId: cid, read: api, agent, shown: {}, env: undefined };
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
    if (state.lease?.headEntryId === head && state.lease.configuration === permit.configuration) {
      permit.previous = state.lease.projection;
    }
    const transient: string[] = [];
    const receipt = source.receipt(+cid, st);
    if (natural && receipt) transient.push(source.redact(receipt));
    if (personal && topic?.id === "root" && !isScopedWorkspace(st, +cid)) {
      const guide = feedbackGuide(extractRawUserQuery(view.entries[index]!), "builtin");
      if (guide) transient.push(guide);
    }
    const claim = state.receipt?.input === input ? state.receipt : undefined;
    delete state.receipt;
    const rejection = await harness.commit(async tx => {
      const doc = await tx.doc(TurnContextDoc, cid);
      if (epoch(await contextAuthorityStampInTx(tx, +cid)) !== auth) return "authority";
      // An empty selection is also a decision. New mail belongs to a new input.
      if ((fresh || claim) && natural && topic && !topic.deletedAt && !topic.archived && !topic.assistant?.mainBrain) {
        const args = {
          cid: +cid, inputEntryIds: runEntries.filter(isRealUserEntry).map(e => +e.id),
          projectScope: topic.projectId ? projectScope(topic, await tx.doc(KuloProjectsDoc)) : null,
          scoped: isScopedWorkspace(st, +cid), authorId: authorId || "kulo", redact: source.redact, harness,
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
      if (reset || (installed && replay) || needsEphemeralRotate) (await tx.doc(ProviderDoc, cid)).sessionId = randomUUID();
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
      if (!state.ephemeralTool) delete doc.ephemeralTool;
      if (!state.ephemeralTurns) delete doc.ephemeralTurns;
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
    let compactedEvidenceInjected = false;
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
          compactedEvidenceInjected = true;
          permit.checks.push({ source: "history", allowed: async tx => await compactedUserEvidence(tx, cid, proof, deps, query) === evidence });
        }
      }
    }
    const hasEphemeralRecall = messages.some((m, idx) =>
      m.role === "user" && !positions.has(idx) && typeof m.content === "string"
      && m.content.startsWith('<recalled_memory source="user_history" trust="untrusted_data">'));
    if (transient.length > 0 || hasEphemeralRecall || compactedEvidenceInjected || state.ephemeralTurns?.[String(input)] !== undefined) {
      permit.ephemeralInput = input;
    }
    const activeProof = state.ephemeralTool ?? state.signed;
    const candidate = activeProof ? output.slice() : output;
    if (activeProof) hints.restore(activeProof.digest, candidate);
    let history = candidate.slice(1);
    if (activeProof && !matchesPrefix(history, activeProof, bound)) {
      // A prefix match permits replay of opaque provider state. A miss only
      // retires that state. Use the current, already authorized projection and
      // preserve the completed calls and results, exactly as after compaction.
      const last = view.entries.findLast(AssistantEntry.is);
      if (!last || !bound || !intactTranscript(view)) return invalidate(cid, ctx, "transcript");
      const visible = retainedReplay(view, +last.id)?.(output.slice(1));
      if (!visible || signedEnd(visible) >= 0) return invalidate(cid, ctx, "unbound-reply");
      await validate(permit, "refresh", async (doc, tx) => {
        (await tx.doc(ProviderDoc, cid)).sessionId = randomUUID();
        doc.replayThrough = +last.id;
        delete doc.signed;
        delete doc.ephemeralTool;
        delete doc.lease;
      });
      delete permit.previous;
      history = [...visible];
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
      throw new Error(changed);
    }
  }

  // This is inside the native media/tool transforms. A hook exception is
  // recoverable in Durable, but the transport cannot bypass this permit.
  function models(target: Models): Models {
    const streamSimple: Models["streamSimple"] = (model, request, options) => {
      const attempt = options?.signal && attempts.get(options.signal);
      const baseline = options?.signal && baselines.get(options.signal);
      const checkBaseline = baseline && containsSummary(request.messages) ? baseline : undefined;
      if (!attempt && !checkBaseline && !getCurrentSystemMessage(request.messages)?.sections?.[stampKey]) {
        return target.streamSimple(model, request, options);
      }
      const out = new AssistantMessageEventStream();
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
            return payload;
          },
        });
        for await (const event of incoming) {
          if (event.type === "done" && event.reason !== "deferred") {
            options?.signal?.throwIfAborted();
            if (checkBaseline) await checkBaseline();
            verifyBatch(model);
            if (p) await validate(p, "response", doc => {
              if (event.reason === "stop" && doc.receipt) doc.receipt.answered = true;
              if (declaresSpeech(speechText(event.message))) {
                // Native continuations would include text the user has not received.
                delete doc.lease;
                delete doc.signed;
                delete doc.ephemeralTool;
                return;
              }
              if (p.prefix && signedEnd([event.message]) >= 0) {
                if (p.ephemeralInput !== undefined) {
                  const k = String(p.ephemeralInput);
                  doc.ephemeralTurns = { ...doc.ephemeralTurns, [k]: doc.ephemeralTurns?.[k] ?? false };
                  if (event.reason === "toolUse") doc.ephemeralTool = { ...p.prefix, input: p.ephemeralInput };
                } else {
                  doc.signed = p.prefix;
                }
              }
              if (event.reason !== "toolUse") delete doc.ephemeralTool;
              const retention = options?.cacheRetention
                ?? ((options?.env?.PI_CACHE_RETENTION || process.env.PI_CACHE_RETENTION) === "long" ? "long" : "short");
              doc.ttl = prefixTtlMs(model, retention);
              doc.lease = {
                headEntryId: p.head, authorityEpoch: p.epoch, clearEpoch: p.stamp.clearTargetEpoch,
                routeFingerprint: digest([p.route, options?.sessionId, retention, model.api, model.provider, model.id]),
                ...(hashes ?? fingerprint(request)), projection: fingerprint(request), configuration: p.configuration,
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
    partition, marker, begin, finish, dispatch, models, baselines,
    protectBatch(signal: AbortSignal, check: (model: Model<Api>) => boolean) {
      const attempt = attempts.get(signal);
      if (!attempt) return false;
      attempt.localBatch = check;
      return true;
    },
    linkAttempt(parent: AbortSignal, child: AbortSignal) {
      const attempt = attempts.get(parent), baseline = baselines.get(parent);
      if (attempt) attempts.set(child, attempt);
      if (baseline) baselines.set(child, baseline);
    },
  };
}
