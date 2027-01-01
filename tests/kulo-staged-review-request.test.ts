import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { requestedReviewInTx, stagedReviewIntent } from "../packages/hub/src/staged-review.js";
import type { PendingActionConfirmation } from "../packages/hub/src/action-confirmations.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { collectContextTools, extractSystemText, createHubFixture, lastUserText, reportTurn, sendAndWait, toolResults, toolResultText, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

const request = "请在这个项目的隔离副本里修改 badge.js，让未读数超过 99 时显示 99+，其他情况不变。改好后给我看实际差异，并用确认卡片让我决定是否应用到原项目。";
const original = "export const badge = n => n;\n";
const revised = 'export const badge = n => n > 99 ? "99+" : n;\n';

function click(rec: PendingActionConfirmation, action: "confirm" | "cancel", commandId: string) {
  return { cardId: rec.cardId!, actionId: Object.entries(rec.actionMap).find(([, logical]) => logical === action)![0],
    revision: 1, values: {}, commandId };
}

async function complete(text = request, options: { inline?: boolean; projectTopic?: boolean; declineDuringRelay?: boolean } = {}) {
  const dir = useTempDir("staged-request-");
  const file = join(dir, "badge.js");
  writeFile(file, original);
  let dispatched = false, declined = false;
  let calls = 0;
  const applyResults: string[] = [];
  const fx = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {}, inlineDispatchWaitMs: options.inline ? 12_000 : 0 },
    worker(c) {
      const result = toolResults(c, "write").at(-1);
      if (result) return result.isError ? toolTurn("kulo_report", { state: "failed", summary: toolResultText(result) }) : reportTurn("修改完成");
      return toolTurn("write", { path: "badge.js", content: revised });
    },
    async orchestrator(c) {
      calls++;
      if (options.declineDuringRelay && !declined && lastUserText(c).includes("KULO_WORKER_RELAY")) {
        declined = true;
        const card = await waitFor(async () => (await hub.actionConfirmations.listPendingForConversation(Number(hub.rootConversation.id)))[0]);
        await hub.submitUiAction(click(card, "cancel", "decline-in-flight"));
        return toolTurn("kulo_status", {});
      }
      const result = toolResults(c, "kulo_apply_staged_changes")[0];
      if (result) applyResults.push(toolResultText(result));
      else if (dispatched && /申请|查看进度/u.test(lastUserText(c))) {
        return toolTurn("kulo_apply_staged_changes", { command_id: `model-${calls}`, ticket_id: "T-0001", ask_user: true });
      }
      if (dispatched) return "请查看差异";
      dispatched = true;
      return toolTurn("kulo_dispatch", { command_id: "dispatch", title: "调整角标", goal: "调整角标", scope: "badge.js",
        project_id: project.id, workspace_mode: "staged", inline_wait_ms: options.inline ? 12_000 : 0 });
    },
  });
  const { hub } = fx;
  const project = await hub.projects.create({ commandId: "project", name: "Demo", deviceId: "local", workspaceDir: dir });
  const topic = options.projectTopic ? await hub.createTopic("Unread", undefined, project.id) : undefined;
  await sendAndWait(hub, text, { topicId: topic?.id ?? "root", requestId: "edit-request" });
  const state = () => hub.harness.snapshot(KuloStateDoc, ctx);
  const ticket = await waitFor(async () => {
    const t = Object.values((await state())!.tickets)[0];
    return t?.finalRelay && !t.finalRelayPending && t;
  });
  await waitForTopicSettled(hub, topic?.id ?? "root");
  expect(ticket).toMatchObject({ status: "ready", executionRoute: { kind: "own" },
    memberExecution: { memberId: "kulo", sourceEntryId: expect.any(Number) },
    workspaceStaging: { stagedDiff: { hasChanges: true, digest: expect.stringMatching(/^[a-f0-9]{64}$/) } } });
  const cid = topic?.conversationId ?? Number(hub.rootConversation.id);
  const pending = () => hub.actionConfirmations.listPendingForConversation(cid);
  const read = () => readFileSync(file, "utf8");
  const modelRequest = (conversationId = cid, paths?: string[]) => hub._rt.stagedApply.applyStagedChangesFromTool(
    { ticketId: ticket.id, commandId: "automatic", askUser: true, paths }, { conversationId, callId: "repeat" }, ctx);
  const board = async () => (await hub.getBoardSnapshot(ctx)).tickets.find(t => t.id === ticket.id);
  return { fx, hub, cid, pending, ticket, read, state, modelRequest, board, calls: () => calls, applyResults };
}

