import type { Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { canonicalFingerprint as digest } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { userStoppedAssignment } from "./execution-wait-guard.js";
import { getMainBrainBinding } from "./main-brain-state.js";
import { authorityEpoch, contextAuthorityStampInTx } from "./native-memory-scope.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloStateDoc } from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";
import { memberBindingBlock, memberTicketGrantInScope, memberTicketInScope } from "./workspace-binding.js";
import { assertAssistantAllowed, assistantFromModel, memberAssistant, resolveConversationAssistant, withEffort } from "./topic-assistant.js";
import { executorGrantKey } from "./worker-model.js";

type ReadTx = Pick<Tx, "doc">;
type Ticket = Readonly<P.TicketRecord>;

function clientProof(c: P.ExternalClientConnection) {
  return digest([c.id, c.kind, c.envId, c.version, c.accountRef ?? c.verifiedAt, c.executable, c.agentRef, c.acpArgs]);
}
function sessionProof(b: P.MainBrainSessionBinding) {
  return digest([b.clientId, b.envId, b.sessionId]);
}
async function ownerKey(tx: ReadTx, t: Ticket) {
  const st = await tx.doc(KuloStateDoc);
  const topic = t.originTopicId ? st.topics?.[t.originTopicId] : undefined;
  return "delegation:" + digest({
    cid: t.originConversationId, topic: t.originTopicId, project: topic?.projectId ?? null, device: topic?.targetDeviceId,
    assistant: t.relayAssistant, owner: t.delegation?.owner,
  });
}

export async function captureDelegation(tx: ReadTx, t: P.TicketRecord, fingerprint: string, selected?: P.TopicAssistant, relayEffort?: P.ThinkingEffort, freshOwnerSession = false) {
  const [st, cfg] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc)]);
  const cid = t.originConversationId!;
  const current = await resolveConversationAssistant(tx, cid);
  const owner = selected ?? current;
  const a = assistantFromModel(relayEffort ? withEffort(owner, relayEffort) : owner, cfg.externalClients);
  const mb = a.mainBrain;
  assertAssistantAllowed(a, t.memberExecution?.authorId);
  if (selected && (!mb || mb.provider !== current.mainBrain?.provider || mb.modelId !== current.mainBrain.modelId
    || (current.mainBrain.clientId && mb.clientId !== current.mainBrain.clientId))) {
    throw new KuloHttpError(409, "topic_assistant_changed", "原话题的负责人已改变，无法继续派单。");
  }
  // The new ACP session is persisted only after this turn finishes. During
  // dispatch the last committed binding may still identify a retired session.
  const binding = selected?.mainBrain && freshOwnerSession ? undefined : await getMainBrainBinding(tx, cid, a);
  const clientId = mb?.clientId ?? binding?.clientId;
  const c = clientId && cfg.externalClients?.[clientId] || undefined;
  if (selected && mb?.clientId && (!c || !P.verifiedChatModel(c, mb))) {
    throw new KuloHttpError(409, "assistant_unverified", "负责人已失去访问权限，请重新连接。");
  }
  if (mb && !mb.clientId && c) mb.clientId = c.id;
  const ext = t.externalExecution;
  const executor = ext?.clientId ? cfg.externalClients?.[ext.clientId] : undefined;
  const prior = [...(t.supersedes ?? []), t.recovery?.rootTicketId, t.parentTicketId]
    .flatMap(id => id && st.tickets[id]?.originConversationId === cid ? [st.tickets[id]!.delegation] : [])
    .filter((d): d is P.TicketDelegation => !!d);
  const rootTicketId = prior[0]?.rootTicketId ?? t.recovery?.rootTicketId ?? t.id;
  const related = Object.values(st.tickets).filter(o => o.delegation?.rootTicketId === rootTicketId);
  const reworkCount = Math.max(0, ...prior.map(x => x.reworkCount), ...related.map(x => x.delegation!.reworkCount));
  // Only an explicitly enabled collaboration role can create children. An
  // ordinary ACP handoff cannot opt into that privilege in its tool arguments.
  const advanced = !t.memberExecution && !!ext?.allowSubagents && !selected && prior.every(d => d.mode === "advanced");
  if (ext) ext.allowSubagents = advanced;
  t.relayAssistant = cloneDurable(a);
  t.delegation = {
    authorityEpoch: authorityEpoch(await contextAuthorityStampInTx(tx, cid)),
    id: prior[0]?.id ?? digest([cid, t.commandId]), rootTicketId, fingerprint, reworkCount, mode: advanced ? "advanced" : "standard",
    owner: compact({
      provider: mb?.provider ?? a.defaultProvider ?? "", modelId: mb?.modelId ?? a.defaultModel,
      clientId, envId: c?.envId ?? binding?.envId, version: c?.version, accountRef: c?.accountRef,
      clientKey: c && clientProof(c), sessionKey: binding && sessionProof(binding),
    }),
    executor: compact({
      clientId: ext?.clientId, envId: t.envId, role: t.role, modelId: ext?.modelId ?? t.memberExecution?.assistant.defaultModel, accountRef: executor?.accountRef,
      bindingKey: executorGrantKey(t),
    }),
  };
  t.relayOwnerKey = await ownerKey(tx, t);
}

