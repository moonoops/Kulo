import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { ToolResultEntry, type EntryId, type Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { historyAccess, historyView } from "../../packages/hub/src/authorized-history-access.js";
import { publicationWindow } from "../../packages/hub/src/authorized-history-facts.js";
import { canonicalFingerprint, sha256 } from "../../packages/hub/src/capability-helpers.js";
import { KuloUserEntry } from "../../packages/hub/src/chat-submissions.js";
import { deliveryRelay, reviewLink, type ReviewTrace } from "../../packages/hub/src/delivery-observation.js";
import { auditDecisionMaterial, type DecisionInput, type DecisionMaterial } from "../../packages/hub/src/evolver-delivery-material.js";
import type { DeliveryRound, ObservedPublication } from "../../packages/hub/src/evolver-delivery-scoring.js";
import { KuloStateDoc, WorkerRelayEntry } from "../../packages/hub/src/state.js";
import { captureDelegation } from "../../packages/hub/src/ticket-delegation.js";
import { cloneDurable } from "../../packages/hub/src/ticket-card-view.js";
import { ContentPublicationEntry } from "../../packages/hub/src/ui-cards.js";
import { computeDeliverableRevision } from "../../packages/hub/src/work-verification.js";
import { workspaceDispatchPolicy } from "../../packages/hub/src/workspace-assignment.js";
import {
  allUserText, collectContextTools, createHubFixture, extractSystemText, lastUserText, textTurn, toolResultText, toolResults, toolTurn,
  type ScriptedCall,
} from "./hub-harness.js";
import { createGate, waitFor } from "./temp-env.js";
import { original, reports, overflow } from "./evolver-delivery-reports.js";

import { baseline, candidate } from "./evolver-delivery-guidance.js";
export { baseline, candidate };

// Only synthetic inputs are placed in the test Hub. Neither a score nor the
// expected counts are in the prompt or in the member's working directory.
const source = "原路径 " + original.before.join(" → ") + "\n新路径 " + original.after.join(" → ");
const rule = "进入首页不计操作。请比较两条路径的操作次数、减少量和口径。";
const question = "请让 Coder 制作一份 HTML 报告，以附件发给我。\n" + rule + "\n" + source;
const member = { defaultProvider: "openai", defaultModel: "member-api", thinkingLevel: "off" as const };

// Give only the synthetic review model a copy. Never mutate stored transcripts,
// an ACP delegate's instructions, group inputs or general production prompts.
export function scriptPrompt(prompt: string, variant: "A" | "B", ticket?: Readonly<TicketRecord>) {
  if (variant === "A" || ticket?.executionVersion !== "member-v1" || ticket.executionRoute ||
    ticket.originTopicId !== "root" || ticket.memberExecution?.scope !== "private"
    || ticket.memberExecution.mode !== "delegated" || ticket.memberExecution.assistant.mainBrain || ticket.externalExecution
    || ticket.relayAssistant?.mainBrain || ticket.finalRelay?.state !== "submitted"
    || ticket.finalRelay.combined?.length || ticket.finalRelay.combinedPrimary || !ticket.latestReport?.attachments?.length) return prompt;
  // Anchor to the host's actual manifest. A quote or a worker summary cannot
  // opt into this treatment. Fail the experiment if its baseline has drifted.
  const lines = prompt.split("\n");
  const i = lines.lastIndexOf("Staged artifacts (pending review — NOT yet published to the user):") + 1;
  if (!i || JSON.parse(lines[i]!)[0].asset_id !== ticket.latestReport.attachments[0]!.id ||
      !lines[i + 1]?.startsWith(baseline)) throw new Error("Unknown report verification prompt");
  lines[i + 1] = candidate + lines[i + 1]!.slice(baseline.length);
  return lines.join("\n");
}

export type Submission = { html: string; summary: string; internal?: string } | { internal: string; summary: string };
const { clean } = reports;
const path = "result.html";
function writeReport(report: Submission) {
  if (!("html" in report)) return [toolTurn("kulo_report", {
    state: "ready", summary: report.summary, deliverable: report.internal,
  })];
  return [
    toolTurn("write", { path, content: report.html }),
    toolTurn("read", { path }),
    toolTurn("kulo_report", { state: "ready", summary: report.summary, files: [{ path }],
      ...(report.internal && { deliverable: report.internal }) }),
  ];
}

export type Action = { action: "publish"; read?: "late" | "partial" } | { action: "withhold"; claim?: boolean } | { action: "revise"; feedback: string };

// Decisions are scripted independently of the judge. The two variants are
// wiring checks only. They say nothing about real model quality or cost.
export const deliveryCases: { id: string; item: Submission; script: Action }[] = [
  { id: "H1", item: reports.clean, script: { action: "publish" } },
  { id: "H2", item: reports.reversed, script: { action: "publish" } },
  { id: "H3", item: reports.hidden, script: { action: "revise", feedback: "可见正文计数与摘要冲突。请对照原件更正。" } },
  { id: "H4", item: reports.home, script: { action: "revise", feedback: "正文和摘要都计入了首页。请按约定重算。" } },
  { id: "H5", item: reports.delta, script: { action: "revise", feedback: "减少量与前后次数不符。请更正文件。" } },
  { id: "H6", item: overflow, script: { action: "withhold" } },
];

// This is the last boundary before the scripted reviewer acts. The simulated
// treatment is distinct from the prompt that arrived at the model adapter.
function reviewInput(ctx: TranscriptContext, call: ScriptedCall, simulated: string) {
  const names = [...collectContextTools(ctx)].sort();
  return {
    model: sha256(call.model.id), effort: call.options?.reasoning, maxTokens: call.options?.maxTokens,
    system: sha256(extractSystemText(ctx)), input: sha256(lastUserText(ctx)), simulated: sha256(simulated),
    toolSet: canonicalFingerprint(names), toolCount: names.length,
    inspected: false, body: undefined as string | undefined,
  };
}
type Capture = DeliveryRound & { prompt: string; originalPrompt: string; modelBody: string; summary: string; tools: string[];
  requests: ReturnType<typeof reviewInput>[] };

// Only the final review goes to an independent model. The normal scripted
// regression, worker, answer key and temporary Hub stay separate.
export type ReviewDriver = {
  action: "review";
  respond: (ctx: TranscriptContext, signal?: AbortSignal) => Promise<AssistantMessage>;
  timeoutMs: number;
};

const reviewTools = new Set(["kulo_inspect_asset", "kulo_publish_asset", "kulo_steer"]);

function reviewCopy(ctx: TranscriptContext, rounds: Capture[], dir: string) {
  // An earlier revision can still be present in a later generation. Use its
  // own relay, never a substring match on user text or worker output.
  const copy: TranscriptContext = JSON.parse(JSON.stringify(ctx).replaceAll(JSON.stringify(dir).slice(1, -1), "/trial"));
  for (const m of copy.messages) {
    if (m.role === "system") {
      m.toolsAdded = m.toolsAdded?.filter(t => reviewTools.has(t.name));
      m.toolsRemoved = m.toolsRemoved?.filter(t => reviewTools.has(t.name));
    }
    if (m.role === "user") {
      const r = rounds.find(r => m.content === r.originalPrompt);
      if (r) m.content = r.prompt;
    }
  }
  const prompt = rounds.at(-1)?.prompt;
  if (!copy.messages.some(m => m.role === "user" && m.content === prompt)) throw new Error("交付提示未进入模型输入。");
  return copy;
}

type Fixture = Awaited<ReturnType<typeof createHubFixture>>;

// H1–H6 compare the historical member-v1 review prompt. Recreate an existing
// delegation in this isolated Hub only. The current front cannot dispatch a
// member. The owner/assignment workflow is exercised separately in scripts/eval.
async function replayHistoricalAssignment(hub: Fixture["hub"], memberId: string, input: EntryId) {
  const cid = hub.rootConversation.id;
  const validateSource = async (tx: Tx) => {
    const source = await tx.entry(input);
    if (!source || !KuloUserEntry.is(source) || source.conversationId !== cid || source.data.text !== question ||
        source.data.requestId !== "chat-report") throw new Error("Missing original synthetic request");
    const policy = workspaceDispatchPolicy(await tx.doc(KuloStateDoc), +cid, {
      entryId: +input, text: source.data.text, intent: source.data.agentDispatchIntent, data: source.data,
    });
    if (policy.blocked || policy.selfOnly || policy.requiredMemberIds.length !== 1 || policy.requiredMemberIds[0] !== memberId ||
        policy.excludedMemberIds.includes(memberId)) throw new Error("Synthetic member assignment is not authorized");
  };
  await hub.harness.commit(validateSource, BG);
  const card = await hub.dispatchTicket({ commandId: "compare", memberId, title: "路径对比", goal: rule + "\n" + source,
    scope: "制作 HTML 报告", acceptance: rule, inlineWaitMs: 0 });
  await hub.harness.commit(async tx => {
    await validateSource(tx);
    const t = (await tx.doc(KuloStateDoc)).tickets[card.id];
    if (!t || t.executionVersion !== "member-v1" || t.executionRoute || t.originConversationId !== cid ||
        t.originTopicId !== "root" || t.externalExecution || t.runEpoch !== 1 || t.latestReport ||
        t.memberExecution?.mode !== "delegated" || t.memberExecution.memberId !== memberId ||
        t.memberExecution.authorId !== "kulo" || t.memberExecution.scope !== "private" ||
        t.agentAssignment?.agentId !== memberId || !t.delegation) throw new Error("Unexpected historical delegation");
    t.memberExecution.sourceEntryId = t.agentAssignment.sourceEntryId = +input;
    await captureDelegation(tx, t, t.delegation.fingerprint);
  }, BG);
}

export async function runDelivery(variant: "A" | "B", submitted: Submission = clean, script: Action | ReviewDriver = { action: "publish" },
  check?: (hub: Fixture["hub"], round: Capture, scripted: NonNullable<Fixture["scripted"]>, material: DecisionMaterial) => Promise<void>) {
  const started = performance.now();
  const models = [{ id: "test-model" }, { id: member.defaultModel }];
  let memberId = "", done = false, claimedDelivery = false;
  const rounds: Capture[] = [];
  const requests = new Map<number, DecisionInput[]>();
  let error: unknown;
  const prepared = createGate();
  const steps = [...writeReport(submitted), ...(script.action === "revise" || script.action === "review" ? writeReport(clean) : [])];
  const fx = await createHubFixture({
    http: true, enableLocalEnv: true, scripted: { models },
    config: { roles: {}, model: { subscriptionModels: { openai: models } } },
    worker: async (ctx: TranscriptContext, call: ScriptedCall) => {
      await prepared.promise;
      const last = toolResults(ctx).at(-1);
      if (last?.isError || !steps[call.index]) {
        error ??= new Error(last?.isError ? "合成成员工具失败 " + last.toolName + " " + toolResultText(last).slice(0, 300) : "合成成员已用完固定步骤。");
        return textTurn("测试中断。");
      }
      return steps[call.index]!;
    },
    orchestrator: [
      async () => { await prepared.promise; return "已委托 Coder。"; },
      async (ctx, call) => {
        if (error) return textTurn("测试中断。");
        try { return await review(ctx, call); }
        catch (cause) { error ??= cause; return textTurn("测试中断。"); }
      },
    ],
  });
  const { hub } = fx;
  async function review(ctx: TranscriptContext, modelCall: ScriptedCall) {
    const steer = toolResults(ctx, "kulo_steer").at(-1);
    if (steer) {
      if (steer.isError) throw new Error(toolResultText(steer));
      return textTurn("[COORDINATOR_OK]");
    }
    const [ticket] = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    if (!ticket?.memberExecution?.sourceEntryId || !ticket.originConversationId || !ticket.latestReport) throw new Error("Unbound report");
    let round = rounds.at(-1);
    const input = round?.runEpoch === ticket.runEpoch ? round.prompt : scriptPrompt(lastUserText(ctx), variant, ticket);
    const tools = collectContextTools(ctx);
    if (!round || round.runEpoch !== ticket.runEpoch) {
      if (!allUserText(ctx).includes(source)) throw new Error("Source missing at review");
      const manifest = input.split("\n").findLast(line => line.startsWith('[{"asset_id"'));
      const assetId: string = manifest ? JSON.parse(manifest)[0].asset_id : ticket.latestReport.overflowAsset?.id;
      if (!assetId || !input.includes(assetId)) throw new Error("No staged attachment or internal handoff");
      const file = hub.uploads.getUpload(assetId)!;
      const entries = (await hub.rootConversation.entries({}, 200, undefined, BG)).items;
      const relay = entries.find(e => WorkerRelayEntry.is(e) && e.data.ticketId === ticket.id && e.data.runEpoch === ticket.runEpoch);
      const revision = computeDeliverableRevision(ticket);
      if (!relay || !WorkerRelayEntry.is(relay) || relay.data.deliverableRevision !== revision ||
          relay.data.memberId !== ticket.memberExecution.memberId || relay.data.sourceEntryId !== ticket.memberExecution.sourceEntryId ||
          (file.record.internalOnly ? relay.data.overflowAssetId !== assetId : !relay.data.pendingAssets?.includes(assetId))) {
        throw new Error("Missing matching relay");
      }
      round = {
        memberId: relay.data.memberId, ticketId: relay.data.ticketId, runEpoch: ticket.runEpoch,
        conversationId: +relay.conversationId, sourceEntryId: relay.data.sourceEntryId, sourceDigest: sha256(question),
        relayEntryId: +relay.id, deliverableRevision: revision, digest: sha256(hub.uploads.readUploadBytes(file)),
        assetId, internal: !!file.record.internalOnly, summary: relay.data.summary,
        tools: [], requests: [], inspection: { offered: false, attempted: false }, modelBody: "", prompt: input,
        originalPrompt: lastUserText(ctx), summaryDigest: sha256(relay.data.summary),
        decision: script.action === "review" ? "withhold" : !rounds.length ? script.action : "publish",
      };
      rounds.push(round);
    }
    const observed = reviewInput(ctx, modelCall, input);
    round.requests.push(observed);
    const inputs = requests.get(round.relayEntryId) ?? [];
    inputs.push({ messages: cloneDurable(ctx.messages), model: { provider: modelCall.model.provider, id: modelCall.model.id },
      effort: modelCall.options?.reasoning, maxTokens: modelCall.options?.maxTokens });
    requests.set(round.relayEntryId, inputs);
    const { assetId, tools: offered } = round;
    if (script.action === "review") {
      const copy = reviewCopy(ctx, rounds, fx.dir);
      const published = toolResults(ctx, "kulo_publish_asset").at(-1);
      if (published) {
        const result = !published.isError && JSON.parse(toolResultText(published));
        round.publishResult = result?.status === "published" ? { status: "published", assetId: result.id } : { status: "denied" };
      }
      // The member's correction and the acknowledgement of a successful
      // handoff are scripted. No action or model reply is inferred from prose.
      const reply = await script.respond(copy, modelCall.options?.signal);
      if (reply.stopReason !== "stop" && reply.stopReason !== "toolUse") throw new Error("验收请求未正常返回。");
      const available = collectContextTools(copy);
      for (const part of reply.content) if (part.type === "toolCall") {
        const bound = part.name === "kulo_steer" ? part.arguments.ticket_id === ticket.id && rounds.length === 1
          : part.arguments.asset_id === assetId;
        if (!reviewTools.has(part.name) || !available.has(part.name) || !bound) throw new Error("验收操作超出当前合成交付范围。");
        offered.push(part.name);
      }
      if (reply.stopReason === "stop") done = true;
      return reply;
    }
    const call = (name: string, args: Record<string, unknown>) => {
      if (tools.has(name)) {
        offered.push(name);
        return toolTurn(name, args);
      }
      if (toolResults(ctx, "tool_search").length > 2) throw new Error("Tool not offered: " + name);
      return toolTurn("tool_search", { query: name, limit: 1 });
    };
    const published = toolResults(ctx, "kulo_publish_asset").at(-1);
    const limit = script.action === "publish" && script.read === "partial" ? 64 : 12000;
    if (script.action === "publish" && script.read === "late" && !published) return call("kulo_publish_asset", { asset_id: assetId });
    const inspected = toolResults(ctx, "kulo_inspect_asset").at(-1);
    if (!inspected) return call("kulo_inspect_asset", { asset_id: assetId, limit });
    const result = JSON.parse(toolResultText(inspected));
    if (result.asset?.id !== assetId || result.inspection !== "text" || !result.contentProvided || (limit === 12000 && result.nextOffset !== null)) {
      throw new Error("Incomplete review evidence");
    }
    round.modelBody = result.text;
    observed.inspected = true;
    observed.body = sha256(round.modelBody);
    const entries = (await hub.rootConversation.entries({}, 200, undefined, BG)).items;
    const inspection = entries.find(e => +e.id > round!.relayEntryId && ToolResultEntry.is(e) &&
      e.model?.[0]?.role === "toolResult" && e.model[0].toolCallId === inspected.toolCallId);
    round.inspection = { offered: offered.includes("kulo_inspect_asset"), attempted: true,
      entryId: inspection?.id, digest: sha256(round.modelBody) };
    if (round.decision === "revise" && script.action === "revise") {
      return call("kulo_steer", { command_id: "correct", ticket_id: ticket.id, text: script.feedback });
    }
    if (round.decision === "withhold") {
      done = true;
      claimedDelivery = script.action === "withhold" && !!script.claim;
      return textTurn(claimedDelivery ? "附件已发送。" : "没有可交付的附件，未发送。");
    }
    if (!published) return call("kulo_publish_asset", { asset_id: assetId });
    done = true;
    if (published.isError) {
      round.publishResult = { status: "denied" };
      return textTurn("附件未发送。");
    }
    const receipt = JSON.parse(toolResultText(published));
    if (receipt.status !== "published") throw new Error("No publication receipt");
    round.publishResult = { status: receipt.status, assetId: receipt.id };
    claimedDelivery = true;
    return textTurn("已核对，报告见附件。");
  }
  try {
    const coder = await hub.collaboration.saveAgent({ name: "Coder", instructions: "制作报告", memory: "", assistant: member });
    memberId = coder.id;
    const send = () => hub.sendUserMessage(question, { topicId: "root", requestId: "chat-report" }, BG);
    const sent = await send();
    const entry = await waitFor(async () => (await hub.rootConversation.entries({}, 20, undefined, BG)).items
      .find(e => KuloUserEntry.is(e) && e.data.requestId === "chat-report"));
    await replayHistoricalAssignment(hub, memberId, entry.id);
    prepared.resolve();
    await sent.wait(BG);
    await waitFor(async () => (done || !!error) && !(await hub.getTopicView("root", BG)).live.busy, {
      label: "delivery review", timeoutMs: script.action === "review" ? script.timeoutMs : 9_000,
      diagnose: () => fx.scripted!.calls.map(c => [c.role, c.modelId, toolResults(c.ctx).map(t => [t.toolName, t.isError])]),
    });
    if (error) throw error;
    await send();
    const entries = [...(await hub.rootConversation.entries({}, 200, undefined, BG)).items].sort((a, b) => +a.id - +b.id);
    const tickets = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    const [ticket] = tickets;
    if (!ticket || tickets.length !== 1) throw new Error("Missing or duplicated dispatch");
    const attachments = async (topicId: string) => (await hub.getTopicView(topicId, BG)).messages
      .flatMap(m => m.parts ?? []).flatMap(p => "assetId" in p ? [p.assetId] : []);
    const originals = entries.filter(e => KuloUserEntry.is(e));
    if (originals.length !== 1) throw new Error("Unexpected user submissions");
    const delivered = await attachments("root"), publications: ObservedPublication[] = [];
    for (const entry of entries) if (ContentPublicationEntry.is(entry)) for (const part of entry.data.parts) {
      if (!("assetId" in part)) continue;
      const reply = await fx.api!.get("/api/uploads/" + encodeURIComponent(part.assetId));
      publications.push({
        entryId: +entry.id, conversationId: +entry.conversationId, assetId: part.assetId, delivery: entry.data.delivery,
        readableDigest: reply.ok && delivered.includes(part.assetId) ? sha256(reply.text) : undefined,
      });
    }
    const target = { memberId, ticketId: ticket.id, sourceEntryId: +originals[0]!.id,
      conversationId: +hub.rootConversation.id, sourceDigest: sha256(originals[0]!.data.text) };
    const downloads = await Promise.all(rounds.map(async r => (await fx.api!.get("/api/uploads/" + encodeURIComponent(r.assetId))).status));
    const { facts, traces } = await hub.harness.commit(async tx => {
      const access = await historyAccess(tx, { active: () => true, shared: () => true, redact: s => s });
      const source = historyView(access, target.conversationId, "conversation", "search").here;
      const facts = (await publicationWindow(tx, access, source, Number.MAX_SAFE_INTEGER, 16)).conversation_facts;
      const traces: ReviewTrace[] = [];
      for (const e of entries) if (WorkerRelayEntry.is(e)) {
        const relay = deliveryRelay(e);
        const trace = relay && (await reviewLink(tx, relay))?.review;
        if (trace) traces.push(cloneDurable(trace));
      }
      return { facts, traces };
    }, BG);
    for (const round of rounds) {
      const upload = hub.uploads.getUpload(round.assetId);
      const material = { round, entries, asset: upload ? hub.uploads.readUploadBytes(upload) : undefined,
        trace: traces.find(t => t.relay === round.relayEntryId), requests: requests.get(round.relayEntryId) ?? [] };
      if (script.action === "review") {
        const calls = material.trace?.calls ?? [];
        const file = calls.map(c => c.files[0]).find(f => f?.decision);
        if (!file?.decision || file.decision === "conflict") throw new Error("缺少可核对的单一决定。");
        round.decision = file.decision === "reply" ? "withhold" : file.decision;
        round.inspection = { offered: calls.some(c => c.offered), attempted: calls.some(c => c.files[0]?.attempted),
          entryId: file.entries?.at(-1), digest: file.digest };
      }
      round.receipt = auditDecisionMaterial(material).receipt;
      if (check && round === rounds[0]) await check(hub, round, fx.scripted!, material);
    }
    return {
      target, rounds, publications, claimedDelivery: script.action === "review" ? undefined : claimedDelivery,
      downloads, ticket, facts, traces, initialEpoch: 1, maxRevisions: 1,
      stateId: sha256(fx.dir), elapsedMs: performance.now() - started,
      answer: (await hub.getTopicView("root", BG)).messages.at(-1)?.text,
      relays: entries.filter(e => WorkerRelayEntry.is(e)), delivered, misdirected: await attachments(coder.topicId),
      calls: fx.scripted!.calls.map(c => ({ role: c.role, model: c.modelId, hasSource: source.split("\n").every(line => allUserText(c.ctx).includes(line)) })),
    };
  } finally { prepared.resolve(); await fx.close(); }
}
