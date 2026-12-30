import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import * as E from "@kulo/env";
import { createStandbyHostBridge, resolveClusterPaths } from "@kulo/hub/cluster-lifecycle";
import * as P from "@kulo/protocol";
import type { HeadlessHostHandle } from "./headless-host.js";

type Request = (action: string, extra?: Record<string, unknown>) => Promise<E.StandbyReply>;
const refused = () => new Error("未确认备用主机交接，已停止本次接入。");

// Only the independent HTTPS connector may supply the new pairing. Never rely
// on an SSH port forward, a relay back through this host, or the old Env socket.
async function directHub(task: E.CandidateTask) {
  if (!P.isValidSpkiSha256(task.hubSpkiSHA256) || !Array.isArray(task.hubEndpoints)) throw refused();
  const endpoints = task.hubEndpoints.filter(e => P.isPeerConnectionEndpoint(e) &&
    e.origin.startsWith("https://") && e.route !== "relay" && e.route !== "p2p" && e.tlsPinned !== false);
  const { url } = await E.probeUrlsHappyEyeballs(endpoints.map(t => t.origin), async (origin, signal) => {
    const res = await E.pinnedFetch(new URL("/api/mobile/info", origin), {
      headers: { "x-kulo-hub-id": task.hubId }, redirect: "error", signal,
    }, { expectedSpkiSHA256: task.hubSpkiSHA256 });
    if (!res.ok || (await res.json() as { hubId: string }).hubId !== task.hubId) throw refused();
  }, { timeoutMs: 8_000 });
  return { origin: url, pin: task.hubSpkiSHA256 };
}

/** No WebSocket, local API or file access on this listener. It only answers a
 * Hub-authenticated, nonce-bound readiness challenge on the actual future port. */
export async function probeCandidate(
  task: Pick<E.CandidateTask, "deviceId" | "operationId" | "hubId" | "artifactSha256">,
  keys: Pick<E.StandbyProbe, "standbyPublicKey" | "identityPublicKey">, request: Request, checkService: () => Promise<void>,
) {
  const { probeKey, probeNonce, challenge, decision } = await request("issue");
  if (!probeKey || !probeNonce || !challenge || decision !== "pending") throw refused();
  let data: E.StandbyProbe | undefined;
  const server = http.createServer({ requestTimeout: 5_000, headersTimeout: 5_000, maxHeaderSize: 2048 }, (req, res) => {
    const nonce = req.headers["x-kulo-standby-challenge"];
    if (!data || req.method !== "GET" || req.url !== E.STANDBY_READY || typeof nonce !== "string" ||
        !/^[a-zA-Z0-9_-]{43}$/.test(nonce) ||
        !E.safeTokenEqual(req.headers["x-kulo-standby-proof"], E.standbyProof(probeKey, data, nonce, "challenge"))) {
      res.writeHead(404, { connection: "close" }).end();
      return;
    }
    res.writeHead(204, { "x-kulo-standby-proof": E.standbyProof(probeKey, data, nonce, "answer"), connection: "close" }).end();
  });
  server.maxConnections = 32;
  await E.listenServer(server, { host: "0.0.0.0", port: 0 });
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw refused();
    data = {
      operationId: task.operationId, deviceId: task.deviceId, hubId: task.hubId, artifactSha256: task.artifactSha256,
      ...keys, listenPort: addr.port, probeNonce,
    };
    const { ticket } = await request("ready", { ...data, proof: E.standbyProof(probeKey, data, challenge, "candidate") });
    if (!ticket) throw refused();
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      await checkService();
      const reply = await request("redeem", { ticket });
      if (reply.decision === "pending") { await sleep(1_500); continue; }
      const cfg = reply.config;
      if (reply.decision !== "granted" || !cfg?.standby?.enabled || cfg.standby.publicKey !== keys.standbyPublicKey ||
          cfg.standby.identityPublicKey !== keys.identityPublicKey || cfg.localPort !== data.listenPort ||
          cfg.deviceId !== task.deviceId || cfg.hubId !== task.hubId || cfg.cluster?.hubId !== task.hubId) throw refused();
      return cfg;
    }
    throw refused();
  } finally {
    const closed = E.closeServer(server);
    server.closeAllConnections();
    await closed;
  }
}

