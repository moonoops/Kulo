// Entrypoint for kulo-p0-handover-bundle.ts. Each process owns one temporary Hub, SQLite directory and key store.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { AssistantEntry, defineEntry, type JsonObject, type TaskId } from "@earendil-works/pi-durable";
import {
  CLUSTER_AUTH_HEADER, ClusterNonceGuard, createClusterAuthHeader, encryptClusterEnvelope,
  type ClusterNodeKeyMaterial,
} from "@kulo/env";
import { buildMainCheckinOccurrenceKey } from "@kulo/protocol";
import { KuloUserEntry } from "../../packages/hub/src/chat-submissions.js";
import { applyReplicaForPromotion, resolveClusterPaths } from "../../packages/hub/src/cluster-lifecycle.js";
import {
  ClusterSyncService, StandbyReplicator, ensureLocalClusterKeys, manifestEnvelopeResource,
  readReplicaState, sha256File, type ClusterSyncManifest,
} from "../../packages/hub/src/cluster-sync.js";
import { DEFAULT_MEMORY_CONFIG } from "../../packages/hub/src/config.js";
import { LocalConnectionVault } from "../../packages/hub/src/connection-vault.js";
import { KuloHub } from "../../packages/hub/src/hub.js";
import { listSummarySources, updateSummarySource } from "../../packages/hub/src/living-summary-history.js";
import { KuloMainCheckinsDoc } from "../../packages/hub/src/main-checkin-scheduler.js";
import { CoordinatorEventEntry } from "../../packages/hub/src/state.js";

class CheckFailed extends Error {}
function check(value: unknown, label: string): asserts value {
  if (!value) throw new CheckFailed(label);
}
async function until(condition: () => Promise<boolean>, label: string, timeout = 15_000) {
  const limit = Date.now() + timeout;
  while (!await condition()) {
    check(Date.now() < limit, label);
    await delay(20);
  }
}
type PublicKeys = Pick<ClusterNodeKeyMaterial, "ed25519PublicKey" | "x25519PublicKey">;
type Plan = { id: string; due: number; occurrence: string };
type Join = { port: number; publicKeys: PublicKeys };
const [, , role, localArg, peerArg] = process.argv;
const other = role === "primary" ? "standby" : "primary";
const loopback = "127.0.0.1";
const localPort = Number(localArg);
let remotePort = Number(peerArg);
const validPort = (port: number) => Number.isInteger(port) && port > 0 && port <= 65535;
const origin = () => "http://" + loopback + ":" + remotePort;
if (fileURLToPath(import.meta.url) !== join(process.cwd(), "run.mjs")) throw new Error("Use the isolated handover bundle");
const secret = readFileSync(0, "utf8").trim();
const syncTokenFor = (id: string) => createHmac("sha256", secret).update("sync:" + id).digest("hex");
const hubId = createHmac("sha256", secret).update("p0-handover").digest("hex").slice(0, 32);
const paths = resolveClusterPaths(join(process.cwd(), "node"));
const stateDir = paths.hubStateDir;
const seed = randomBytes(32);
const keyStore = {
  async getOrCreateKey(ns: string) { return createHmac("sha256", seed).update(ns).digest(); },
  async checkAvailability() {},
};
const vault = new LocalConnectionVault({ stateDir, keyStore });
const guard = new ClusterNonceGuard();
let hub: KuloHub | undefined, service: ClusterSyncService | undefined, peer: StandbyReplicator | undefined;
let keys: ClusterNodeKeyMaterial, remote: PublicKeys, first: ClusterSyncManifest, last: ClusterSyncManifest, plan: Plan;
let modelCalls = 0, disconnected = false, dropNextPage = false, replayNext = false;
let phase = "setup";
const passed = Promise.withResolvers<void>();
const log = (stage: string, counts: Record<string, number> = {}) => console.log(JSON.stringify({ role, stage, ...counts }));
const fail = (err: unknown) => {
  const reason = err instanceof CheckFailed ? err.message : err instanceof Error ? err.name : "unknown";
  console.error(JSON.stringify({ role, stage: phase, reason }));
  process.exitCode = 1;
};

