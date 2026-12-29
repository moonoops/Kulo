import { defineExtension } from "@earendil-works/pi-durable";
import { defineJsonTool, optStr, reqStr, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import type { SpecialistRequests } from "./specialist-requests.js";
import { specialistSource } from "./specialist-source.js";
import { KuloStateDoc } from "./state.js";

export const createSpecialistExtension = (get: () => SpecialistRequests) => defineExtension({
  name: "kulo-professional-services",
  tools: [defineJsonTool({
    name: "kulo_service", replay: "unsafe", outputLimits: { maxBytes: 32_000, maxLines: 300 },
    description: [
      "一次只向一项已登记服务申请。directory/list 查询可用服务。不要代填申请人或转发私聊。",
      "内置计划管理服务用 orchestrator/list 查持续任务，history 传 id 查回执。change 的 plan_json 填 {id,version,action,at?}，at 为本次改期的毫秒时间戳。",
      "临时暂停选中的多项计划用 orchestrator/pause_until，plan_json 填 {changes:[{id,version}],until}，until 为恢复时间戳（毫秒）。",
      "orchestrator/create 申请单次或周期分工。plan_json 传 {title,schedule,steps:[{memberId,instruction,once?,optional?}],notify:'failure'|'always',source?:{kind:'lark',chatId},target?:{kind:'lark',documentId},profile?,expiresAt?}。",
      "schedule 是 {kind:'once',at} 或 {kind:'daily'|'weekly',hour,minute,timezone,daysOfWeek?} 或 {kind:'interval',everySeconds} 或 {kind:'cron',expr,timezone}。周日为 0。",
      "第一步读已授权的群增量，后续只收到这次的前序稿件。一次审阅用 once:true，文档由 Hub 写入回读。只在有新情况时提醒请使用关注规则。",
      "evolver/submit 用 text 提交单条脱敏案例。evolver/cases 仅 Kulo 和 Evolver 直聊可用。需要确认的操作不可代用户确认。",
    ].join("\n"),
    parameters: toolObj({ service: reqStr(), action: reqStr(), id: optStr(), plan_json: optStr(), text: optStr() }),
    execute: async (args, api, ctx) => {
      const source = await api.commit(async tx => {
        const st = await tx.doc(KuloStateDoc);
        const tid = st.conversationToTicket[String(api.conversationId)];
        const t = tid && st.tickets[tid];
        const conversationId = Number(api.conversationId);
        if (t) return { conversationId, ticket: { id: t.id, runEpoch: t.runEpoch } };
        return { conversationId, sourceEntryId: await specialistSource(tx, api.conversationId, api.taskId) };
      }, ctx);
      return get().call(source, compact(args));
    },
  })],
});
