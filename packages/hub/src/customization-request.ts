import { WEB_CUSTOMIZATION_ACTIONS as CUST_ACTIONS, sourceTrialCases, type SourceProposal, type SourceTrialCases, type SourceCopyAction } from "@kulo/protocol";
import { assertAllowedKeys, safeInt } from "./capability-helpers.js";
import { safeJsonParse } from "./core/tool-helpers.js";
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

const CUST_FIELDS: Record<(typeof CUST_ACTIONS)[number], { req: string[]; opt?: string[] }> = {
  source_apply: { req: ["trial_id"] }, source_restore: { req: ["trial_id"] }, source_status: { req: ["trial_id"] },
  trial: { req: ["asset_id", "cases"] }, trial_status: { req: ["trial_id"] },
  source: { req: ["session_id"], opt: ["query", "path", "offset", "tests"] }, propose: { req: ["session_id", "edits"] },
  withdraw: { req: ["session_id"] }, status: { req: [], opt: ["session_id"] }, prepare: { req: ["summary"], opt: ["trial_id"] }, read: { req: ["session_id", "path"] },
  write: { req: ["session_id", "path", "content", "expected_revision"] }, validate: { req: ["session_id"], opt: ["ask_user"] }, cancel: { req: ["session_id"] },
};
function badCust(msg: string): never {
  throw new CustomizationError("invalid_customization_request", msg, 400);
}
function parseCustReq(action: (typeof CUST_ACTIONS)[number], raw?: string): Record<string, unknown> {
  if (!Object.hasOwn(CUST_FIELDS, action) || (raw !== undefined && (typeof raw !== "string" || Buffer.byteLength(raw) > 2 * 1024 * 1024))) badCust("定制请求无效或过大。");
  const spec = CUST_FIELDS[action], val = assertAllowedKeys(
    safeJsonParse<unknown>(raw ?? "{}", () => badCust("定制参数必须是 JSON 对象。")),
    new Set([...spec.req, ...(spec.opt ?? [])]), () => badCust("定制参数包含无效字段。"),
  );
  for (const f of spec.req) {
    if (f === "cases") {
      if (!sourceTrialCases.safeParse(val.cases).success) badCust("请选择合成用例编号，或选择项目里的测试文件。请勿重复或混用。");
    } else if (f === "edits") {
      if (!Array.isArray(val.edits) || !val.edits.length) badCust("请提供源码改动。");
    } else if (f === "content" && action === "write") {
      if (val[f] !== null && typeof val[f] !== "string") badCust("源码内容必须是文本，删除时使用 null。");
    } else if (f === "expected_revision") {
      if (!safeInt(val[f], 1)) badCust("候选 revision 无效。");
    } else if (typeof val[f] !== "string" || !(val[f] as string).length) badCust("定制请求缺少必要字段。");
  }
  if (action === "prepare" && val.trial_id !== undefined && (typeof val.trial_id !== "string" || !val.trial_id))
    badCust("请指定已完成的对照试验。");
  if (action === "status" && val.session_id !== undefined && (typeof val.session_id !== "string" || !val.session_id))
    badCust("定制会话编号无效。");
  if (val.ask_user !== undefined && typeof val.ask_user !== "boolean") badCust("ask_user 必须是布尔值。");
  return val;
}

export async function runCustomizationRequest(
  host: CustomizationToolsHost, api: { conversationId: unknown; callId: string }, args: Record<string, unknown>,
  userSource?: () => Promise<number | undefined>,
) {
  const { action, request } = args;
  if (typeof action !== "string" || (request !== undefined && typeof request !== "string")) badCust("定制请求无效。");
  const v = parseCustReq(action as (typeof CUST_ACTIONS)[number], request), sid = v.session_id as string;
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
