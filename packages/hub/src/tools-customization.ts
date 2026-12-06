import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { jsonToolResult, optStr, strEnum, toolObj } from "./core/tool-helpers.js";
import { isRecord } from "./core/validation.js";
import { safeInt } from "./capability-helpers.js";
import type { CustomizationCaller, KuloCustomizationService } from "./customization.js";
import { CustomizationError } from "./customization-source.js";

export interface CustomizationToolsHost {
  service: () => KuloCustomizationService | Promise<KuloCustomizationService>;
  caller: (api: { conversationId: unknown; callId: string }) => CustomizationCaller | Promise<CustomizationCaller>;
  confirmValidate?: (
    sessionId: string, api: { conversationId: unknown; callId: string },
    caller: CustomizationCaller, service: KuloCustomizationService,
  ) => Promise<Record<string, unknown> | undefined>;
}

const ACTIONS = ["status", "prepare", "read", "write", "validate", "cancel"] as const;
const FIELDS: Record<(typeof ACTIONS)[number], { req: string[]; opt?: string[] }> = {
  status: { req: [] }, prepare: { req: ["summary"] }, read: { req: ["session_id", "path"] },
  write: { req: ["session_id", "path", "content", "expected_revision"] },
  validate: { req: ["session_id"], opt: ["ask_user"] }, cancel: { req: ["session_id"] },
};
function badReq(msg: string): never { throw new CustomizationError("invalid_customization_request", msg, 400); }

function parseReq(action: (typeof ACTIONS)[number], raw?: string): Record<string, unknown> {
  if (!Object.hasOwn(FIELDS, action)
    || (raw !== undefined && (typeof raw !== "string" || Buffer.byteLength(raw) > 2 * 1024 * 1024))) {
    badReq("定制请求无效或过大。");
  }
  let val: unknown;
  try { val = JSON.parse(raw ?? "{}"); } catch { badReq("定制参数必须是 JSON 对象。"); }
  const spec = FIELDS[action], allowed = new Set([...spec.req, ...(spec.opt ?? [])]);
  if (!isRecord(val) || Object.keys(val).some((k) => !allowed.has(k))) badReq("定制参数包含无效字段。");
  for (const f of spec.req) {
    if (f === "content" && action === "write") {
      if (val[f] !== null && typeof val[f] !== "string") badReq("源码内容必须是文本，删除时使用 null。");
    } else if (f === "expected_revision") {
      if (!safeInt(val[f], 1)) badReq("候选 revision 无效。");
    } else if (typeof val[f] !== "string" || !(val[f] as string).length) badReq("定制请求缺少必要字段。");
  }
  if (val.ask_user !== undefined && typeof val.ask_user !== "boolean") badReq("ask_user 必须是布尔值。");
  return val;
}

export const createCustomizationToolsExtension = (host: CustomizationToolsHost) => defineExtension({
  name: "kulo-customization",
  tools: [
    defineTool({
      name: "kulo_customization", deferred: true,
      description: "Managed Web UI self-customization (`packages/web/{src,public,test}`). Read before writing, then `validate` to stage for next launch (`ask_user: true` only when confirmation is needed). `request` JSON: `prepare{summary}`, `read{session_id,path}`, `write{session_id,path,content,expected_revision}`, `validate{session_id,ask_user?}`/`cancel{session_id}`. 关键词：客户端自改 桌面端界面源码定制 构建预览验证",
      parameters: toolObj({ action: strEnum(ACTIONS), request: optStr() }),
      execute: async ({ action, request }, api) => {
        const v = parseReq(action, request), caller = await host.caller(api), svc = await host.service();
        const sid = v.session_id as string;
        if (action === "status") return jsonToolResult(await svc.status(caller));
        if (action === "prepare") {
          return jsonToolResult(await svc.prepare({ summary: v.summary as string, commandId: `customization:${api.callId}` }, caller));
        }
        if (action === "read") return jsonToolResult(await svc.read(sid, v.path as string, caller));
        if (action === "write") {
          return jsonToolResult(await svc.write(sid, v.path as string, v.content as string | null, v.expected_revision as number, caller));
        }
        if (action === "cancel") return jsonToolResult(await svc.cancel(sid, caller));
        const pending = v.ask_user === true ? await host.confirmValidate?.(sid, api, caller, svc) : undefined;
        return jsonToolResult(pending ?? await svc.validateAndStage(sid, caller));
      },
    }),
    defineTool({
      name: "kulo_official_update", deferred: true, replay: "safe",
      description: "Stage an official Kulo release update from the host's configured trusted source while preserving validated customizations. 关键词：检查官方更新 升级软件版本 安装新版本",
      parameters: toolObj({}),
      execute: async (_a, api) => jsonToolResult(await (await host.service()).installOfficial(undefined, await host.caller(api))),
    }),
  ],
});
