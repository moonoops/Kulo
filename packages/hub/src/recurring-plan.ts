import { defineDoc, type EntryId, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { ApprovedRecurringPlanSchema, type ApprovedRecurringPlan } from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { KuloUserEntry } from "./chat-submissions.js";
import type { LarkConnectorService } from "./connectors/lark-connector.js";
import { compact } from "./core/validation.js";
import { planError, planVersion } from "./ongoing-plan.js";
import type { RecurringLarkAccount } from "./recurring-lark.js";
import { KuloStateDoc } from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";

export type { ApprovedRecurringPlan };
export interface ApprovedBindings { grants: readonly string[]; account?: string; handoffGrant?: string }
export interface RecurringStepInput {
  requestId: string; version: number; runId: string; stepIndex: number;
  memberId: string; grant: string; instruction: string; material?: string; signal: AbortSignal; evolverId?: string;
}
export interface RecurringHandoff {
  material: string; restricted: boolean; cost?: number; assertCurrent(): Promise<void>;
}
export interface RecurringHost {
  /** Scope, executor and destination must all still match the approval. */
  grant(tx: Pick<Tx, "doc">, plan: ApprovedRecurringPlan, memberId: string): Promise<string | undefined>;
  handoffGrant?(tx: Pick<Tx, "doc">): Promise<string | undefined>;
  handoff?(input: RecurringStepInput): Promise<RecurringHandoff>;
  execute(input: RecurringStepInput & { assertSource?: () => Promise<void> }): Promise<{ deliverable: string; cost?: number }>;
  lark?: Pick<LarkConnectorService, "recurringAccount" | "recurringAccess">;
  onPublished?(topicId: string): void;
}

export interface ApprovedWork {
  request: ApprovedRecurringPlan;
  grants: string[];
  account?: RecurringLarkAccount; handoffGrant?: string;
  firstAt: number;
  through?: number;
  running?: string;
  resumeAt?: number;
  revoked?: boolean;
  latest?: string;
  completed?: boolean;
  uncertain?: string;
}
export interface RecurringStepReceipt {
  runId: string; index: number; memberId: string; grant: string;
  status: "started" | "ready" | "failed" | "skipped";
  startedAt: number; endedAt?: number; deliverable?: string; cost?: number; error?: string; restricted?: boolean;
}
export interface RecurringRun {
  id: string; checkinId: string; version: number; requestVersion: number;
  scheduledAt: number; originalAt: number; startedAt: number; endedAt?: number;
  status: "running" | "completed" | "failed" | "uncertain" | "stopped";
  source?: { since: number; until: number; count: number; revision: string; material?: string };
  steps: RecurringStepReceipt[];
  write?: {
    documentId: string; baseRevision: number; expected: string; startedAt: number;
    verifiedRevision?: number; verifiedAt?: number;
  };
  notificationEntryId?: number;
  error?: string;
}
export const KuloRecurringRunsDoc = defineDoc<{ runs: Record<string, RecurringRun> } & JsonObject>({
  kind: "kulo.recurring_runs", version: 1, scope: "session", initial: () => ({ runs: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
export const approvedCheckinId = (requestId: string) => "approved-" + planVersion(requestId);
export function parseApprovedRecurringPlan(raw: unknown): ApprovedRecurringPlan {
  const parsed = ApprovedRecurringPlanSchema.safeParse(raw);
  if (!parsed.success) throw planError("请检查原会话、执行步骤、时间和交付目标。");
  return cloneDurable(parsed.data);
}

export function selectedSteps(work: ApprovedWork, originalAt: number) {
  return work.request.steps.flatMap((step, index) => step.once && originalAt !== work.firstAt ? [] : [{ ...step, index }]);
}

export async function checkApprovedOrigin(tx: Tx, p: ApprovedRecurringPlan) {
  const st = await tx.doc(KuloStateDoc), topic = st.topics?.[p.topicId];
  if (!topic || topic.conversationId !== p.boundConversationId || topic.deletedAt !== undefined ||
      topic.archived || topic.archivedFromRoot || st.conversationToTopic?.[String(p.boundConversationId)] !== p.topicId) return;
  const entry = await tx.entry(p.sourceEntryId as EntryId);
  if (!entry || Number(entry.conversationId) !== p.boundConversationId || !KuloUserEntry.is(entry) ||
      entry.data.kuloContentVersion !== 1 || typeof entry.data.text !== "string") return;
  return topic;
}

export async function requireApproval(tx: Tx, host: RecurringHost | undefined, p: ApprovedRecurringPlan, now: number,
    current?: { work: ApprovedWork; originalAt: number }) {
  if (!host) throw planError("当前主机没有加载计划执行服务。");
  if (current?.work.revoked) throw planError("计划授权已失效，请重新确认。");
  if (p.expiresAt !== undefined && now >= p.expiresAt) throw planError("计划授权已过期，请重新确认。");
  const topic = await checkApprovedOrigin(tx, p);
  if (!topic) throw planError("原会话或原始请求已改变，不能继续执行。");
  if (p.source || p.target) {
    const cfg = (await tx.doc(AssistantDoc)).lark;
    const account = current?.work.account;
    if (!host.lark || !cfg?.enabled || current && !account ||
        account && cfg.selectedProfiles.length && !cfg.selectedProfiles.includes(account.profile)) {
      throw planError("飞书连接或账号授权已改变。");
    }
  }
  const grants: string[] = [];
  const scope = topic.collaboration;
  const steps = current ? selectedSteps(current.work, current.originalAt) : p.steps.map((step, index) => ({ ...step, index }));
  for (const { memberId, index, optional } of steps) {
    const allowed = !scope || scope.kind === "direct" || scope.members.includes(memberId);
    const grant = allowed && await host.grant(tx, p, memberId);
    if (!grant || current && current.work.grants[index] !== grant) {
      if (optional && current) continue;
      throw planError("执行成员、模型或操作授权已改变，请核对计划。");
    }
    grants[index] = grant;
  }
  return grants;
}

// History includes proof of the work performed, never raw drafts, model grants,
// connector account identities, group contents or the source user's words.
export function runEvidence(run: RecurringRun) {
  const { source, steps, write, ...summary } = run;
  return compact({
    ...summary,
    source: source && { since: source.since, until: source.until, count: source.count, revision: source.revision },
    steps: steps.map(({ grant: _grant, deliverable, ...step }) => compact({
      ...step, deliverableVersion: deliverable ? planVersion(deliverable) : undefined,
    })),
    write: write && compact({ startedAt: write.startedAt, baseRevision: write.baseRevision,
      verifiedRevision: write.verifiedRevision, verifiedAt: write.verifiedAt }),
  });
}
