import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { AssistantEntry, ToolResultEntry, type EntryRecord, type Tx } from "@earendil-works/pi-durable";
import { KULO_VERSION, type ExternalAgentRequest } from "@kulo/protocol";
import { sha256 } from "./capability-helpers.js";
import type { KuloCustomizationConfig } from "./config.js";
import { submissionLink } from "./conversation-links.js";
import { asRecord, compact } from "./core/validation.js";
import { coverage, type Page } from "./delivery-coverage.js";
import type { DeliveryTransport } from "./delivery-transport.js";
import { modelLabel } from "./runtime-observation.js";
import { CoordinatorEventEntry, WorkerRelayEntry, type WorkerRelayEntryData } from "./state.js";

const MAX_CALLS = 24, MAX_FILES = 16;
const inspect = "kulo_inspect_asset";
type Target = { ticketId: string; member: string; epoch: number; source: number; id: string; internal: boolean };
type Relay = { entry: EntryRecord; requestId: string; files: Target[]; external: boolean };
type BoundResult = { id: string; entry: number; text?: string };
export type ReviewBuild = { artifact: string; source?: string; lock?: string };
export type ReviewSource = { relay: Relay; results: Map<string, BoundResult>; task: number; build?: () => ReviewBuild | undefined };

// The launch identity belongs to this Hub, not to a checked-out source tree.
// Start verification on first use. A slow disk must not hold up a reply or
// fill in a build retrospectively for a call that had no evidence at the time.
export function reviewBuildProbe(host?: KuloCustomizationConfig) {
  if (!host) return;
  let started = false, verified: ReviewBuild | undefined;
  return () => {
    if (!started) {
      started = true;
      void import("./runtime-build.js").then(async runtime => {
        const result = await runtime.inspectRuntimeBuild({ ...host, sourceRoot: undefined }, undefined, "artifact");
        if ("build" in result) verified = result.build;
      }).catch(() => console.warn("[Kulo] Runtime build identity unavailable"));
    }
    return () => verified;
  };
}

type Inspection = ReturnType<typeof coverage>;
type FileProof = {
  inspection: Inspection; decision?: "publish" | "revise" | "reply" | "conflict"; call?: string;
  digest?: string; entries?: number[]; attempted?: boolean;
};
export type GenerationProof = {
  task: number; version: string; build?: ReviewBuild; model: ReturnType<typeof modelLabel>;
  system: string; tools: string; input?: string; request: string; wire?: string;
  maxTokens?: number; tokens?: number; estimatedUSD?: number; transport?: DeliveryTransport;
};
type Call = GenerationProof & { offered: boolean; files: FileProof[] };
export type ReviewTrace = { relay: number; calls: Call[]; truncated?: boolean };

const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

// The response that issued a decision is the upper bound even when there
// is no publication (a revision, a refusal, or an interrupted tool call).
export function reviewDecision(relay: Relay, index: number, calls: readonly Call[], entries: readonly EntryRecord[],
  permitted: ReadonlySet<number>, publication?: { entry: number; callId?: string }) {
  const assistants = new Map<number, EntryRecord>();
  for (const entry of entries) {
    if (entry.conversationId === relay.entry.conversationId && entry.id > relay.entry.id && permitted.has(+entry.id) &&
        (!publication || entry.id < publication.entry) && AssistantEntry.is(entry) && entry.byTaskId) {
      assistants.set(+entry.byTaskId, entry);
    }
  }
  const before = calls.filter(c => assistants.has(c.task));
  const at = before.findIndex(c => {
    const f = c.files[index];
    if (publication?.callId) return f?.call === sha256(publication.callId);
    return publication ? f?.decision === "publish" : !!f?.decision;
  });
  const call = before[at], choice = call && assistants.get(call.task), file = call?.files[index];
  const valid = choice && file && (!file.entries || file.entries.every(id =>
    permitted.has(id) && id > relay.entry.id && id < choice.id));
  return { call, choice, file, valid, observed: before.slice(0, at < 0 ? undefined : at + 1) };
}

