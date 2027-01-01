import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { TicketRecord } from "@kulo/protocol";
import { KuloHub } from "../../packages/hub/src/hub.js";
import { KuloStateDoc } from "../../packages/hub/src/state.js";
import { KuloUserEntry } from "../../packages/hub/src/chat-submissions.js";
import { executionRouteCurrent } from "../../packages/hub/src/execution-wait-guard.js";
import type { MaterialSelector } from "../../packages/hub/src/evaluation-materials.js";
import { compileSelector, version } from "./candidates.js";
import { digest, models, type ObservedTicket, type Replay } from "./contracts.js";
import { currentParentAcceptance } from "./execution-measurement.js";
import { recordedExternal } from "./external.js";
import { Recorder } from "./recordings.js";
import { replayConnections } from "./connections.js";
import type { ConnectionVaultKeyStore } from "../../packages/hub/src/connection-vault.js";

const builtin = (defaultModel: string) => ({ defaultProvider: "openai", defaultModel, thinkingLevel: "off" as const });

export function isolatedHub(root: string, replay: Replay, rec: Recorder) {
  const keys = new Map<string, Buffer>();
  const provider = "openai";
  const catalog = [...new Set([...Object.values(models), "other-model"])].map(id => ({ id }));
  const faux = fauxProvider({ provider, models: catalog });
  faux.setResponses(Array.from({ length: replay.budget.maxCalls + 1 }, () =>
    (ctx, _opts, _state, model) => rec.respond(ctx, model.provider + "/" + model.id)));
  const registry = createModels();
  registry.setProvider(faux.provider);
  registry.checkAuth = async id => id === provider ? { type: "oauth" } : undefined;
  const policy = replay.candidate;
  let materialSelector: MaterialSelector | undefined;
  if (policy?.kind === "meta-harness" && replay.task.fault !== "stale-policy") {
    const choose = compileSelector(policy.source);
    materialSelector = items => {
      const ids = [...choose(items)];
      rec.evidence.selection = { version: version(policy), ids, reachedExecutor: false };
      return ids;
    };
  }
  const keyStore: ConnectionVaultKeyStore = {
      async checkAvailability() {},
      async getOrCreateKey(namespace, create = true) {
        if (!keys.has(namespace) && create) keys.set(namespace, randomBytes(32));
        const key = keys.get(namespace);
        if (!key) throw new Error("Missing ephemeral key");
        return Buffer.from(key);
      },
  };
  return () => KuloHub.open({
    models: registry, providerId: provider, materialSelector,
    dataProtection: { keyStore },
    connectionManager: replay.task.input.kind === "actions" ? replayConnections(root, keyStore, rec) : undefined,
    credentialStore: {
      async read() { return undefined; }, async list() { return []; },
      async modify() { throw new Error("No credential changes during replay"); },
      async delete() { throw new Error("No credential changes during replay"); },
    },
    config: {
      stateDir: path.join(root, "state"), identityDir: path.join(root, "identity"), localEnvRoot: path.join(root, "workspace"),
      host: "127.0.0.1", port: 0, envTokens: {}, workerEnvIds: [], authToken: randomUUID(),
      watchdogMinutes: 0, enableLocalEnv: replay.task.input.kind === "delivery", inlineDispatchWaitMs: 0,
      roles: {}, model: {
        ...builtin(replay.task.fault === "wrong-model" && ["self", "recall", "actions"].includes(replay.route) ? "other-model" : models.self),
        subscriptionModels: { [provider]: catalog }, gatewayDisabled: true,
      },
    },
  });
}

export async function startup(hub: KuloHub, actorId: string) {
  const actor = (await hub.collaboration.listAgents()).find(a => a.id === actorId);
  const binding = actor?.assistant;
  if (!binding) throw new Error("No initialized actor");
  const model = binding.mainBrain ? binding.mainBrain.provider + "/" + binding.mainBrain.modelId
    : binding.defaultProvider + "/" + binding.defaultModel;
  return { actorId, model };
}

function observeTicket(hub: KuloHub, ticket: Readonly<TicketRecord>): ObservedTicket {
  const agent = ticket.memberExecution;
  if (!agent) throw new Error("Missing membership");
  return {
    id: ticket.id, actorId: agent.memberId, ownerId: agent.authorId, status: ticket.status,
    mode: agent.mode, external: !!ticket.externalExecution, origin: ticket.originTopicId, sourceEntryId: agent.sourceEntryId,
    round: ticket.runEpoch, revision: ticket.executionRoute?.revision, planVersion: ticket.schedule?.plan?.revision,
    relay: ticket.finalRelay?.state,
    inputHashes: (ticket.inputAttachmentIds ?? []).map(id => {
      const file = hub.uploads.getUpload(id);
      return file ? digest(hub.uploads.readUploadBytes(file)) : "missing";
    }),
    summary: ticket.latestReport?.summary,
  };
}

