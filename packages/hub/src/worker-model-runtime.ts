import type { Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import type { TicketRecord } from "@kulo/protocol";
import { assertExactWorkerAccess } from "./agent-routing.js";
import { matchesWorkerRelayRun, memberInputsCurrent } from "./scheduler-relay.js";
import { workspaceMemoryGrantCurrent } from "./workspace-memory-grant.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { KuloSettingsDoc } from "./settings.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { KuloStateDoc } from "./state.js";
import { assertExternalRunMatch, pathApiFor } from "./ticket-dispatch.js";
import { WorkerModelError } from "./worker-model.js";
import { isWorkerProjectGrantCurrent } from "./worker-project-scope.js";

type Ticket = Readonly<TicketRecord>;
type Device = Pick<EnvManager, "getEnvDescriptor">;

// A matching account and run are necessary but do not authorize a new root.
// Env creates only this task's copy in <task scratch>/staged.
export function assertWorkerStagedCwd(t: Ticket, cwd: string | undefined) {
  const e = t.externalExecution;
  if (cwd === undefined) return;
  const path = pathApiFor(t.scratchDir ?? "");
  if (!e || !t.projectId || !t.scratchDir || !["staged", "read_only"].includes(e.workspaceMode ?? "")
    || path.basename(t.scratchDir) !== t.id || !path.isAbsolute(cwd) || cwd !== path.join(t.scratchDir, "staged")
    || (e.stagedCwd && e.stagedCwd !== cwd)) {
    throw new WorkerModelError(409, "external_workspace_changed", "暂存目录与本次授权不符，请核对执行设备。");
  }
}

export async function checkWorkerModelInTx(tx: Pick<Tx, "doc">, envs: Device, t: Ticket, confirmed = false) {
  assertWorkerStagedCwd(t, t.externalExecution?.stagedCwd);
  if ((t.executionVersion !== undefined || t.memberExecution) && !memberTicketInScope(await tx.doc(KuloStateDoc), t)) {
    throw new WorkerModelError(409, "member_scope_changed", "原成员或目录授权已改变，不能继续工作。");
  }
  if (!await memberInputsCurrent(tx, t)) throw new WorkerModelError(409, "assignment_prerequisite", "上一步成果或授权已变化，请重新核对。");
  if (t.memberExecution?.memoryGrant && !workspaceMemoryGrantCurrent(await tx.doc(KuloStateDoc), t.memberExecution, await tx.doc(BuiltinMemoryDoc))) {
    throw new WorkerModelError(409, "member_memory_changed", "本次工作使用的偏好已修改或撤销，请按当前要求重新安排。");
  }
  if (t.executionVersion !== undefined || t.memberExecution || t.delegation || t.externalExecution?.modelRequirement !== undefined) {
    assertExactWorkerAccess(t, await tx.doc(KuloSettingsDoc), envs.getEnvDescriptor(t.envId), confirmed);
  }
}

// A native tool can arrive before the first scheduled status poll. Check the
// existing execution outside the write transaction. Never submit a new turn here.
export async function ensureConfirmedWorker(
  harness: Harness, envs: Pick<EnvManager, "getEnvDescriptor" | "requestExternalAgent">, t: Ticket, ctx: Context,
) {
  const e = t.externalExecution;
  assertWorkerStagedCwd(t, e?.stagedCwd);
  if (t.executionVersion !== undefined || t.memberExecution || t.delegation || e?.modelRequirement) {
    assertExactWorkerAccess(t, await harness.snapshot(KuloSettingsDoc, ctx), envs.getEnvDescriptor(t.envId));
  }
  const needWorkspace = e?.workspaceMode === "staged" && !e.stagedCwd;
  if (!e || (!needWorkspace && (!e.modelRequirement || e.confirmedModelId))) return;
  if (!e.runId || t.status !== "running" || t.waiting?.reason === "user" && !e.confirmedModelId) {
    throw new WorkerModelError(409, "external_model_inactive", "该型号的执行任务已暂停。");
  }
  const reply = await envs.requestExternalAgent(t.envId, { operation: "inspect", runId: e.runId, compact: true });
  const run = assertExternalRunMatch(reply, e.runId, t, t.runEpoch);
  await harness.commit(async (tx) => {
    const live = (await tx.doc(KuloStateDoc)).tickets[t.id];
    if (!live?.externalExecution || !matchesWorkerRelayRun(live, t) || live.status !== "running"
      || live.externalExecution.modelRequirement?.accountRef !== e.modelRequirement?.accountRef
      || live.externalExecution.workspaceMode !== e.workspaceMode || live.scratchDir !== t.scratchDir
      || !await isWorkerProjectGrantCurrent(tx, live)) {
      throw new WorkerModelError(409, "external_model_changed", "任务已变更，无法使用原客户端。");
    }
    await checkWorkerModelInTx(tx, envs, live);
    assertWorkerStagedCwd(live, run.stagedCwd);
    if (run.stagedCwd) live.externalExecution.stagedCwd = run.stagedCwd;
    if (e.modelRequirement) live.externalExecution.confirmedModelId = run.confirmedModelId;
  }, ctx);
}
