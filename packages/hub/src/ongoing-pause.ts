import { defineTask, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { planError, planSources, planVersion, watchSources } from "./ongoing-plan.js";
import type { TaskRow } from "./ongoing-task-list.js";
import { KuloMainCheckinsDoc } from "./recurring-calendar.js";
import type { RecurringLarkAccount } from "./recurring-lark.js";
import type { RecurringHost } from "./recurring-plan.js";
import { KuloStateDoc } from "./state.js";

export type ResumeInput = { id: string; version: string; until: number; revision: number; scope: string };
export const pauseControl = (row: TaskRow) => row.checkin?.plan ?? row.watch?.plan ?? row.ticket?.schedule?.plan;

/** The version covers the source record. Also bind its current destination,
 * model revision and account selection, none of which a timer may change. */
export async function pauseScope(tx: Tx, row: TaskRow) {
  const { checkin, watch, ticket, view } = row;
  const st = await tx.doc(KuloStateDoc), doc = await tx.doc(AssistantDoc);
  const topic = st.topics?.[view.topicId ?? "root"];
  const cid = checkin?.boundConversationId ?? ticket?.originConversationId ?? topic?.conversationId;
  if (!cid || !topic || topic.conversationId !== cid || topic.deletedAt !== undefined || topic.archivedFromRoot ||
      topic.archived && !view.independent || st.conversationToTopic?.[String(cid)] !== topic.id) return;
  const sources = checkin ? planSources(checkin) : watch ? watchSources(watch) : [];
  const scope = planVersion([
    cid, topic.id, topic.assistantRevision, topic.collaboration, topic.projectId,
    sources.includes("lark") && doc.lark?.selectedProfiles,
    ticket?.projectId, ticket?.projectRevision, ticket?.connectionIds, ticket?.envId, ticket?.role, ticket?.modelOverride,
  ]);
  return { cid, scope };
}

interface Listener {
  resume(tx: Tx, input: ResumeInput, now: number, denied: boolean): Promise<boolean>;
  changed(): Promise<void>;
}

/** A short-lived wake in the existing durable queue. The original record
 * remains authoritative. Nothing is run directly by the timer. */
export class OngoingPauseTimer {
  listener?: Listener;
  constructor(private canRun: () => boolean, private connector: () => RecurringHost["lark"]) {}

  readonly task = defineTask<ResumeInput, { phase: "wait" }, null>({
    name: "kulo.ongoing_resume", version: 1, initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, rt, ctx) => {
        const { input } = task;
        let account: RecurringLarkAccount | undefined;
        let changed = false;
        const commit = (denied?: boolean) => rt.commit(async tx => {
          const now = rt.now();
          if (now < input.until || !this.listener || !this.canRun()) return {
            status: "sleeping", until: now < input.until ? input.until : now + 30_000, checkpoint: task.state.checkpoint,
          };
          if (denied === undefined && input.id.startsWith("checkin:")) {
            const r = (await tx.doc(KuloMainCheckinsDoc)).checkins[input.id.slice("checkin:".length)];
            if (r?.work?.account && r.plan?.pausedUntil === input.until && r.plan.revision === input.revision) {
              account = { ...r.work.account };
              return;
            }
          }
          changed = await this.listener.resume(tx, input, now, !!denied);
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
        try {
          await commit();
          if (account) {
            // Authentication may use the CLI. Check it outside the commit,
            // then re-check the exact plan version inside the transaction.
            const live = await this.connector()?.recurringAccount(account.profile);
            await commit(live?.fingerprint !== account.fingerprint);
          }
        }
        catch (err) {
          if (!(err instanceof KuloHttpError)) throw err;
          // A late grant failure rolls the whole resume back, including any
          // tentative source mutation. Clear just this exception, still paused.
          await commit(true);
        }
        if (changed) await this.listener?.changed();
      },
    },
    abort: async (_task, rt, ctx) => { await rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); },
  });

  async schedule(tx: Tx, row: TaskRow, until: number) {
    const control = pauseControl(row), dest = await pauseScope(tx, row);
    if (!dest || control?.pausedUntil !== until || row.view.status !== "paused" || !row.view.actions.includes("resume")) {
      throw planError("无法核对暂停期限或恢复条件，请检查计划及其原会话。");
    }
    const { id, version } = row.view;
    await tx.createTask(this.task, { id, version, until, revision: control.revision, scope: dest.scope }, {
      ownership: { kind: "conversation" }, conversationId: dest.cid as ConversationId, background: true,
    });
  }
}