export async function startStandbyCandidate(
  file: string, dataDir: string | undefined, entryPath: string,
  start: (port: number) => Promise<HeadlessHostHandle>,
) {
  const task = E.readPrivateJson<E.CandidateTask>(file, { checkOwner: true });
  if (!task || task.version !== P.KULO_VERSION || task.old?.deviceId !== task.deviceId ||
      (task.old.hubId ?? task.old.cluster?.hubId) !== task.hubId || task.old.standby?.enabled) throw refused();
  const svc = new E.StandbyService(task.operationId, task.deviceId, task.hubId);
  if (file !== path.join(svc.root, "candidate.json") || dataDir !== svc.dataDir) throw refused();
  const paths = E.resolveKuloHostLayout(svc.dataDir);
  const commitFile = path.join(svc.root, "commit.json");
  const decided = E.readPrivateJson<{ operationId: string }>(commitFile, { checkOwner: true })?.operationId === task.operationId;
  const existing = E.readPeerConfig(paths.peerConfigPath);
  if (decided) {
    if (!existing?.standby?.enabled || existing.deviceId !== task.deviceId) throw refused();
    await svc.finalize();
    fs.rmSync(file, { force: true });
    return start(existing.localPort!);
  }
  let handle: HeadlessHostHandle | undefined;
  let failure = "route";
  try {
    let direct = await directHub(task);
    const request: Request = (action, args) => E.standbyRequest(task, task.old.clientToken, action, args, direct);
    failure = "supervision";
    await svc.check();
    const install = E.detectRuntimeInstallMode(pathToFileURL(entryPath).href);
    if (install.mode !== "headless-runtime" || !install.appRoot || install.installRoot !== svc.installRoot) throw refused();
    const receipt = await E.readRunningHeadlessReceipt({
      appRoot: install.appRoot, nodePath: process.execPath, entryPath, version: P.KULO_VERSION,
    });
    if (receipt?.archiveSha256 !== task.artifactSha256) throw refused();
    failure = "activation";
    let config = existing;
    if (!config) {
      const cluster = resolveClusterPaths(svc.dataDir, { peerConfigPath: paths.peerConfigPath });
      E.ensureHostRuntimeToken(paths);
      if (E.readOrCreateNodeIdentity(cluster.nodeIdentityPath, task.deviceId) !== task.deviceId) throw refused();
      const bridge = createStandbyHostBridge({ paths: cluster });
      const keys = await bridge.ensureSyncKeys();
      await bridge.ensureStandbyMobileIdentity?.(task.hubId);
      await bridge.close();
      const grant = await probeCandidate(task, keys, request, () => svc.check());
      if (grant.clientToken !== task.old.clientToken || grant.envToken === task.old.envToken) throw refused();
      config = { ...grant, hubUrl: direct.origin, hubSpkiSHA256: direct.pin, hubEndpoints: task.hubEndpoints, rootDir: task.old.rootDir };
      E.savePeerConfig(config, paths.peerConfigPath);
    } else {
      if (config.deviceId !== task.deviceId || config.hubId !== task.hubId || config.clientToken !== task.old.clientToken ||
          config.envToken === task.old.envToken || !config.standby?.enabled || !config.localPort) throw refused();
      const reply = await request("status");
      if (reply.decision !== "granted" && reply.decision !== "commit") throw refused();
    }
    await svc.retire();
    handle = await start(config.localPort!);
    if (handle.role !== "peer") throw refused();
    // Confirmation is idempotent. A lost response must never tear down a committed host.
    let retryMs = 1_000;
    for (;;) {
      const reply = await request("confirm").catch(() => undefined);
      if (reply?.decision === "rollback") throw refused();
      if (reply?.decision === "commit") break;
      // The Hub may have moved from LAN to Tailscale after committing. Keep the
      // registered service alive until we can read its decision over a pinned route.
      await sleep(retryMs);
      if (!reply) {
        direct = await directHub(task).catch(() => direct);
        retryMs = Math.min(30_000, retryMs * 2);
      } else retryMs = 1_000;
    }
    E.writePrivateJsonAtomic(commitFile, { operationId: task.operationId });
    await svc.finalize();
    fs.rmSync(file, { force: true });
    return handle;
  } catch (e) {
    if (!fs.existsSync(commitFile)) {
      await E.standbyRequest(task, task.old.clientToken, "failed", { failure }).catch(() => undefined);
    }
    await handle?.close();
    throw e;
  }
}
