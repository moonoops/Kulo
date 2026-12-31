import { parseCustomizationRequest, type SourceProposal, type SourceTrialCases, type SourceCopyAction } from "@kulo/protocol";
import { CustomizationError } from "./customization-source.js";
import type { CustomizationCaller, KuloCustomizationService } from "./customization.js";

export interface CustomizationToolsHost {
  service: () => KuloCustomizationService | Promise<KuloCustomizationService>;
  caller: (api: { conversationId: unknown; callId: string }) => CustomizationCaller | Promise<CustomizationCaller>;
  sourceTrial?: (cid: number, source: number, assetId: string, cases: SourceTrialCases) => Promise<Record<string, unknown>>;
  sourceCopy?: (cid: number, source: number, id: string, action: SourceCopyAction) => Promise<Record<string, unknown>>;
  trialStatus?: (cid: number, id: string) => Promise<Record<string, unknown>>;
  publishProposal?: (api: { conversationId: unknown; callId: string }, caller: CustomizationCaller, proposal: SourceProposal) => Promise<string>;
  confirmReview?: (sessionId: string, api: { conversationId: unknown; callId: string }, caller: CustomizationCaller, service: KuloCustomizationService, withdrawalSource?: number) => Promise<Record<string, unknown> | undefined>;
}

function badCust(msg: string): never {
  throw new CustomizationError("invalid_customization_request", msg, 400);
}
export async function runCustomizationRequest(
  host: CustomizationToolsHost, api: { conversationId: unknown; callId: string }, args: Record<string, unknown>,
  userSource?: () => Promise<number | undefined>,
) {
  const { action, request } = args;
  if (typeof action !== "string" || (request !== undefined && typeof request !== "string")) badCust("定制请求无效。");
  const v = parseCustomizationRequest(action, request);
  if (typeof v === "string") badCust(v);
  const sid = v.session_id as string;
  const caller = await host.caller(api);
  const needsOrigin = caller.evolverBinding || action === "withdraw";
  const origin = needsOrigin ? await userSource?.() : undefined;
  if (!origin && (action === "withdraw" || (caller.evolverBinding && userSource)))
    throw new CustomizationError("customization_forbidden", "请在当前用户对话中发起定制。", 403);
  if (action === "source_apply" || action === "source_restore" || action === "source_status") {
    if (!origin || !caller.evolverBinding || !caller.canModify || !host.sourceCopy)
      throw new CustomizationError("customization_forbidden", "请在原 Evolver 私聊核对开发副本。", 403);
    return host.sourceCopy(Number(api.conversationId), origin, v.trial_id as string, action);
  }
  if (action === "trial" || action === "trial_status") {
    if (!origin || !caller.evolverBinding || !caller.canModify || !host.sourceTrial || !host.trialStatus)
      throw new CustomizationError("customization_forbidden", "请在 Evolver 私聊中核对工程试验。", 403);
    return action === "trial" ? host.sourceTrial(Number(api.conversationId), origin, v.asset_id as string, v.cases as SourceTrialCases)
      : host.trialStatus(Number(api.conversationId), v.trial_id as string);
  }
  const svc = await host.service();
  switch (action) {
    case "status": return svc.status(caller, sid);
    case "prepare": {
      if (v.trial_id && !origin) badCust("请在 Evolver 私聊中选择已完成的对照试验。");
      return svc.prepare({ summary: v.summary as string, commandId: `customization:${api.callId}`, trialId: v.trial_id as string | undefined }, caller);
    }
    case "source": {
      const source = await svc.proposalSource(sid, caller);
      return { baseReleaseId: source.baseReleaseId, ...await source.inspect(v) };
    }
    case "propose": {
      if (!host.publishProposal) badCust("当前会话无法接收方案附件。");
      const source = await svc.proposalSource(sid, caller);
      const proposal = await source.propose(v.edits);
      const assetId = await host.publishProposal(api, caller, proposal);
      return { status: "proposed", assetId, baseReleaseId: source.baseReleaseId, paths: [...new Set(proposal.edits.map(e => e.path))] };
    }
    case "read": return svc.read(sid, v.path as string, caller);
    case "write": return svc.write(sid, v.path as string, v.content as string | null, v.expected_revision as number, caller);
    case "withdraw":
    case "validate": {
      const review = caller.canModify && host.confirmReview
        ? await host.confirmReview(sid, api, caller, svc, action === "withdraw" ? origin : undefined) : undefined;
      return review ?? { status: "confirmation_unavailable", message: "没有可用的用户确认入口，未构建或替换程序。请仅提供修改建议。" };
    }
    case "cancel": return svc.cancel(sid, caller);
    default: badCust("定制请求无效。");
  }
}