// Reconstruct ownership only from the immutable manifest. The outer list of
// attachments for a batch is a union. Never attribute it all to the first ticket.
export function deliveryRelay(entry: EntryRecord): Relay | undefined {
  const external = CoordinatorEventEntry.is(entry) && entry.data.sourceEntryKind === WorkerRelayEntry.kind && entry.data.contextOnly === true;
  if (!external && !WorkerRelayEntry.is(entry)) return;
  const data = asRecord(entry.data);
  if (!data || data.state !== "ready" || typeof data.requestId !== "string" || data.privateContext ||
      data.privateHealth || data.excludeFromMemory || data.relayRequestIds || !positive(data.runEpoch) ||
      data.requestId !== "kulo:relay:" + data.ticketId + ":" + data.runEpoch) return;
  const relay = entry.data as WorkerRelayEntryData;
  const members = relay.combinedMembers ?? [relay];
  if (!Array.isArray(members) || !members.length || members[0]?.ticketId !== relay.ticketId ||
      members[0].runEpoch !== relay.runEpoch || members[0].sourceEntryId !== relay.sourceEntryId) return;
  const files: Target[] = [];
  for (const m of members) {
    if (!m?.ticketId || typeof m.ticketId !== "string" || !positive(m.sourceEntryId) || m.sourceEntryId >= entry.id ||
        !positive(m.runEpoch) || !m.deliverableRevision || !m.memberId || (m.pendingAssets != null && !Array.isArray(m.pendingAssets))) return;
    for (const id of [...(m.pendingAssets ?? []), ...(m.overflowAssetId ? [m.overflowAssetId] : [])]) {
      if (typeof id !== "string" || !id || files.some(f => f.id === id) || files.length >= MAX_FILES) return;
      files.push({ ticketId: m.ticketId, member: m.memberId, epoch: m.runEpoch, source: m.sourceEntryId, id, internal: id === m.overflowAssetId });
    }
  }
  if (files.length) return { entry, files, requestId: data.requestId, external };
}

function singleText(m: Message) {
  if (m.role !== "toolResult" || m.isError || m.content.length !== 1) return;
  const block = m.content[0];
  return block?.type === "text" ? block.text : undefined;
}

// Require both sides of an actual tool call in the current run. A previous
// model result or an attachment id quoted by a worker is not a read receipt.
export function reviewSource(entry: EntryRecord, run: readonly EntryRecord[], task: number): ReviewSource | undefined {
  const relay = deliveryRelay(entry);
  if (!relay || relay.external) return;
  const calls = new Map<string, string>(), results = new Map<string, BoundResult>();
  for (const e of run) {
    if (e.id <= entry.id || e.conversationId !== entry.conversationId) continue;
    const m = e.model?.[0];
    if (AssistantEntry.is(e) && m?.role === "assistant") {
      for (const c of m.content) if (c.type === "toolCall" && c.name === inspect) {
        const id = c.arguments.asset_id;
        if (typeof id === "string" && relay.files.some(f => f.id === id)) calls.set(c.id, id);
      }
    }
    if (!ToolResultEntry.is(e) || m?.role !== "toolResult" || m.toolName !== inspect) continue;
    const id = calls.get(m.toolCallId);
    if (id) results.set(m.toolCallId, { id, entry: +e.id, text: singleText(m) });
  }
  return { relay, task, results };
}

function inspectedPage(raw: string, id: string) {
  let data;
  try { data = asRecord(JSON.parse(raw)); }
  catch { return; } // A clipped result may contain an archive pointer or partial JSON.
  if (!data || asRecord(data.asset)?.id !== id || data.inspection !== "text" || data.contentProvided !== true ||
      typeof data.text !== "string" || typeof data.offset !== "number" || typeof data.totalLength !== "number" ||
      !(data.nextOffset === null || typeof data.nextOffset === "number") || data.truncated !== (data.nextOffset !== null)) return;
  return { offset: data.offset, nextOffset: data.nextOffset, total: data.totalLength, chars: data.text.length, text: data.text };
}

function fileInput(source: ReviewSource, file: Target, messages: readonly Message[]): FileProof {
  const pages: (Page & { text: string })[] = [], entries: number[] = [], hashes: string[] = [];
  let incomplete = false;
  for (const m of messages) {
    if (m.role !== "toolResult" || m.toolName !== inspect) continue;
    const result = source.results.get(m.toolCallId);
    if (result?.id !== file.id) continue;
    const raw = singleText(m);
    const page = raw && raw === result.text && inspectedPage(raw, file.id);
    if (!page) { incomplete = true; continue; }
    pages.push(page);
    entries.push(result.entry);
    hashes.push(sha256(page.text));
  }
  const status = coverage(pages);
  // Overlapping pages can only prove one body if the overlap agrees.
  let last: (typeof pages)[number] | undefined;
  const pieces: string[] = [];
  for (const page of pages.sort((a, b) => a.offset - b.offset)) {
    const end = last && last.offset + last.chars;
    if (last && end && page.offset < end) {
      const start = page.offset - last.offset;
      const overlap = last.text.slice(start, start + page.chars);
      if (!page.text.startsWith(overlap)) return { inspection: "unknown" };
      if (page.offset + page.chars <= end) continue;
    }
    if (status === "complete") pieces.push(page.text.slice(Math.max(0, (end ?? 0) - page.offset)));
    last = page;
  }
  return compact<FileProof>({
    inspection: entries.length > 32 || (incomplete && status !== "complete") ? "unknown" : status,
    entries: entries.length ? entries.slice(0, 32) : undefined,
    digest: hashes.length === 1 ? hashes[0] : pieces.length ? sha256(pieces.join(""))
      : hashes.length ? sha256(JSON.stringify(hashes)) : undefined,
  });
}

