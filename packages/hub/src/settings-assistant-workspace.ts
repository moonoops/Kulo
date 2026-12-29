import { randomUUID } from "node:crypto";
import type * as P from "@kulo/protocol";
import { clonePlain as cp } from "./provider-connections.js";
import { runWorkspaceAction, type ActionRuntime } from "./settings-assistant-actions.js";
import { checkReview, SETTINGS_APPROVAL_MS, settingsProposalId } from "./settings-assistant-approval.js";
import { commitSettingsDoc, makeSettingsActionView, mutateSettingsAction } from "./settings-client-context.js";
import type { StoredSettingsAction, WorkspaceUndoSupport } from "./settings-doc.js";

export interface WorkspaceProposal {
  commandId: string;
  operation: object;
  title: string;
  changes: string[];
  revision: number;
  run: (checkAuthority: () => void) => Promise<unknown>;
  undo?: WorkspaceUndoSupport;
}

const invalid = () => new Error("配置请求已失效，请回到原窗口重新发起。");
const ownerError = () => new Error("操作来自另一台浏览器，请在原窗口确认。");

// Keep executable callbacks and potentially sensitive setup drafts out of
// the transcript. A restored receipt cannot run a new or substituted draft.
export class PendingWorkspaceReviews {
  #pending = new Map<string, WorkspaceProposal & { expiresAt: number; context: P.SettingsAssistantContext }>();
  clear() { this.#pending.clear(); }
  revoke(clientId: string) {
    for (const [ref, review] of this.#pending) if (review.context.clientId === clientId) this.#pending.delete(ref);
  }

  async propose(rt: ActionRuntime, context: P.SettingsAssistantContext, input: WorkspaceProposal, redact: (text: string) => string) {
    const { clientId } = context;
    const principal = rt.principal(clientId);
    if (!principal || rt.closed()) throw invalid();
    const workspaceRef = randomUUID(), expiresAt = Date.now() + SETTINGS_APPROVAL_MS;
    const changes = input.changes.map(redact).flatMap(s => s.match(/[\s\S]{1,300}/g) ?? []);
    if (!changes.length || changes.join("\n").length > 16_000)
      throw new Error("无法完整展示配置，请拆成更小的修改或直接在设置页保存。");
    const view = makeSettingsActionView(input.commandId, input.title, changes, {
      requiresConfirmation: true, clientId, description: `当前 Hub · v${input.revision} · 15 分钟内确认有效`,
    });
    const saved = await commitSettingsDoc(rt.host.harness, async (s, tx) => {
      if (!s.conversationId || s.turnContext?.clientId !== clientId || s.turnContext.module !== context.module
        || rt.principal(clientId) !== principal) throw invalid();
      const id = await settingsProposalId(tx, s.conversationId, input.commandId, {
        workspace: input.operation, revision: input.revision, target: context.target, clientId,
      });
      const prior = s.actions.find(a => a.view.id === id);
      if (prior) {
        if (prior.view.clientId !== clientId || prior.review?.principal !== principal) throw ownerError();
        return { action: cp(prior.view), result: cp(prior.workspaceResult) };
      }
      s.actions.push({
        view, revision: input.revision, review: { conversationId: s.conversationId, principal, expiresAt, workspaceRef },
      });
      return { action: view };
    });
    for (const [ref, review] of this.#pending) if (review.expiresAt <= Date.now()) this.#pending.delete(ref);
    if (saved.action === view) {
      this.#pending.set(workspaceRef, { ...input, context, expiresAt });
      await rt.emit();
    }
    return { ...saved, requiresConfirmation: saved.action.status === "pending" };
  }

  async decide(rt: ActionRuntime, request: StoredSettingsAction, decision: P.SettingsAssistantDecision, clientId: string) {
    if (decision !== "reject" && decision !== "confirm") return;
    const h = rt.host.harness, id = request.view.id, ref = request.review!.workspaceRef!;
    const review = this.#pending.get(ref);
    if (request.view.clientId !== clientId || request.review!.principal !== rt.principal(clientId)) throw ownerError();
    if (decision === "reject") {
      await mutateSettingsAction(h, rt.emit, id, a => { if (a.view.status === "pending") a.view.status = "rejected"; });
      this.#pending.delete(ref);
      return;
    }
    if (!review || review.commandId !== id || review.expiresAt <= Date.now() || review.revision !== request.revision) throw invalid();
    const checkAuthority = () => {
      const cur = rt.client(clientId), orig = review.context;
      if (!cur || rt.closed() || rt.principal(clientId) !== request.review!.principal || this.#pending.get(ref) !== review
        || cur.module !== orig.module || cur.hasUnsavedChanges || cur.pageGeneration !== orig.pageGeneration
        || cur.target?.kind !== orig.target?.kind || cur.target?.id !== orig.target?.id) throw invalid();
    };
    await commitSettingsDoc(h, s => {
      const stored = s.actions.find(a => a.view.id === id);
      if (stored?.review?.workspaceRef !== ref || stored.view.status !== "pending" || s.turnContext?.clientId !== clientId) throw invalid();
      checkAuthority();
      checkReview(stored, s.conversationId, rt.principal(clientId));
      stored.view.status = "submitted";
      stored.view.requiresConfirmation = false;
      stored.workspaceRunPending = true;
    });
    try {
      await runWorkspaceAction(rt, clientId, id, review.title, review.changes, () => {
        checkAuthority();
        return review.run(checkAuthority);
      }, undefined, review.undo);
    } finally {
      this.#pending.delete(ref);
    }
  }
}
