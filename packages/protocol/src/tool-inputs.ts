import type { WEB_CUSTOMIZATION_ACTIONS as CUST_ACTIONS } from "./external-agents.js";
import { isPackageSource, sourceTrialCases } from "./source-proposal.js";

// Executed in the Env before dispatch and again on the Hub at the trust boundary.
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
export function parseStrictIsoScheduleMs(raw: string): number | undefined {
  const m = ISO_RE.exec(raw);
  if (!m) return undefined;
  const yr = Number(m[1]), mo = Number(m[2]), dy = Number(m[3]), hr = Number(m[4]), mi = Number(m[5]);
  const sc = m[6] === undefined ? 0 : Number(m[6]);
  const oh = m[9] === undefined ? 0 : Number(m[9]), om = m[10] === undefined ? 0 : Number(m[10]);
  if (mo < 1 || mo > 12 || dy < 1 || dy > 31 || hr > 23 || mi > 59 || sc > 59 || oh > 23 || om > 59) return undefined;
  const cal = new Date(0);
  cal.setUTCFullYear(yr, mo - 1, dy);
  if (cal.getUTCFullYear() !== yr || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== dy) return undefined;
  const ms = Date.parse(raw);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

export const CUSTOMIZATION_REQUEST_FIELDS: Record<(typeof CUST_ACTIONS)[number], { req: string[]; opt?: string[] }> = {
  source_apply: { req: ["trial_id"] }, source_restore: { req: ["trial_id"] }, source_status: { req: ["trial_id"] },
  trial: { req: ["asset_id", "cases"] }, trial_status: { req: ["trial_id"] },
  source: { req: ["session_id"], opt: ["query", "path", "offset", "tests"] }, propose: { req: ["session_id", "edits"] },
  withdraw: { req: ["session_id"] }, status: { req: [], opt: ["session_id"] }, prepare: { req: ["summary"], opt: ["trial_id"] }, read: { req: ["session_id", "path"] },
  write: { req: ["session_id", "path", "content", "expected_revision"] }, validate: { req: ["session_id"], opt: ["ask_user"] }, cancel: { req: ["session_id"] },
};

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// Failure messages are fixed text. Do not echo model-supplied source text or file names.
export function parseCustomizationRequest(action: string, raw?: string): Record<string, unknown> | string {
  if (!Object.hasOwn(CUSTOMIZATION_REQUEST_FIELDS, action) || (raw !== undefined &&
      (typeof raw !== "string" || new TextEncoder().encode(raw).length > 2 * 1024 * 1024))) return "定制请求无效或过大。";
  const spec = CUSTOMIZATION_REQUEST_FIELDS[action as keyof typeof CUSTOMIZATION_REQUEST_FIELDS];
  let val: unknown;
  try { val = JSON.parse(raw ?? "{}"); }
  catch { return "定制参数必须是 JSON 对象。"; }
  if (!record(val) || Object.keys(val).some(k => !spec.req.includes(k) && !spec.opt?.includes(k))) return "定制参数包含无效字段。";
  for (const f of spec.req) {
    const field = val[f];
    if (f === "cases") {
      if (!sourceTrialCases.safeParse(field).success) return "请选择合成用例编号，或选择项目里的测试文件。请勿重复或混用。";
    } else if (f === "edits") {
      if (!Array.isArray(field) || !field.length || field.some(e => !record(e) ||
        Object.keys(e).some(k => !["path", "find", "replace"].includes(k)) ||
        typeof e.path !== "string" || !isPackageSource(e.path) ||
        typeof e.find !== "string" || !e.find || typeof e.replace !== "string")) return "请提供包含 path、find 和 replace 的源码改动。";
    } else if (f === "content" && action === "write") {
      if (field !== null && typeof field !== "string") return "源码内容必须是文本，删除时使用 null。";
    } else if (f === "expected_revision") {
      if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 1) return "候选 revision 无效。";
    } else if (typeof field !== "string" || !field.length) return "定制请求缺少必要字段。";
  }
  if (action === "source" && (
    (val.offset !== undefined && (typeof val.offset !== "number" || !Number.isSafeInteger(val.offset) || val.offset < 0)) ||
    (val.tests !== undefined && typeof val.tests !== "boolean") ||
    (val.query !== undefined && typeof val.query !== "string") ||
    (val.path !== undefined && (typeof val.path !== "string" || val.query !== undefined || val.tests === true))
  )) return "文件查询参数无效。指定路径或按名称查找，查找测试文件时请省略路径。";
  if (action === "prepare" && val.trial_id !== undefined && (typeof val.trial_id !== "string" || !val.trial_id))
    return "请指定已完成的对照试验。";
  if (action === "status" && val.session_id !== undefined && (typeof val.session_id !== "string" || !val.session_id))
    return "定制会话编号无效。";
  if (val.ask_user !== undefined && typeof val.ask_user !== "boolean") return "ask_user 必须是布尔值。";
  return val;
}

const SAFE_ID_RE = /^[A-Za-z0-9._:@/+=-]{1,200}$/;
const SAFE_ISO_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?$/;

export const isSparkThreadId = (v: string) => SAFE_ID_RE.test(v) && !v.startsWith("-");
export const isSparkEventDate = (v: string) => SAFE_ISO_RE.test(v);
