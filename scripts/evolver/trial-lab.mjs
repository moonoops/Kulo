// This listener runs from an independent checkout, never in the Hub or the VM.
// The Hub can request a trial or a separate, owner-reviewed development copy.
// It cannot choose a command, a host, a file grant or the owner authenticator.
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";
import { once } from "node:events";
import { openCandidatePermits, trialChannel, trialSocketPath } from "@kulo/recovery";
import { trialBuildInputs } from "../../packages/hub/dist/runtime-build-inputs.js";
import { collectSource } from "../../packages/hub/dist/customization-source.js";
import { recordTrial, serveCopy } from "./development-copy.mjs";
import { previewDeliverySource, runDeliverySource } from "./delivery-controller.mjs";

async function serve(channel, lab, ledger, epoch) {
  const { signal } = channel;
  let scope, checkingOwner = false;
  try {
    const request = await channel.read();
    const { proposal, cases, session, round } = request;
    if (![session, round].every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))) throw new Error();
    const identity = {
      trialId: randomUUID(), decisionId: randomUUID(), ownerId: lab.owner, sessionId: session,
      roundId: round, recoveryEpoch: epoch, expiresAt: Date.now() + 15 * 60_000,
    };
    if (request.action !== undefined) return serveCopy(channel, lab, ledger, request, identity);
    const current = () => ({ identity, proposal, cases, target: lab.target, allowed: lab.allowed });
    const review = previewDeliverySource(lab.base, current());
    scope = review.scope;
    signal.throwIfAborted();
    // Older Hubs validate the exact preview shape. A partial checkout can
    // run scoped tests even when it cannot identify a complete desktop build.
    const build = request.compareBuild === true
      ? await collectSource(lab.base).then(files => trialBuildInputs(files, review.edits)).catch(() => undefined) : undefined;
    signal.throwIfAborted();
    channel.send({ type: "review", id: identity.trialId, target: review.target, source: scope.sourceHash, expiresAt: scope.expiresAt, build });
    const answer = await channel.read();
    if (answer === "reject") { ledger.authority.decide(scope, "rejected"); return; }
    if (answer !== "authorize" || Date.now() >= scope.expiresAt) throw new Error();
    // A chat card alone cannot mint the independent operator's permit.
    checkingOwner = true;
    const approved = await lab.authorize(review, signal);
    checkingOwner = false;
    if (!approved) {
      ledger.authority.decide(scope, "rejected");
      channel.send({ status: "cancelled" });
      return;
    }
    signal.throwIfAborted();
    if (ledger.authority.decide(scope, "approved").status !== "approved") throw new Error();
    const result = await runDeliverySource({
      base: lab.base, executor: ledger.executor, dispatch: lab.dispatch, current, signal,
      async waitForCapacity() {
        channel.send("capacity");
        if (await channel.read() !== "ready") throw new Error();
      },
    });
    if (result.status === "completed") {
      const outcome = result.results ? { status: "checked", results: result.results }
        : { status: result.status, assessment: result.assessment };
      recordTrial(lab, current(), review, outcome);
      channel.send(outcome);
    } else channel.send({ status: result.receipt?.outcome === "unknown" ? "interrupted" : result.status,
      failedStep: result.failedStep });
  } catch {
    if (scope) ledger.authority.revoke(scope);
    if (!signal.aborted) channel.send({ status: checkingOwner ? "owner_unavailable" : scope ? "interrupted" : "preview_unavailable" });
  }
}

export async function openTrialLab(lab) {
  const file = trialSocketPath(lab.dataDir), epoch = randomUUID();
  if (process.platform === "win32" || Buffer.byteLength(file) >= 104 ||
      typeof lab.authorize !== "function" || typeof lab.dispatch !== "function") throw new Error("控制端配置不可用。");
  const ledger = openCandidatePermits(lab.ledgerDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const jobs = new Map();
  const server = createServer(socket => {
    const channel = trialChannel(socket);
    const job = serve(channel, lab, ledger, epoch)
      .catch(() => console.error("本次试验未能正常结束，请核对独立回执。"))
      .finally(() => { jobs.delete(channel); socket.end(); });
    jobs.set(channel, job);
  });
  server.listen(file);
  await once(server, "listening");
  chmodSync(file, 0o600);
  return async () => {
    server.close();
    for (const channel of jobs.keys()) channel.close();
    await Promise.all(jobs.values());
  };
}
