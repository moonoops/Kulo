import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { KULO_VERSION, isPeerConnectionEndpoint, isValidSpkiSha256 } from "@kulo/protocol";
import { HEX64_RE, ID_RE } from "./cluster-security.js";
import { getPeerConfigPath, readPeerConfig } from "./peer-config.js";
import { writePrivateJsonAtomic } from "./platform-fs.js";
import { type CandidateTask, type UpgradeTask, standbyRequest } from "./standby-exchange.js";
import { installStandbyRuntime } from "./standby-install.js";
import { StandbyService } from "./standby-service.js";

type Launch = UpgradeTask & { rollback?: boolean };
function launchOk(task: Launch) {
  return task?.version === KULO_VERSION && [task.hubId, task.deviceId, task.operationId, task.control]
    .every(s => typeof s === "string" && ID_RE.test(s)) &&
    /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(task.tunnel) && HEX64_RE.test(task.artifactSha256);
}

/** The SSH command is short. The target owns the download and monitors the durable Hub decision. */
export async function runStandbyBootstrap(task: Launch) {
  if (!launchOk(task)) throw new Error("升级参数无效。");
  const service = new StandbyService(task.operationId, task.deviceId, task.hubId);
  const old = readPeerConfig(getPeerConfigPath());
  if (!old || old.deviceId !== task.deviceId || (old.hubId ?? old.cluster?.hubId) !== task.hubId) throw new Error("配对已变更。");
  const request = (action: string, data?: Record<string, unknown>) => standbyRequest(task, old.clientToken, action, data);
  const candidate = path.join(service.root, "candidate.json");
  const rollback = async () => {
    await service.rollback();
    fs.rmSync(candidate, { force: true });
    await request("restored");
  };
  if (task.rollback) {
    if ((await request("status")).decision !== "rollback") throw new Error("未确认回退决定。");
    return rollback();
  }
  let failure = "supervision";
  const abort = new AbortController();
  let done = false;
  const monitor = async () => {
    const end = Date.now() + 38 * 60_000;
    while (!done && Date.now() < end) {
      await sleep(2_000, undefined, { signal: abort.signal });
      if (done || service.phase === "finalized" || service.phase === "rolled-back") break;
      const r = await request("status").catch(() => undefined);
      if (r?.decision === "rollback") { abort.abort(); return; }
      if (r?.decision === "commit") return;
    }
  };
  let monitorTask: Promise<void> | undefined;
  try {
    const cfg = await service.prepare();
    if (cfg.clientToken !== old.clientToken || cfg.envToken !== old.envToken) throw new Error("配对已变更。");
    failure = "install";
    if ((await request("downloading")).decision !== "pending") return await rollback();
    monitorTask = monitor().catch(e => { if (!abort.signal.aborted) throw e; });
    const installed = await installStandbyRuntime({
      version: task.version, expectedArchiveSha256: task.artifactSha256, installRoot: service.installRoot,
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30 * 60_000)]),
      onPhase: phase => {
        if (phase === "verifying") void request(phase).catch(() => { /* The following installed request requires a live Hub. */ });
      },
    });
    if (installed.artifactSha256 !== task.artifactSha256) throw new Error("目标版本不匹配。");
    failure = "route";
    const { decision, hubEndpoints, hubSpkiSHA256 } = await request("installed");
    if (decision !== "pending" || !hubEndpoints?.length || !hubEndpoints.every(isPeerConnectionEndpoint) ||
        !isValidSpkiSha256(hubSpkiSHA256)) throw new Error("没有可用直连地址。");
    abort.signal.throwIfAborted();
    writePrivateJsonAtomic(candidate, { ...task, old: cfg, hubEndpoints, hubSpkiSHA256 } satisfies CandidateTask);
    failure = "supervision";
    await service.start(installed.executable);
    // No rollback on a lost acknowledgement. Either side can reconcile the recorded decision.
    await monitorTask;
    if (abort.signal.aborted) await rollback();
  } catch (err) {
    const state = await request("failed", { failure }).catch(() => undefined);
    if (state?.decision === "rollback" || (!state && service.phase === "prepared")) await rollback();
    else if (!state) throw err;
  } finally {
    done = true;
    abort.abort();
    await monitorTask;
  }
}

if (process.send) {
  process.once("message", (input: Launch) => {
    if (!launchOk(input)) { process.disconnect?.(); return; }
    process.send?.("accepted", () => { if (process.connected) process.disconnect?.(); });
    void runStandbyBootstrap(input).catch(() => { process.exitCode = 1; });
  });
}
