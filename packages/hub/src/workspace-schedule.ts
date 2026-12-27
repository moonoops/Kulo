import type { Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { alarmSkipMessage, alarmSkipOutcome, isAlarmRequest } from "./schedule-quiet.js";
import type { KuloDurableState } from "./state.js";
import { memberInputsCurrent } from "./scheduler-relay.js";
import { KuloSettingsDoc } from "./settings.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { isWorkerProjectGrantCurrent } from "./worker-project-scope.js";
import { memberBindingBlock, memberGrantKey } from "./workspace-binding.js";
import { workspaceSelection } from "./workspace-executor.js";
import { workspaceMemoryGrantCurrent } from "./workspace-memory-grant.js";

export class ScheduledMemberChanged extends Error {}

/** Recheck before the wake, including offline/startup recovery. An alarm-only
 * occurrence may be skipped without cancelling its next recurring run. */
export async function skipScheduledAlarmInTx(tx: Pick<Tx, "doc">, t: TicketRecord, now: number, nextRun?: number) {
  const s = t.schedule;
  if (t.status !== "waiting" || !s?.reminder || s.nextRunAt == null || s.nextRunAt > now
    || s.plan?.pauseReason || s.plan?.cancelledAt || !isAlarmRequest(t.goal)) return false;
  const skip = alarmSkipOutcome((await tx.doc(AssistantDoc)).quietHours, s.nextRunAt, now);
  if (!skip) return false;
  const detail = alarmSkipMessage[skip];
  delete s.onceFor;
  delete t.wakePending;
  t.updatedAt = now;
  s.nextRunAt = nextRun ?? null;
  if (nextRun) {
    t.waiting = { reason: "time", since: now, until: nextRun, detail };
  } else {
    delete t.activeTaskId;
    s.plan = { ...s.plan, revision: (s.plan?.revision ?? 0) + 1, pauseReason: detail };
    t.waiting = { reason: "time", since: now, detail };
  }
  return true;
}

/** Completing an old run does not authorize another occurrence. Never guess
 * a member by role name, or reuse a changed account, project or preference. */
export async function checkScheduledMemberInTx(tx: Pick<Tx, "doc">, st: Readonly<KuloDurableState>, t: Readonly<TicketRecord>) {
  const m = t.memberExecution;
  if (!m) throw new ScheduledMemberChanged("旧计划尚未绑定成员，请重新选择执行者。");
  const cfg = await tx.doc(KuloSettingsDoc);
  const selected = workspaceSelection(st, cfg, m.memberId, t.originTopicId ? st.topics?.[t.originTopicId]?.collaboration : undefined);
  if (!selected || memberGrantKey(selected, cfg.externalClients, cfg.model) !== m.grantKey || memberBindingBlock(t, cfg.externalClients, cfg.model) ||
      !await isWorkerProjectGrantCurrent(tx, t) || !await memberInputsCurrent(tx, t) || (m.memoryGrant && !workspaceMemoryGrantCurrent(st, m, await tx.doc(BuiltinMemoryDoc)))) {
    throw new ScheduledMemberChanged("计划的成员、连接、目录或工作要求已经改变，请核对后重新安排。");
  }
}