describe("staged review requested in the original conversation", () => {
  it("leaves diff delivery to the Hub and keeps explicit attachments available", async () => {
    for (const [text, file] of [[request, false], [request + "另请把测试报告作为附件发给我。", true]] as const) {
      const { fx } = await complete(text);
      const worker = fx.scripted!.calls.find(c => c.role === "worker")!.ctx;
      const relay = fx.scripted!.calls.find(c => c.role === "orchestrator" && lastUserText(c.ctx).includes("KULO_WORKER_RELAY"))!;
      const names = collectContextTools(relay.ctx);
      expect(names.has("kulo_inspect_staged_diff") && names.has("kulo_apply_staged_changes")).toBe(true);
      expect(collectContextTools(worker).has("kulo_publish_asset")).toBe(file);
      expect(extractSystemText(worker).includes("用户要求在聊天中收到附件")).toBe(file);
      if (!file) expect(extractSystemText(worker)).toContain("系统会生成实际差异");
    }
  });

  it("does not let the same model turn restart a declined draft", async () => {
    const { hub, cid, pending, ticket, state, read } = await complete();
    const first = (await pending())[0]!;
    await hub.submitUiAction(click(first, "cancel", "hold"));
    await expect(hub.steerTicket({ commandId: "late-steer", ticketId: ticket.id, text: "补充验证",
      originConversationId: cid })).rejects.toMatchObject({ code: "staged_review_declined" });
    const live = (await state())!.tickets[ticket.id]!;
    expect(live.runEpoch).toBe(ticket.runEpoch);
    expect(live.stagedReview?.declinedAt).toBeDefined();
    expect(read()).toBe(original);
    expect(await pending()).toHaveLength(0);

    await sendAndWait(hub, "请继续调整这个草稿，补充验证。", { requestId: "user-revision" });
    await hub.steerTicket({ commandId: "fresh-steer", ticketId: ticket.id, text: "补充验证", originConversationId: cid });
    await waitFor(async () => (await state())!.tickets[ticket.id]!.runEpoch > ticket.runEpoch);
    expect(read()).toBe(original);
  });

  it("ends stale investigation on a declined single relay and restores normal tools for the next user", async () => {
    const { fx, hub, read, board } = await complete(request, { declineDuringRelay: true });
    expect(await board()).toMatchObject({ stagedDraft: true });
    // The scripted provider classifies requests without tools as ambient.
    const settled = fx.scripted!.calls.find(c => c.ctx.messages.some(m =>
      m.role === "system" && m.sections?.kulo_staged_decision));
    expect(settled).toBeDefined();
    expect(collectContextTools(settled!.ctx).size).toBe(0);
    expect(extractSystemText(settled!.ctx)).toContain("已拒绝");
    expect(read()).toBe(original);
    await sendAndWait(hub, "再帮我看看目录里的文档。");
    const next = fx.scripted!.calls.filter(c => c.role === "orchestrator").at(-1)!.ctx;
    expect(lastUserText(next)).toContain("目录里的文档");
    expect(collectContextTools(next).has("read")).toBe(true);
  });

  it("presents the exact ready diff without waiting for another model tool call", async () => {
    const { hub, pending, cid, ticket, read } = await complete(request, { projectTopic: true });
    expect(cid).not.toBe(Number(hub.rootConversation.id));
    expect(await hub.uiCards.snapshot(Number(hub.rootConversation.id))).toHaveLength(0);
    expect(read()).toBe(original);
    expect(await pending()).toMatchObject([{ kind: "staged_apply", status: "pending", cardId: expect.any(String),
      payload: { ticketId: ticket.id, runEpoch: ticket.runEpoch, expectedDigest: ticket.workspaceStaging!.stagedDiff!.digest, allowConflicts: false } }]);
  });

  it("closes the request on refusal, preserves the reviewable draft and requires a fresh user request", async () => {
    const { hub, cid, ticket, pending, read, state, modelRequest, board, calls, applyResults } = await complete();
    const first = (await pending())[0]!;
    expect(await hub.uiCards.get(first.cardId!)).toMatchObject({ title: "确认应用修改", ticketId: ticket.id, originConversationId: cid });
    await Promise.all([modelRequest(), modelRequest(), hub._rt.stagedApply.requestUserReviewIfNeeded(ticket.id, ticket.finalRelay!.key)]);
    expect(await hub.uiCards.snapshot(cid)).toHaveLength(1);
    await expect(modelRequest(cid + 1)).rejects.toMatchObject({ code: "ticket_scope_denied" });
    const count = calls();
    const refusal = click(first, "cancel", "no");
    expect((await hub.submitUiAction(refusal)).card).toMatchObject({ status: "cancelled", resultSummary: "未应用，已保留草稿" });
    expect((await hub.submitUiAction(refusal)).deduplicated).toBe(true);
    expect(await hub.actionConfirmations.getById(first.id)).toMatchObject({ status: "denied", executed: true });
    expect(await board()).toMatchObject({ stagedDraft: true, handoff: { stage: "staged", stagedDraft: true, actions: expect.arrayContaining(["diff", "discard"]) } });
    expect((await board())?.pendingWorkspaceApply).toBeUndefined();
    expect((await state())?.slots.writeHolders).toContain(ticket.id);
    expect((await hub.inspectStagedDiff(ticket.id)).diff).toContain(revised.trim());
    expect(read()).toBe(original);
    expect(await modelRequest()).toMatchObject({ status: "staged_review_closed" });
    expect(await modelRequest(cid, ["badge.js"])).toMatchObject({ status: "staged_review_closed" });
    await hub._rt.stagedApply.requestUserReviewIfNeeded(ticket.id, ticket.finalRelay!.key);
    expect(calls()).toBe(count);
    expect(await pending()).toHaveLength(0);
    await sendAndWait(hub, "查看进度");
    expect(applyResults.at(-1)).toContain("staged_review_closed");
    expect(await pending()).toHaveLength(0);
    await sendAndWait(hub, "请重新申请应用这次修改，再给我一张确认卡。");
    expect(applyResults.at(-1)).toContain("awaiting_user_confirmation");
    const next = await pending();
    expect(next).toHaveLength(1);
    expect(next[0]!.cardId).not.toBe(first.cardId);
    expect(next[0]!.id).not.toBe(first.id);
    expect((await board())?.pendingWorkspaceApply).toBe(true);
    expect((await board())?.stagedDraft).toBeUndefined();
    await expect(hub.submitUiAction(click(first, "confirm", "old-approval"))).rejects.toMatchObject({ code: "ui_revision_conflict" });
    expect(read()).toBe(original);
    await hub.submitUiAction(click(next[0]!, "confirm", "fresh-approval"));
    expect(read()).toBe(revised);
  });

  it("applies a version only once even if a decision is replayed", async () => {
    const { hub, read, pending } = await complete(request, { inline: true });
    const apply = vi.spyOn(hub.envManager, "applyStagedWorkspaceChanges");
    const rec = (await pending())[0]!;
    const approval = click(rec, "confirm", "approve");
    const receipts = await Promise.all([hub.submitUiAction(approval), hub.submitUiAction(approval)]);
    expect(receipts.filter(r => r.deduplicated)).toHaveLength(1);
    await expect(hub.submitUiAction({ ...approval, commandId: "another" })).rejects.toMatchObject({ code: "ui_revision_conflict" });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(read()).toBe(revised);
    expect(await pending()).toHaveLength(0);
  });

  it("keeps refusal and the draft across a Hub restart and releases it only on explicit discard", async () => {
    const { fx, hub, pending, ticket, cid, read } = await complete();
    const rec = (await pending())[0]!;
    await hub.submitUiAction(click(rec, "cancel", "no"));
    const { stateDir, identityDir, localEnvRoot } = fx;
    await fx.close();
    const { hub: reopened } = await createHubFixture({ enableLocalEnv: true, orchestrator: "已收到",
      config: { stateDir, identityDir, localEnvRoot, roles: {}, externalClients: {} } });
    const service = reopened._rt.stagedApply;
    await service.requestUserReviewIfNeeded(ticket.id, ticket.finalRelay!.key);
    expect(await service.applyStagedChangesFromTool({ ticketId: ticket.id, commandId: "retry" },
      { conversationId: cid, callId: "retry" })).toMatchObject({ status: "staged_review_closed" });
    expect(await reopened.actionConfirmations.listPendingForConversation(cid)).toHaveLength(0);
    expect((await reopened.getBoardSnapshot()).tickets[0]).toMatchObject({ stagedDraft: true });
    expect((await reopened.inspectStagedDiff(ticket.id)).diff).toContain(revised.trim());
    await expect(reopened.closeTicket({ ticketId: ticket.id, commandId: "model", originConversationId: cid,
      kind: "obsolete", reason: "清理" })).rejects.toMatchObject({ code: "staged_confirmation_required" });
    await reopened.closeTicket({ ticketId: ticket.id, commandId: "discard", kind: "obsolete", reason: "放弃草稿" });
    const after = await reopened.harness.snapshot(KuloStateDoc, ctx);
    expect(after?.tickets[ticket.id]?.status).toBe("closed");
    expect(after?.slots.writeHolders ?? []).not.toContain(ticket.id);
    expect(read()).toBe(original);
  });

  it("retires an outstanding request when the user applies the exact version from the detail view", async () => {
    const { hub, pending, ticket, read } = await complete();
    const rec = (await pending())[0]!;
    await hub.applyStagedChanges({ ticketId: ticket.id, commandId: "review", expectedRunEpoch: ticket.runEpoch,
      expectedDigest: ticket.workspaceStaging!.stagedDiff!.digest });
    expect(await pending()).toHaveLength(0);
    expect((await hub.uiCards.get(rec.cardId!))?.status).toBe("submitted");
    await expect(hub.submitUiAction(click(rec, "confirm", "old"))).rejects.toMatchObject({ code: "ui_revision_conflict" });
    expect(read()).toBe(revised);
  });

  it("does not offer a failed, superseded, read-only or uncommitted result for review", async () => {
    const { hub, pending, ticket, read } = await complete();
    const rec = (await pending())[0]!;
    const evaluate = (patch: Partial<typeof ticket>, key = ticket.finalRelay!.key) =>
      hub.harness.commit(tx => requestedReviewInTx(tx, { ...ticket, stagedReview: undefined, ...patch }, key), ctx);
    expect(await evaluate({})).toBe(true);
    expect(await evaluate({ status: "failed" })).toBe(false);
    expect(await evaluate({ latestReport: { state: "blocked", summary: "失败", at: 1 } })).toBe(false);
    expect(await evaluate({ readOnly: true })).toBe(false);
    expect(await evaluate({ cleanupPending: true })).toBe(false);
    expect(await evaluate({}, "other-run")).toBe(false);
    await hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).tickets[ticket.id]!.runEpoch++; }, ctx);
    await expect(hub.submitUiAction(click(rec, "confirm", "old"))).rejects.toMatchObject({ code: "staged_review_changed" });
    expect(read()).toBe(original);
  });

  it("refuses a revoked project even if a ready card was already visible", async () => {
    const { hub, pending, read, ticket } = await complete();
    const approval = click((await pending())[0]!, "confirm", "approve");
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).needsAuthorization[ticket.projectId!] = true; }, ctx);
    await expect(hub.submitUiAction(approval)).rejects.toMatchObject({ code: "ticket_scope_denied" });
    expect(read()).toBe(original);
  });

  it("cannot reuse a prior approval after the diff changes, even after restoring the old bytes", async () => {
    const { hub, pending, ticket, read, modelRequest } = await complete();
    const rec = (await pending())[0]!;
    const file = join(ticket.workspaceStaging!.stagedCwd!, "badge.js");
    writeFile(file, "unexpected\n");
    await hub.submitUiAction(click(rec, "confirm", "confirm-old"));
    expect((await hub.actionConfirmations.getById(rec.id))?.effect).toBe("unknown");
    expect(read()).toBe(original);
    writeFile(file, revised);
    expect(await modelRequest()).toMatchObject({ status: "staged_review_closed" });
    expect(read()).toBe(original);
    expect(await pending()).toHaveLength(0);
  });

  it("pins a new request to the current contents, even if the old reported digest is still cached", async () => {
    const { hub, pending, ticket, read } = await complete();
    const first = (await pending())[0]!;
    await hub.submitUiAction(click(first, "cancel", "no"));
    writeFile(join(ticket.workspaceStaging!.stagedCwd!, "badge.js"), revised + "\n");
    const current = await hub.inspectStagedDiff(ticket.id);
    expect(current.digest).not.toEqual(ticket.workspaceStaging!.stagedDiff!.digest);
    await sendAndWait(hub, "请重新申请应用这次修改。");
    expect(await pending()).toMatchObject([{ payload: { expectedDigest: current.digest } }]);
    expect(read()).toBe(original);
  });

  it("leaves a preview awaiting further directions alone, including model attempts", async () => {
    const { pending, read, modelRequest } = await complete("请在隔离副本修改角标，给我看实际差异，等我通知再用确认卡让我决定是否应用。");
    expect(await pending()).toHaveLength(0);
    expect(await modelRequest()).toMatchObject({ status: "staged_review_closed" });
    expect(read()).toBe(original);
  });

  it.each([
    "只讨论方案。修改完成后用确认卡让我决定是否应用到原项目。",
    "请在隔离副本改好，只看差异，不要用确认卡让我决定是否合并。",
    "请先修改，等我的指示再发应用确认卡。",
    "同事建议用确认卡让我决定是否应用，我不同意。",
    "转述一下「用确认卡决定是否应用」的意思。",
    "只给我预览，不要合并。",
    "请修好后交差异。",
    "请设计一个应用商店的确认卡片组件。",
  ])("does not interpret %s as a request to apply", text => {
    expect(stagedReviewIntent(text)).not.toBe("ask");
  });

  it.each([
    "完成后请用一张确认卡让我决定是否应用到原件。",
    "不要直接应用。请把合并确认卡发给我，让我决定。",
    "Show me a confirmation card before applying the staged changes.",
  ])("recognizes a request to review %s", text => {
    expect(stagedReviewIntent(text)).toBe("ask");
  });

  it.each(["不要再申请应用草稿。", "我再想想是否应用，先保留草稿。", "别再申请应用。", "能否解释一下重新申请的条件？"])(
    "does not renew a refused request for %s", text => {
      expect(["ask", "renew"]).not.toContain(stagedReviewIntent(text));
    });
});
