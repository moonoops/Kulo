import { defineExtension } from "@earendil-works/pi-durable";
import { opt, str } from "@earendil-works/pi-schema";
import { defineJsonTool, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import type { SpecialistRequests } from "./specialist-requests.js";
import { specialistSource } from "./specialist-source.js";
import { KuloStateDoc } from "./state.js";

const field = (maxLength = 256) => str({ maxLength, pattern: "\\S" });
export const createSpecialistExtension = (get: () => SpecialistRequests) => defineExtension({
  name: "kulo-professional-services",
  tools: [defineJsonTool({
    name: "kulo_service", replay: "unsafe", outputLimits: { maxBytes: 32_000, maxLines: 300 },
    description: [
      "directory/list 查服务。禁止代填申请人、转发私聊或代确认。plan_json 用 JSON 字符串，时间戳用毫秒。",
      "orchestrator/list 查持续任务，history 传 id 查回执。change 的 plan_json 填 {id,version,action,time?,at?}，pause_until 填 {changes:[{id,version}],until}，version 用字符串。",
      "orchestrator/create 申请单次或周期分工。plan_json 传 {title,schedule,steps:[{memberId,instruction,once?,optional?}],notify:'failure'|'always',source?:{kind:'lark',chatId},target?:{kind:'lark',documentId},profile?,expiresAt?}。",
      "schedule 是 {kind:'once',at} 或 {kind:'daily'|'weekly',hour,minute,timezone,daysOfWeek?} 或 {kind:'interval',everySeconds} 或 {kind:'cron',expr,timezone}。周日为 0。",
      "第一步读已授权的群增量，后续只收到这次的前序稿件。一次审阅用 once:true，文档由 Hub 写入回读。只在有新情况时提醒请使用关注规则。",
      "evolver/submit 用 text 提交单条脱敏案例。evolver/cases 仅 Kulo 和 Evolver 直聊可用。",
    ].join("\n"),
    parameters: toolObj({
      service: field(), action: field(), id: opt(field()),
      plan_json: opt(field(30_000)), text: opt(field(4000)),
    }),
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