async function openHub() {
  const models = createModels();
  const fake = fauxProvider({ provider: "openai", models: [{ id: "handover-fixture" }] });
  fake.setResponses(Array.from({ length: 8 }, () => () => {
    modelCalls++;
    return fauxAssistantMessage([fauxText("[COORDINATOR_OK]")]);
  }));
  models.setProvider(fake.provider);
  hub = await KuloHub.open({
    models, connectionVault: vault,
    config: {
      stateDir, identityDir: join(stateDir, "identity"), localEnvRoot: join(paths.dataDir, "ws"),
      authToken: randomUUID(), enableLocalEnv: false, envTokens: {}, watchdogMinutes: 0, memory: DEFAULT_MEMORY_CONFIG,
      model: { defaultProvider: "openai", defaultModel: "handover-fixture", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" },
    },
  });
  return hub;
}

async function closePrimary() {
  await service?.close();
  service = undefined;
  await hub?.close();
  hub = undefined;
}

function startSync(epoch: number) {
  const source = hub!;
  service = new ClusterSyncService({
    stateDir, getHubId: () => hubId, getPrimaryNodeId: () => role!, getClusterEpoch: () => epoch,
    getEffectiveIdentityDir: () => source.getEffectiveIdentityDir(), hasRemoteStandbys: () => true,
    getBuiltinMemoryMeta: () => source.memoryRuntime.builtinMemory.getClusterMeta(),
    getHealthMeta: () => source.appleHealth.getClusterMeta(),
    backupSqliteDb: (db, dest) => source.backupSyncSqlite(db, dest), readVaultEntries: () => vault.entries(),
    getSenderKeys: () => keys, resolveStandbyPublicKey: (id) => id === other ? remote.x25519PublicKey : undefined,
    notifySyncAvailable: () => {},
  });
  return service;
}

function startReplica(epoch: number) {
  peer = new StandbyReplicator({
    ...paths, hubId, nodeId: role!, syncToken: syncTokenFor(role!), keyStore, getPrimaryUrl: origin,
    getPrimaryNodeId: () => other, getClusterEpoch: () => epoch,
    getPrimaryIdentityPublicKey: () => remote.ed25519PublicKey, getNodeKeys: async () => keys,
  });
  return peer;
}

async function promote(epoch: number, generation: number) {
  check(peer && !hub && !service, "overlap");
  await peer.stop();
  const snapshot = readReplicaState(peer.replicaDir);
  check(snapshot?.generation === generation && snapshot.epoch === epoch - 1 && snapshot.primaryNodeId === other, "wrong generation");
  await applyReplicaForPromotion(paths, {
    nodeId: role!, targetEpoch: epoch, reason: "handover", keyStore, primaryIdentityPublicKey: remote.ed25519PublicKey,
  });
  peer = undefined;
  return openHub();
}

async function addHistory(source: KuloHub, texts: string[]) {
  const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
  await source.harness.commit(async (tx) => {
    for (const text of texts) {
      await tx.appendEntry(KuloUserEntry, source.rootConversation.id, {
        data: { kuloContentVersion: 1, text, attachments: [], projectScope: null },
        model: [{ role: "user", content: text, timestamp: 1 }],
      });
      await tx.appendEntry(assistant, source.rootConversation.id, { data: {}, model: [fauxAssistantMessage("Acknowledged")] });
    }
  }, BG);
  const deps = {
    harness: source.harness, memory: source.memoryRuntime.builtinMemory,
    redact: (text: string) => source.connectionManager.redact(text),
  };
  const root = (await listSummarySources(deps)).find(t => t.topicId === "root");
  check(root, "root topic");
  const selected = await updateSummarySource(deps, {
    topicId: root.topicId, action: "rebuild", expectedRevision: root.revision, confirm: true,
  });
  check(selected.count === texts.length, "history boundary");
}

async function checkRevocation(source: KuloHub) {
  const meta = source.memoryRuntime.builtinMemory.getClusterMeta();
  check(meta.clearTargetEpoch === 1 && meta.appliedClearEpoch === 1, "memory version");
  const current = await source._rt.capAssembly!.livingSummary.readGlobal();
  check(current.includes("allowedfixture") && !current.includes("clearedfixture") && !current.includes("forgottenfixture"), "history visibility");
}

async function seedPrimary(joined: Join) {
  remote = joined.publicKeys;
  remotePort = joined.port;
  check(validPort(remotePort) && remote?.x25519PublicKey && remote.ed25519PublicKey, "invalid peer");
  const source = await openHub();
  const devices = [role!, other].map((id) => {
    const k = id === role ? keys : remote;
    return {
      id, name: id, kind: "reverse-ws", rootDir: "", pairedAt: 1, standby: true, syncToken: syncTokenFor(id),
      envToken: randomUUID(), clientToken: randomUUID(), identityPublicKey: k.ed25519PublicKey, standbyPublicKey: k.x25519PublicKey,
      info: { platform: "desktop", hostname: id, arch: "arm64", release: "test", cpu: "", memoryBytes: 0, ips: [] },
    };
  });
  writeFileSync(join(stateDir, "devices.json"), JSON.stringify({
    version: 1, hubId, enabled: true, localNodeId: role, primaryNodeId: role,
    preferredPrimaryNodeId: role, clusterEpoch: 1, identityPublicKey: keys.ed25519PublicKey, devices,
  }), { mode: 0o600 });
  const rec = await source.mainCheckins.create({
    domain: "general", enabled: false, topicId: "root", boundConversationId: Number(source.rootConversation.id),
    title: "Scheduled sample", instruction: "Check the synthetic record.", schedule: { kind: "interval", everySeconds: 1800 },
  });
  await addHistory(source, ["Travel choice clearedfixture"]);
  first = await startSync(1).flushNow();
  return { generation: first.generation, id: rec.id, publicKeys: publicKeys() };
}

const publicKeys = (): PublicKeys => ({ ed25519PublicKey: keys.ed25519PublicKey, x25519PublicKey: keys.x25519PublicKey });
const record = async () => (await hub!.harness.snapshot(KuloMainCheckinsDoc, BG))?.checkins[plan.id];
const deliveries = async () => (await hub!.rootConversation.entries({}, 100, undefined, BG)).items
  .filter(CoordinatorEventEntry.is).filter((entry) => entry.data?.checkinId === plan.id);
async function checkBarrier(source: KuloHub) {
  source.beginHandoverBarrier(null);
  const denied = await source.mainCheckins.pause(plan.id).then(() => false, (e) => e instanceof Error && e.message.includes("active primary"));
  check(denied && source.isHandoverBarrierActive, "write barrier");
}

async function prepare(id: string) {
  const source = hub!;
  await source.memoryRuntime.builtinMemory.clearAll({ confirm: true, expectedEpoch: 0, operationId: "handover-clear" });
  await addHistory(source, ["Travel choice forgottenfixture", "Travel choice allowedfixture"]);
  await source.personality.addForgottenTerm("forgottenfixture");
  await checkRevocation(source);
  // Keep the real 30-minute interval. Seed only the first due time and let normal reconciliation create the task.
  const due = Date.now() + 2500;
  plan = await source.harness.commit(async (tx) => {
    const doc = await tx.doc(KuloMainCheckinsDoc), r = doc.checkins[id]!;
    check(r && !r.enabled && !r.activeTaskId, "initial plan");
    r.enabled = true; r.nextRunAt = due; doc.revision++;
    return { id, due, occurrence: buildMainCheckinOccurrenceKey({
      checkinId: id, planVersion: r.version, scheduledAtMs: due, boundConversationId: r.boundConversationId,
    }) };
  }, BG);
  await source.mainCheckins.reconcile();
  source.harness.resume();
  await until(async () => {
    const taskId = (await record())?.activeTaskId;
    return Boolean(taskId && (await source.harness.getTask(taskId as TaskId, BG))?.state.status === "sleeping");
  }, "sleeping task");
  await checkBarrier(source);
  last = await service!.flushNow();
  check(Date.now() < due && last.generation > first.generation, "deadline before cutover");
  dropNextPage = true;
  return { plan, generation: last.generation };
}

async function stopOriginal() {
  await delay(Math.max(0, plan.due + 150 - Date.now()));
  check(disconnected && !replayNext && hub?.isHandoverBarrierActive, "fault sequence");
  check(modelCalls === 0 && !(await record())?.lastDeliveredOccurrenceKey && !(await deliveries()).length, "old primary ran");
  await closePrimary();
  check(modelCalls === 0, "late delivery during close");
  log("stopped", { epoch: 1, calls: modelCalls, generation: last.generation });
  return { stopped: true, generation: last.generation };
}

async function assertSingleDelivery(calls: number) {
  await checkRevocation(hub!);
  const rec = await record(), events = await deliveries();
  check(rec?.lastDeliveredOccurrenceKey === plan.occurrence && rec.lastOutcome === "completed", "occurrence receipt");
  check((rec.nextRunAt ?? 0) > plan.due && rec.enabled && events.length === 1, "delivery count");
  check(events[0]!.data?.wakeId === "checkin:" + plan.occurrence && modelCalls === calls, "model execution count");
}

async function control(action: string, body: Record<string, unknown>) {
  check(role === "primary", "wrong controller");
  phase = action;
  switch (action) {
    case "join": return seedPrimary(body as unknown as Join);
    case "prepare": return prepare(String(body.id));
    case "replay": replayNext = true; return {};
    case "stop": return stopOriginal();
    case "reverse": {
      check(!hub && !service, "old primary still live");
      const replica = await startReplica(2).syncForHandover(Number(body.generation));
      return { generation: replica.generation };
    }
    case "return": {
      check(body.stopped === true, "replacement still live");
      const restored = await promote(3, Number(body.generation));
      await restored.mainCheckins.reconcile();
      await restored.mainCheckins.reconcile();
      await delay(200);
      await assertSingleDelivery(0);
      await closePrimary();
      log("passed", { epoch: 3, calls: modelCalls, deliveries: 1 });
      return { epoch: 3, deliveries: 1 };
    }
    default: throw new CheckFailed("unknown control");
  }
}

async function syncRequest(url: URL, nonce: string, body: string, res: ServerResponse) {
  check(service, "sync on inactive node");
  const q = url.searchParams, gen = Number(q.get("generation"));
  switch (url.pathname) {
    case "/api/cluster/sync/manifest":
      if (!replayNext) return service.serveManifest(other, nonce);
      // Re-sign the *older* manifest against the current nonce. The rollback check must reject its generation.
      replayNext = false;
      return encryptClusterEnvelope({
        plaintext: Buffer.from(JSON.stringify(first)), hubId, epoch: 1, generation: first.generation, senderNodeId: role!,
        targetNodeId: other, requestNonce: nonce, resourceId: manifestEnvelopeResource(first),
        recipientX25519PublicKey: remote.x25519PublicKey, senderEd25519PrivateDerB64: keys.ed25519PrivateDerB64,
      });
    case "/api/cluster/sync/sqlite-pages":
      if (dropNextPage) {
        dropNextPage = false; disconnected = true; res.destroy(); return;
      }
      return service.serveSqlitePages(other, nonce, JSON.parse(body));
    case "/api/cluster/sync/file": return service.serveFile(other, nonce, {
      generation: gen, relPath: q.get("path") ?? "", offset: Number(q.get("offset")),
      length: q.has("length") ? Number(q.get("length")) : undefined,
    });
    case "/api/cluster/sync/vault": return service.serveVault(other, nonce, gen);
    default: throw new CheckFailed("unknown sync request");
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const pathWithQuery = req.url!, method = req.method!, chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    if ((bytes += chunk.length) > 128 * 1024) { res.writeHead(413).end(); return; }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  const auth = guard.verifyAndConsume({
    method, pathWithQuery, body, headerValue: req.headers[CLUSTER_AUTH_HEADER] as string,
    resolveSecret: (id) => id !== other ? undefined : pathWithQuery.startsWith("/api/cluster/sync/") ? syncTokenFor(id) : secret,
  });
  if (!auth.ok) { res.writeHead(401).end(); return; }
  const url = new URL(pathWithQuery, "http://127.0.0.1");
  const action = url.pathname.startsWith("/control/") ? url.pathname.slice(9) : undefined;
  const value = action ? await control(action, JSON.parse(body)) : await syncRequest(url, auth.nonce, body, res);
  if (res.destroyed) return;
  const reply = JSON.stringify(value);
  if (action) {
    res.setHeader(CLUSTER_AUTH_HEADER, createClusterAuthHeader({
      secret, nodeId: role!, method: "REPLY", pathWithQuery: pathWithQuery + "#" + auth.nonce, body: reply,
    }).header);
  }
  res.setHeader("content-type", "application/json");
  res.end(reply, () => { if (action === "return") passed.resolve(); });
}

async function post<T>(action: string, data: object = {}): Promise<T> {
  phase = action;
  const pathWithQuery = "/control/" + action, body = JSON.stringify(data);
  const { header, nonce } = createClusterAuthHeader({ method: "POST", nodeId: role!, pathWithQuery, body, secret });
  const res = await fetch(origin() + pathWithQuery, {
    method: "POST", headers: { [CLUSTER_AUTH_HEADER]: header }, body, redirect: "error", signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  check(res.ok && guard.verifyAndConsume({
    method: "REPLY", pathWithQuery: pathWithQuery + "#" + nonce, body: text,
    headerValue: res.headers.get(CLUSTER_AUTH_HEADER) ?? undefined, resolveSecret: (id) => id === other ? secret : undefined,
  }).ok, "control reply");
  return JSON.parse(text);
}

async function runStandby(port: number) {
  const joined = await post<{ generation: number; id: string; publicKeys: PublicKeys }>("join", { port, publicKeys: publicKeys() });
  remote = joined.publicKeys;
  phase = "baseline";
  const repl = startReplica(1);
  const baseline = await repl.syncForHandover(joined.generation);
  const image = join(repl.replicaDir, "kulo.sqlite"), oldHash = sha256File(image).sha256;
  const next = await post<{ generation: number; plan: Plan }>("prepare", { id: joined.id });
  plan = next.plan;
  phase = "disconnect";
  check(await repl.triggerSync() === null && repl.status.state === "error", "expected connection loss");
  check(readReplicaState(repl.replicaDir)?.generation === baseline.generation && sha256File(image).sha256 === oldHash, "partial replica published");
  phase = "reconnect";
  const final = await repl.syncForHandover(next.generation);
  const currentHash = sha256File(image).sha256;
  check(currentHash !== oldHash && final.generation === next.generation, "new replica not published");
  await post("replay");
  check(await repl.triggerSync() === null && repl.status.error?.includes("回退到旧代次"), "old generation accepted");
  check(readReplicaState(repl.replicaDir)?.generation === final.generation && sha256File(image).sha256 === currentHash, "rollback changed replica");
  check(!existsSync(join(stateDir, "kulo.sqlite")) && !modelCalls, "premature primary");
  log("resynced", { interrupted: 1, staleRejected: 1, generation: final.generation });
  const stopped = await post<{ stopped: boolean; generation: number }>("stop");
  check(stopped.stopped && stopped.generation === next.generation, "stop not confirmed");
  phase = "takeover";
  const promoted = await promote(2, final.generation);
  await until(async () => (await record())?.lastOutcome === "completed" && modelCalls > 0 &&
    !(await promoted.inspectActiveWorkForHandover()).busy, "check-in did not finish");
  await assertSingleDelivery(1);
  await checkBarrier(promoted);
  const returned = await startSync(2).flushNow();
  const ack = await post<{ generation: number }>("reverse", { generation: returned.generation });
  check(ack.generation === returned.generation, "reverse replication");
  await closePrimary();
  check(modelCalls === 1, "duplicate at close");
  const result = await post<{ epoch: number; deliveries: number }>("return", { generation: ack.generation, stopped: true });
  check(result.epoch === 3 && result.deliveries === 1, "failback");
  log("passed", { epoch: 2, calls: modelCalls, deliveries: result.deliveries, generation: ack.generation });
}

const server = createServer((req, res) => {
  void handle(req, res).catch((e) => {
    res.writeHead(500).end();
    if (role === "primary") passed.reject(e); else fail(e);
  });
});
const timer = setTimeout(() => { fail(new CheckFailed("timeout")); process.exit(1); }, 120_000);
try {
  check((role === "primary" || role === "standby") && (validPort(localPort) || localPort === 0)
    && (role !== "standby" || validPort(remotePort)) && /^[0-9a-f]{64}$/i.test(secret), "arguments");
  keys = await ensureLocalClusterKeys({ ...paths, keyStore });
  server.listen(localPort, loopback);
  await once(server, "listening");
  const addr = server.address();
  check(addr && typeof addr === "object", "loopback listener");
  log("listening", { port: addr.port });
  if (role === "primary") await passed.promise;
  else await runStandby(addr.port);
} catch (e) { fail(e); }
finally {
  clearTimeout(timer);
  server.close();
  server.closeAllConnections();
  await peer?.stop();
  await closePrimary();
}