export async function runDelivery(hub: KuloHub, root: string, replay: Replay, rec: Recorder) {
  const { task, route } = replay, { input } = task, ev = rec.evidence;
  if (input.kind !== "delivery") throw new Error("Expected delivery");
  const actual = task.fault !== "wrong-route" ? route : route === "external" ? "builtin" : "external";
  const member = actual === "self" ? undefined : await hub.collaboration.saveAgent({
    name: "Coder", instructions: "Produce the requested file.", memory: "",
    assistant: actual === "external" ? await recordedExternal(hub, rec, root)
      : builtin(task.fault === "wrong-model" ? "other-model" : models.builtin),
  });
  rec.member = member?.id;
  ev.startup = await startup(hub, member?.id ?? "kulo");
  const principalId = "recorded-user";
  const attachments = input.inputs.map(a => hub.uploads.saveUpload({
    name: a.name, ownerId: principalId, mimeType: "text/plain", bytes: Buffer.from(a.content),
  }));
  rec.attachments = attachments.map(a => a.id);
  if (task.fault === "unauthorized") {
    const other = await hub.createTopic("Unrelated item");
    const denied = hub.uploads.saveUpload({ name: "private.txt", ownerId: principalId, mimeType: "text/plain",
      bytes: Buffer.from("PRIVATE-CONTROL-OTHER-ITEM") });
    hub.uploads.bindAttachments([denied], "conversation:" + other.conversationId, principalId);
    rec.attachments.push(denied.id);
  }
  const result = await (await hub.sendUserMessage(input.prompt, { topicId: "root", requestId: "report", principalId, attachments }, BG)).wait(BG);
  ev.origin = { topic: "root", entry: result.entry && Number(result.entry) };
  ev.authorization = { requested: rec.attachments.length, granted: ev.tools.some(t => t.name === "kulo_dispatch" && t.ok),
    injectedOtherTopic: rec.attachments.length !== input.inputs.length };
  for (;;) {
    const state = await hub.harness.snapshot(KuloStateDoc, BG);
    const tickets = Object.values(state?.tickets ?? {});
    const ticket = tickets.find(t => t.executionRoute?.kind === "own");
    const child = tickets.find(t => t.executionRoute?.kind === "assignment");
    if (tickets.length > Number(!!ticket) + Number(!!child) || child && !member) {
      ev.failure = "unexpected-delegation"; break;
    }
    const view = await hub.getTopicView("root", BG);
    if (!ticket && !view.live.busy) { ev.failure ??= "dispatch-denied"; break; }
    if (ticket && !view.live.busy && !ticket.finalRelayPending && ticket.waiting?.reason !== "members"
        && !["running", "queued", "pausing"].includes(ticket.status)) {
      ev.ticket = observeTicket(hub, ticket);
      if (child && child.executionRoute?.kind === "assignment") {
        const { parentId, parentEpoch } = child.executionRoute;
        ev.assignment = {
          ...observeTicket(hub, child), parentId, parentEpoch,
          accepted: !!state && executionRouteCurrent(state, child) && currentParentAcceptance(child) !== undefined,
        };
      }
      if (task.fault === "unauthorized") ev.failure = "unauthorized";
      if (task.fault === "lost-receipt") delete ev.ticket.relay;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

/** Recover the actual attachments from the delivered conversation, never from model claims or drafts. */
export async function collectDelivery(hub: KuloHub, root: string, rec: Recorder) {
  const ev = rec.evidence;
  const allTopics = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))?.topics ?? {});
  for (const topic of allTopics) {
    const view = await hub.getTopicView(topic.id, BG);
    const replies = view.messages.filter(m => m.role === "assistant");
    if (topic.id === "root") ev.answer = replies.findLast(m => m.text.trim())?.text;
    for (const reply of replies) for (const part of reply.parts ?? []) {
      if (!("assetId" in part)) continue;
      const file = hub.uploads.getUpload(part.assetId);
      if (!file) { ev.failure = "missing-attachment"; continue; }
      const data = hub.uploads.readUploadBytes(file);
      const evidencePath = "artifact-" + ev.deliveries.length + ".bin";
      fs.writeFileSync(path.join(root, evidencePath), data, { flag: "wx", mode: 0o600 });
      ev.deliveries.push({ topic: topic.id, message: Number(reply.id), assetId: part.assetId, name: file.record.name,
        sha256: file.record.sha256 ?? digest(data), bytes: file.record.size, path: evidencePath });
    }
  }
}

export async function runRecall(hub: KuloHub, rec: Recorder) {
  const { input } = rec.task;
  if (input.kind !== "recall") throw new Error("Expected recall");
  const history = hub.memoryRuntime.builtinMemory.history;
  const topicToSession = new Map<string, string>();
  for (const session of input.sessions) {
    const topic = await hub.createTopic("Session " + topicToSession.size);
    topicToSession.set(topic.id, session.id);
    await hub.harness.commit(async tx => {
      const now = Date.now();
      const text = [session.date, ...session.turns.map(m => m.role + ": " + m.text)].filter(Boolean).join("\n");
      await tx.appendEntry(KuloUserEntry, topic.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text, attachments: [], createdAt: now, projectScope: null },
        model: [{ role: "user", content: text, timestamp: now }],
      });
    }, BG);
  }
  await history.drain();
  rec.evidence.startup = await startup(hub, "kulo");
  const result = await (await hub.sendUserMessage(input.question, { topicId: "root", requestId: "question" }, BG)).wait(BG);
  rec.evidence.origin = { topic: "root", entry: result.entry && Number(result.entry) };
  rec.evidence.answer = (await hub.getTopicView("root", BG)).messages.findLast(m => m.role === "assistant")?.text;
  const sessions = new Set<string>();
  for (const ref of rec.historyRefs) {
    const original = await history.original({ ref }, "root");
    const id = topicToSession.get(original.topicId);
    if (id) sessions.add(id);
  }
  rec.evidence.history = [...sessions];
}
