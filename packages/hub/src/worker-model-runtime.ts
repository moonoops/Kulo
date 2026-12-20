import type { Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import type { TicketRecord } from "@kulo/protocol";
import { assertExactWorkerAccess } from "./agent-routing.js";
import { matchesWorkerRelayRun } from "./scheduler-relay.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloStateDoc } from "./state.js";
import { assertExternalRunMatch } from "./ticket-dispatch.js";
import { WorkerModelError } from "./worker-model.js";
import { isWorkerProjectGrantCurrent } from "./worker-project-scope.js";

type Ticket = Readonly<TicketRecord>;
type Device = Pick<EnvManager, "getEnvDescriptor">;

export async function checkWorkerModelInTx(tx: Pick<Tx, "doc">, envs: Device, t: Ticket, confirmed = false) {
  if (t.delegation || t.externalExecution?.modelRequirement !== undefined) {
    assertExactWorkerAccess(t, await tx.doc(KuloSettingsDoc), envs.getEnvDescriptor(t.envId), confirmed);
  }
}

// A native tool can arrive before the first scheduled status poll. Check the
// existing execution outside the write transaction. Never submit a new turn here.
export async function ensureConfirmedWorker(
  harness: Harness, envs: Pick<EnvManager, "getEnvDescriptor" | "requestExternalAgent">, t: Ticket, ctx: Context,
) {
  const e = t.externalExecution;
  if (!t.delegation && e?.modelRequirement === undefined) return;
  assertExactWorkerAccess(t, await harness.snapshot(KuloSettingsDoc, ctx), envs.getEnvDescriptor(t.envId));
  if (!e?.modelRequirement) return;
  if (!e.runId || t.status !== "running" || t.waiting?.reason === "user" && !e.confirmedModelId) {
    throw new WorkerModelError(409, "external_model_inactive", "该型号的执行任务已暂停。");
  }
  if (e.confirmedModelId) return;
  const reply = await envs.requestExternalAgent(t.envId, { operation: "inspect", runId: e.runId, compact: true });
  const run = assertExternalRunMatch(reply, e.runId, t, t.runEpoch);
  await harness.commit(async (tx) => {
    const live = (await tx.doc(KuloStateDoc)).tickets[t.id];
    if (!live?.externalExecution?.modelRequirement || !matchesWorkerRelayRun(live, t) || live.status !== "running"
      || live.externalExecution.modelRequirement.accountRef !== e.modelRequirement!.accountRef || !await isWorkerProjectGrantCurrent(tx, live)) {
      throw new WorkerModelError(409, "external_model_changed", "任务已变更，无法使用原客户端。");
    }
    await checkWorkerModelInTx(tx, envs, live);
    live.externalExecution.confirmedModelId = run.confirmedModelId;
  }, ctx);
}