/** A changed model cannot claim an earlier result. A member's effort is
 * frozen for this request, independently of their next conversation. */
export async function currentDelegationOwner(tx: ReadTx, t: Ticket) {
  return checkedOwnerKey(tx, t, memberTicketInScope);
}

/** An earlier or user-stopped assignment is never eligible for routing, publication or
 * recovery. Check only whether the owner may retain what it already read. */
export async function priorAssignmentGrantCurrent(tx: ReadTx, owner: Ticket, t: Ticket): Promise<boolean> {
  const parent = owner.executionRoute, child = t.executionRoute;
  if (parent?.kind !== "own" || child?.kind !== "assignment" || child.parentId !== owner.id ||
      child.revision > parent.revision || !(child.inspected || child.accepted || child.history?.length)) return false;
  if (child.revision === parent.revision &&
      (owner.runEpoch !== child.parentEpoch || !userStoppedAssignment(await tx.doc(KuloStateDoc), t))) return false;
  return !!await checkedOwnerKey(tx, t, memberTicketGrantInScope);
}

async function checkedOwnerKey(tx: ReadTx, t: Ticket, inScope: typeof memberTicketInScope) {
  const a = t.relayAssistant, d = t.delegation, cid = t.originConversationId;
  if (!a || !d || !cid || await ownerKey(tx, t) !== t.relayOwnerKey || d.executor.bindingKey !== executorGrantKey(t)) return;
  const { owner, executor } = d;
  const cfg = await tx.doc(KuloSettingsDoc);
  if (executor.accountRef && (!executor.clientId || executor.accountRef !== cfg.externalClients?.[executor.clientId]?.accountRef)) return;
  if ((t.executionVersion !== undefined || t.memberExecution) && (!inScope(await tx.doc(KuloStateDoc), t) || memberBindingBlock(t, cfg.externalClients, cfg.model))) return;
  if (owner.sessionKey) {
    const binding = await getMainBrainBinding(tx, cid, a);
    if (!binding || sessionProof(binding) !== owner.sessionKey) return;
  }
  const mb = a.mainBrain;
  if (mb && !P.isKuloMainBrainProvider(mb.provider) && (!t.memberExecution || t.memberExecution.authorId === "kulo")) return;
  if (mb && owner.clientKey && owner.clientId) {
    const c = cfg.externalClients?.[owner.clientId];
    if (!c || !P.verifiedChatModel(c, mb) || clientProof(c) !== owner.clientKey) return;
  } else {
    const state = await tx.doc(KuloStateDoc);
    const scope = t.originTopicId && state.topics?.[t.originTopicId]?.collaboration;
    const current = t.memberExecution && scope ? memberAssistant(state, scope, t.memberExecution.authorId, cfg)
      : await resolveConversationAssistant(tx, cid);
    const reviewer = t.memberExecution ? withEffort(current, a.thinkingLevel) : current;
    if (digest(assistantFromModel(reviewer, cfg.externalClients)) !== digest(a)) return;
  }
  return t.relayOwnerKey;
}