function fileDecision(input: FileProof, file: Target, response: AssistantMessage): FileProof {
  const actions = response.content.filter(c => c.type === "toolCall");
  const publish = actions.find(c => c.name === "kulo_publish_asset" && c.arguments.asset_id === file.id);
  const revise = actions.some(c => c.name === "kulo_steer" && c.arguments.ticket_id === file.ticketId);
  const attempted = actions.some(c => c.name === inspect && c.arguments.asset_id === file.id);
  const decision: FileProof["decision"] = publish && revise ? "conflict" : publish ? "publish" : revise ? "revise"
    : response.stopReason === "stop" ? "reply" : undefined;
  return compact<FileProof>({
    ...input, decision, call: publish && sha256(publish.id), attempted: attempted || undefined,
  });
}

type RequestDigest = { systemHash: string; toolsHash: string; messageDigests: string[] };
export function generationProof(source: Pick<ReviewSource, "build" | "task">, messages: readonly Message[], model: { provider: string; id: string },
  effort: string | undefined, maxTokens: number | undefined, projection: RequestDigest) {
  const last = messages.findLastIndex(m => m.role === "user"), prompt = messages[last];
  const text = prompt?.role === "user" ? typeof prompt.content === "string" ? prompt.content :
    prompt.content.map(p => p.type === "text" ? p.text : "").join("") : undefined;
  const request = sha256(JSON.stringify(projection));
  const input = text === undefined ? undefined : sha256(text);
  return (response: AssistantMessage, wire?: RequestDigest, transport?: DeliveryTransport): GenerationProof => {
    const { usage } = response;
    const estimate = usage?.cost?.total;
    return compact({
      task: source.task, version: KULO_VERSION, build: source.build?.(), model: modelLabel(model.provider, model.id, effort),
      system: projection.systemHash, tools: projection.toolsHash, input, request, wire: wire && sha256(JSON.stringify(wire)),
      maxTokens: positive(maxTokens) ? maxTokens : undefined, tokens: positive(usage?.totalTokens) ? usage.totalTokens : undefined,
      estimatedUSD: Number.isFinite(estimate) && estimate > 0 ? estimate : undefined, transport,
    });
  };
}

export function reviewRequest(source: ReviewSource, messages: readonly Message[], model: { provider: string; id: string },
  effort: string | undefined, maxTokens: number | undefined, projection: RequestDigest) {
  const finish = generationProof(source, messages, model, effort, maxTokens, projection);
  const offered = !!getCurrentSystemMessage(messages)?.toolsAdded?.some(t => t.name === inspect);
  const current = messages.slice(messages.findLastIndex(m => m.role === "user") + 1);
  const inputs = source.relay.files.map(file => fileInput(source, file, current));
  return (response: AssistantMessage, wire?: RequestDigest, transport?: DeliveryTransport): Call => ({
    ...finish(response, wire, transport), offered, files: source.relay.files.map((file, i) => fileDecision(inputs[i]!, file, response)),
  });
}

export async function reviewLink(tx: Tx, relay: Relay) {
  const { entry } = relay;
  const s = await tx.submissionByRequest(entry.conversationId, relay.requestId);
  if (s?.entry === entry.id && s.conversationId === entry.conversationId) return submissionLink(tx, +entry.conversationId, +s.id);
}

export async function recordReview(tx: Tx, source: ReviewSource, call: Call) {
  const link = await reviewLink(tx, source.relay);
  if (!link) return;
  const relay = +source.relay.entry.id;
  const trace: ReviewTrace = link.review ?? { relay, calls: [] };
  if (trace.relay !== relay || trace.calls.some(c => c.task === call.task)) return;
  if (trace.calls.length >= MAX_CALLS) trace.truncated = true;
  else trace.calls.push(call);
  link.review = trace;
}

// The external client can transform the request. Keep the launch conditions
// with its private response, without claiming what its underlying model saw.
export function externalReviewReceipt(turn: {
  topicId: string; relayRequestId?: string; detached?: boolean; projectScope?: string; privateHealth: boolean;
  inputEntryIds: number[]; modelObservation?: import("./runtime-observation.js").ModelObservation;
}, launch: Extract<ExternalAgentRequest, { operation: "run" }>) {
  const brain = launch.mainBrain;
  if (!brain || turn.topicId !== "root" || !turn.relayRequestId?.startsWith("kulo:relay:") || turn.detached ||
      turn.projectScope || turn.privateHealth || turn.inputEntryIds.length !== 1 || !turn.modelObservation) return;
  return compact({
    version: KULO_VERSION, inputEntry: turn.inputEntryIds[0], input: sha256(launch.prompt),
    system: sha256(JSON.stringify([brain.staticPrompt, brain.sessionSeed, brain.contextDelta, brain.reanchorInstructions])),
    tools: launch.enabledMcpTools && sha256(JSON.stringify(launch.enabledMcpTools)), timeoutMs: launch.timeoutMs,
    model: turn.modelObservation.request, clientConfirmed: turn.modelObservation.clientConfirmed,
  });
}
