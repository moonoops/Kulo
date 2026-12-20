import { createHash } from "node:crypto";
import {
  EXTERNAL_AGENT_MCP_TOOL_NAMES, isEffectiveExternalReadOnly, redactSensitiveText,
  type ConnectionUseOperation, type ExternalAgentMcpToolName, type RolePreset, type TicketRecord, type WorkerReportRecord,
} from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import type { OfficialHindsightToolName } from "./hindsight.js";

export const EXTERNAL_AGENT_TOOL_HANDLER_NAMES: readonly ExternalAgentMcpToolName[] = EXTERNAL_AGENT_MCP_TOOL_NAMES;
const ALLOWED_TOOLS = new Set<string>(EXTERNAL_AGENT_TOOL_HANDLER_NAMES);
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

export interface ExternalAgentToolScope { envId: string; runId: string; taskId: string; runEpoch: number; }
export interface ExternalAgentToolCall extends ExternalAgentToolScope { name: string; args: Record<string, unknown>; }
export interface ExternalAgentReportFile { path: string; name?: string; mimeType?: string; caption?: string; }
export interface ExternalAgentToolCandidate { id: string; label: string; whenToUse: string; readOnly: boolean; envId?: string; available?: boolean; }
export interface ExternalAgentToolSnapshot { ticket: TicketRecord; role?: RolePreset; maxSubagents: number; children: Record<string, { taskId: string; fingerprint: string }>; }
export interface ExternalAgentCollaborationRequest { requestId: string; fingerprint: string; agentId: string; goal: string; acceptance?: string; }
export interface ExternalAgentToolHost {
  read(s: ExternalAgentToolScope): Promise<ExternalAgentToolSnapshot>;
  agents(s: ExternalAgentToolScope): Promise<ExternalAgentToolCandidate[]>;
  report(s: ExternalAgentToolScope, r: WorkerReportRecord, files?: ExternalAgentReportFile[]): Promise<unknown>;
  delegate(s: ExternalAgentToolScope, req: ExternalAgentCollaborationRequest): Promise<unknown>;
  inspect(s: ExternalAgentToolScope, childTaskId: string): Promise<unknown>;
  memory?(s: ExternalAgentToolScope, tool: OfficialHindsightToolName, args: Record<string, unknown>): Promise<unknown>;
  connectionsList?(s: ExternalAgentToolScope): Promise<unknown>;
  connectionUse?(s: ExternalAgentToolScope, i: { connectionId: string; operation: ConnectionUseOperation }): Promise<unknown>;
  browser?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  desktop?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  android?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  skill?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  web?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  livingSummary?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  collabCall?(s: ExternalAgentToolScope, req: ExternalAgentCollaborationRequest & { mode?: "sync" | "async" }): Promise<unknown>;
  redact?: (t: string) => string;
}

export class ExternalAgentToolError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "ExternalAgentToolError"; }
}
function fail(code: string, message: string): never { throw new ExternalAgentToolError(code, message); }
function badArg(message: string): never { throw new ExternalAgentToolError("invalid_task_tool_arguments", message); }

const isTicketScopeMatch = (t: TicketRecord | undefined, s: ExternalAgentToolScope): t is TicketRecord => Boolean(
  t && t.id === s.taskId && t.envId === s.envId && t.runEpoch === s.runEpoch && t.status === "running" &&
  !t.waiting && t.externalExecution?.runId === s.runId && t.externalExecution.binding.envId === s.envId,
);

export function assertExternalAgentScope(
  scope: ExternalAgentToolScope, tickets: Readonly<Record<string, TicketRecord>> | undefined,
): TicketRecord {
  const t = tickets?.[scope.taskId];
  if (!isTicketScopeMatch(t, scope)) throw new Error("外部任务已结束、暂停或执行资格已改变。");
  return t;
}

function argsObj(v: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(v) || Object.keys(v).some((k) => !allowed.includes(k))) badArg("参数无效。");
  return v;
}
function textArg(v: unknown, name: string, limit: number, opt = false): string | undefined {
  if (opt && v === undefined) return undefined;
  if (typeof v !== "string" || !v.trim() || v.length > limit || v.includes("\0")) badArg(`${name}无效。`);
  return v.trim();
}
function idArg(v: unknown, name: string): string {
  const t = textArg(v, name, 120)!;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(t) || FORBIDDEN_KEYS.has(t)) badArg(`${name}无效。`);
  return t;
}
function assertSafeObjectTree(root: unknown, label = "参数"): void {
  for (const stack: unknown[] = [root]; stack.length; ) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    for (const [k, val] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.has(k)) badArg(`${label}含禁止字段。`);
      stack.push(val);
    }
  }
}
function plainArgs(v: unknown): Record<string, unknown> {
  if (!isRecord(v)) badArg("参数无效。");
  assertSafeObjectTree(v);
  return v;
}
function parseJsonArg(v: unknown, label: string, checkProto = false): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(textArg(v, label, 65536)!); } catch { badArg(`${label}须为 JSON。`); }
  if (!isRecord(parsed)) badArg(`${label}须为 JSON 对象。`);
  if (checkProto) assertSafeObjectTree(parsed, label);
  return parsed;
}
function optBudget(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const b = String(raw);
  if (b !== "low" && b !== "mid" && b !== "high") badArg("预算无效。");
  return b;
}
function assertOptInt(val: unknown, min: number, max: number, msg: string) {
  if (val !== undefined && (typeof val !== "number" || !Number.isSafeInteger(val) || val < min || val > max)) badArg(msg);
}

export const externalAgentCollaborationFingerprint = (
  i: Pick<ExternalAgentCollaborationRequest, "agentId" | "goal" | "acceptance">,
): string => createHash("sha256").update(JSON.stringify({ agentId: i.agentId, goal: i.goal, acceptance: i.acceptance ?? null })).digest("hex");

function parseConnOp(args: Record<string, unknown>, readOnly: boolean): ConnectionUseOperation {
  switch (String(args.operation)) {
    case "ssh": {
      const command = textArg(args.command, "SSH 命令", 32000)!;
      assertOptInt(args.timeout_ms, 1000, 120000, "超时无效。");
      if (readOnly) fail("external_connection_readonly", "只读任务禁止 SSH 命令。");
      return compact({ kind: "ssh" as const, command, timeoutMs: args.timeout_ms !== undefined ? Number(args.timeout_ms) : undefined });
    }
    case "http": {
      const p = textArg(args.path, "路径", 4096)!;
      if (!p.startsWith("/") || p.startsWith("//") || /[\x00-\x20\x7f\\]/.test(p)) badArg("路径须相对。");
      const method = (args.method === undefined ? "GET" : String(args.method)) as "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
      if (!HTTP_METHODS.has(method)) badArg("HTTP 方法无效。");
      if (readOnly && method !== "GET" && method !== "HEAD") fail("external_connection_readonly", "只读任务禁止修改资源。");
      if ((method === "GET" || method === "HEAD") && args.body !== undefined) badArg("GET/HEAD 不可带 body。");
      const body = args.body === undefined ? undefined : (typeof args.body === "string" && args.body.length <= 64000 ? args.body : badArg("body 无效。"));
      const ct = textArg(args.content_type, "Content-Type", 256, true);
      return compact({ kind: "http" as const, path: p, method, body, headers: ct ? { "Content-Type": ct } : undefined });
    }
    case "app": {
      const action = textArg(args.action, "操作", 64)!;
      if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(action)) badArg("应用操作无效。");
      return compact({ kind: "app" as const, action, params: args.params_json !== undefined ? parseJsonArg(args.params_json, "参数") : undefined });
    }
    case "mcp": {
      const action = textArg(args.action, "MCP 操作", 32)!;
      if (action !== "list_tools" && action !== "call_tool") badArg("仅支持 list_tools/call_tool。");
      const p = args.params_json !== undefined ? parseJsonArg(args.params_json, "MCP 参数", true) : {};
      if (action === "list_tools") {
        argsObj(p, ["query", "refresh", "limit"]);
        if (p.query !== undefined && (typeof p.query !== "string" || p.query.length > 256)) badArg("query 无效。");
        if (p.refresh !== undefined && typeof p.refresh !== "boolean") badArg("refresh 无效。");
        assertOptInt(p.limit, 1, 30, "limit 无效。");
        return compact({ kind: "mcp" as const, action: "list_tools" as const, query: p.query as string | undefined, refresh: p.refresh as boolean | undefined, limit: p.limit as number | undefined });
      }
      argsObj(p, ["tool", "arguments"]);
      if (typeof p.tool !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/.test(p.tool)) badArg("工具名无效。");
      if (p.arguments !== undefined && !isRecord(p.arguments)) badArg("arguments 须为对象。");
      return compact({ kind: "mcp" as const, action: "call_tool" as const, tool: p.tool, arguments: p.arguments as Record<string, unknown> | undefined });
    }
    case "information":
      if (args.action !== "read") badArg("仅支持 read。");
      return { kind: "information", action: "read" };
    default: badArg("不支持的连接操作。");
  }
}

export function createExternalAgentToolHandler(host: ExternalAgentToolHost): (call: ExternalAgentToolCall) => Promise<unknown> {
  const redact = (v: string) => redactSensitiveText(host.redact?.(v) ?? v);
  const read = async (scope: ExternalAgentToolScope) => {
    if (!scope.envId || !scope.runId || !scope.taskId || !Number.isSafeInteger(scope.runEpoch) || scope.runEpoch < 1) {
      fail("external_task_scope_invalid", "任务身份无效。");
    }
    const snap = await host.read(scope);
    if (!isTicketScopeMatch(snap.ticket, scope)) fail("external_task_scope_expired", "任务已结束或资格改变。");
    return snap;
  };
  const assertCollab = (s: ExternalAgentToolSnapshot) => { if (s.ticket.delegation?.mode === "standard" || !s.role?.allowSubagents || s.role.enabled === false) fail("external_collaboration_disabled", "未开启 Hub 协作。"); };
  const candidates = async (s: ExternalAgentToolScope, snap: ExternalAgentToolSnapshot) => {
    const ro = isEffectiveExternalReadOnly(snap.ticket);
    return (await host.agents(s)).filter((a) => a.available !== false && (!a.envId || a.envId === snap.ticket.envId) && (!ro || a.readOnly));
  };
  const cleanResult = (v: unknown): unknown => {
    const s = JSON.stringify(v);
    if (s === undefined || s.length > 128 * 1024) fail("external_task_result_too_large", "结果过大。");
    return JSON.parse(redact(s));
  };
  const runGuarded = async (s: ExternalAgentToolScope, fn: () => Promise<unknown>) => { await read(s); return cleanResult(await fn()); };
  const noSecret = (code: string, msg: string, ...vals: Array<string | undefined>) => { if (vals.some((v) => v !== undefined && redact(v) !== v)) fail(code, msg); };
  const runMem = (s: ExternalAgentToolScope, snap: ExternalAgentToolSnapshot, tool: OfficialHindsightToolName, args: Record<string, unknown>) => {
    if (!host.memory) fail("external_memory_unavailable", "记忆服务未启用。");
    if (!snap.ticket.projectId) fail("external_memory_project_required", "非项目独立任务不访问共享项目记忆库。");
    return runGuarded(s, () => host.memory!(s, tool, args));
  };
  const runCap = (
    s: ExternalAgentToolScope,
    fn: ((scope: ExternalAgentToolScope, args: Record<string, unknown>) => Promise<unknown>) | undefined,
    args: unknown,
    label: string,
  ) => {
    const safeArgs = plainArgs(args);
    if (!fn) fail("capability_unavailable", `${label}能力未启用。`);
    return runGuarded(s, () => fn(s, safeArgs));
  };

  return async (call) => {
    const scope: ExternalAgentToolScope = { envId: call.envId, runId: call.runId, taskId: call.taskId, runEpoch: call.runEpoch };
    const snap = await read(scope);
    if (!ALLOWED_TOOLS.has(call.name)) fail("external_task_tool_unknown", "不支持此工具。");

    switch (call.name as ExternalAgentMcpToolName) {
      case "kulo_task_context": {
        argsObj(call.args, []);
        const t = snap.ticket;
        return cleanResult(compact({
          taskId: t.id, title: t.title, goal: t.goal, scope: t.scope, acceptance: t.acceptance, projectId: t.projectId,
          workspaceDir: t.externalExecution?.stagedCwd ?? t.workspaceDir, workspaceMode: t.externalExecution?.workspaceMode,
          stagedCwd: t.externalExecution?.stagedCwd, scratchNotesDir: t.scratchDir ? `${t.scratchDir}/notes` : undefined,
          readOnly: isEffectiveExternalReadOnly(t), role: snap.role?.label,
          allowSubagents: Boolean(snap.ticket.delegation?.mode !== "standard" && snap.role?.allowSubagents && snap.role.enabled !== false),
          hasConnections: Boolean(t.connectionIds?.length), children: Object.values(snap.children).map((c) => c.taskId),
        }));
      }
      case "kulo_task_report": {
        const a = argsObj(call.args, ["state", "summary", "deliverable", "question", "files", "proposed_facts"]);
        if (!["progress", "blocked", "ready", "failed"].includes(String(a.state))) fail("invalid_task_report_state", "汇报状态无效。");
        let files: ExternalAgentReportFile[] | undefined;
        if (a.files !== undefined) {
          if (!Array.isArray(a.files) || a.files.length > 16) badArg("文件列表无效。");
          files = a.files.map((raw) => {
            const i = argsObj(raw, ["path", "name", "mime_type", "caption"]);
            return compact({
              path: textArg(i.path, "路径", 4096)!, name: textArg(i.name, "名称", 180, true),
              mimeType: textArg(i.mime_type, "类型", 120, true), caption: textArg(i.caption, "说明", 500, true),
            });
          });
        }
        let proposedFacts: WorkerReportRecord["proposedFacts"];
        if (a.proposed_facts !== undefined) {
          if (!Array.isArray(a.proposed_facts) || a.proposed_facts.length > 16) badArg("候选记忆列表无效。");
          proposedFacts = a.proposed_facts.map((raw) => {
            const f = argsObj(raw, ["title", "content", "category"]);
            const title = textArg(f.title, "事实标题", 240, true);
            const content = textArg(f.content, "事实内容", 8000)!;
            const category = textArg(f.category, "事实分类", 64, true);
            noSecret("external_memory_secret", "禁止写入凭据。", title, content, category);
            return compact({
              title: title === undefined ? undefined : redact(title),
              content: redact(content),
              category: category === undefined ? undefined : redact(category),
            });
          });
        }
        const report: WorkerReportRecord = compact({
          state: a.state as WorkerReportRecord["state"], summary: redact(textArg(a.summary, "汇报", 4000)!),
          deliverable: a.deliverable === undefined ? undefined : redact(textArg(a.deliverable, "交付", 60000)!),
          question: a.question === undefined ? undefined : redact(textArg(a.question, "问题", 2000)!),
          proposedFacts: proposedFacts?.length ? proposedFacts : undefined,
          at: Date.now(),
        });
        return runGuarded(scope, () => host.report(scope, report, files));
      }
      case "kulo_memory_recall": {
        const a = argsObj(call.args, ["query", "budget", "max_tokens"]);
        assertOptInt(a.max_tokens, 100, 4000, "长度无效。");
        return runMem(scope, snap, "hindsight_recall", compact({ query: textArg(a.query, "检索词", 3000)!, scope: "project", budget: optBudget(a.budget), max_tokens: a.max_tokens }));
      }
      case "kulo_memory_search_pages":
        return runMem(scope, snap, "hindsight_search_pages", { query: textArg(argsObj(call.args, ["query"]).query, "搜索词", 2000)! });
      case "kulo_memory_read_page":
        return runMem(scope, snap, "hindsight_get_page", { page_id: textArg(argsObj(call.args, ["page_id"]).page_id, "页面", 240)! });
      case "kulo_memory_ingest":
        fail("external_memory_readonly", "Worker 项目记忆为只读：请将新事实通过 kulo_task_report 的 proposed_facts 字段提交由宿主验收后写入。");
      case "kulo_memory_reflect": {
        const a = argsObj(call.args, ["query", "budget"]);
        return runMem(scope, snap, "hindsight_reflect", compact({ query: textArg(a.query, "问题", 2000)!, budget: optBudget(a.budget) }));
      }
      case "kulo_connections":
        argsObj(call.args, []);
        if (!host.connectionsList || !snap.ticket.connectionIds?.length) fail("external_connection_denied", "未授权连接。");
        return runGuarded(scope, () => host.connectionsList!(scope));
      case "kulo_connection_use": {
        if (!host.connectionUse || !snap.ticket.connectionIds?.length) fail("external_connection_denied", "未授权连接。");
        const a = argsObj(call.args, ["connection_id", "operation", "command", "timeout_ms", "path", "method", "body", "content_type", "action", "params_json"]);
        const connectionId = idArg(a.connection_id, "连接标识");
        if (!snap.ticket.connectionIds.includes(connectionId)) fail("external_connection_denied", "该连接未授权。");
        const operation = parseConnOp(a, isEffectiveExternalReadOnly(snap.ticket));
        return runGuarded(scope, () => host.connectionUse!(scope, { connectionId, operation }));
      }
      case "kulo_agents": {
        argsObj(call.args, []); assertCollab(snap);
        const agents = await candidates(scope, snap);
        return runGuarded(scope, async () => ({ agents: agents.map(({ id, label, whenToUse, readOnly }) => ({ id, label, whenToUse, readOnly })) }));
      }
      case "kulo_request_collaboration": {
        assertCollab(snap);
        const a = argsObj(call.args, ["request_id", "agent_id", "goal", "acceptance"]);
        const req: ExternalAgentCollaborationRequest = compact({
          requestId: idArg(a.request_id, "请求编号"), agentId: idArg(a.agent_id, "智能体"),
          goal: textArg(a.goal, "目标", 16000)!, acceptance: textArg(a.acceptance, "验收", 4000, true), fingerprint: "",
        });
        noSecret("external_collaboration_secret", "禁止携带凭据。", req.goal, req.acceptance);
        req.fingerprint = externalAgentCollaborationFingerprint(req);
        const prior = Object.hasOwn(snap.children, req.requestId) ? snap.children[req.requestId] : undefined;
        if (prior) {
          if (prior.fingerprint !== req.fingerprint) fail("external_collaboration_request_conflict", "请求编号冲突。");
          return runGuarded(scope, () => host.inspect(scope, prior.taskId));
        }
        if (!Number.isSafeInteger(snap.maxSubagents) || Object.keys(snap.children).length >= snap.maxSubagents) fail("external_collaboration_limit", "已达子智能体上限。");
        if (!(await candidates(scope, snap)).some((x) => x.id === req.agentId)) fail("external_collaboration_target_denied", "目标智能体不可用或越界。");
        const latest = await read(scope);
        assertCollab(latest);
        if (Object.keys(latest.children).length >= latest.maxSubagents && !Object.hasOwn(latest.children, req.requestId)) fail("external_collaboration_limit", "已达子智能体上限。");
        return cleanResult(await host.delegate(scope, req));
      }
      case "kulo_child_task": {
        assertCollab(snap);
        const childId = idArg(argsObj(call.args, ["task_id"]).task_id, "子任务编号");
        if (!Object.values(snap.children).some((c) => c.taskId === childId)) fail("external_child_task_forbidden", "只能读取本任务子任务。");
        return runGuarded(scope, () => host.inspect(scope, childId));
      }
      case "kulo_collab_call": {
        assertCollab(snap);
        const a = argsObj(call.args, ["request_id", "agent_id", "goal", "acceptance", "mode", "timeout_ms"]);
        assertOptInt(a.timeout_ms, 1000, 300_000, "超时无效。");
        let mode: "sync" | "async" | undefined;
        if (a.mode !== undefined) {
          if (a.mode === "sync" || a.mode === "sync_wait") mode = "sync";
          else if (a.mode === "async" || a.mode === "async_report") mode = "async";
          else badArg("协作模式无效。");
        }
        const req: ExternalAgentCollaborationRequest & { mode?: "sync" | "async" } = compact({
          requestId: idArg(a.request_id, "请求编号"),
          agentId: idArg(a.agent_id, "智能体"),
          goal: textArg(a.goal, "目标", 16000)!,
          acceptance: textArg(a.acceptance, "验收", 4000, true),
          fingerprint: "",
          mode,
        });
        noSecret("external_collaboration_secret", "禁止携带凭据。", req.goal, req.acceptance);
        req.fingerprint = externalAgentCollaborationFingerprint(req);
        const prior = Object.hasOwn(snap.children, req.requestId) ? snap.children[req.requestId] : undefined;
        if (prior) {
          if (prior.fingerprint !== req.fingerprint) fail("external_collaboration_request_conflict", "请求编号冲突。");
          return runGuarded(scope, () => host.inspect(scope, prior.taskId));
        }
        if ((snap.ticket.collabDepth ?? 0) >= 2) fail("external_collaboration_depth_limit", "已达 Star 协作深度上限。");
        if ((snap.ticket.collabAncestors ?? []).includes(req.agentId)) fail("external_collaboration_cycle", "检测到协作环路调用。");
        if (!Number.isSafeInteger(snap.maxSubagents) || Object.keys(snap.children).length >= snap.maxSubagents) {
          fail("external_collaboration_limit", "已达子智能体上限。");
        }
        if (!(await candidates(scope, snap)).some((x) => x.id === req.agentId)) {
          fail("external_collaboration_target_denied", "目标智能体不可用或越界。");
        }
        const latest = await read(scope);
        assertCollab(latest);
        if ((latest.ticket.collabDepth ?? 0) >= 2) fail("external_collaboration_depth_limit", "已达 Star 协作深度上限。");
        if ((latest.ticket.collabAncestors ?? []).includes(req.agentId)) fail("external_collaboration_cycle", "检测到协作环路调用。");
        if (Object.keys(latest.children).length >= latest.maxSubagents && !Object.hasOwn(latest.children, req.requestId)) {
          fail("external_collaboration_limit", "已达子智能体上限。");
        }
        return cleanResult(await (host.collabCall ? host.collabCall(scope, req) : host.delegate(scope, req)));
      }
      case "kulo_browser":
        return runCap(scope, host.browser, call.args, "浏览器");
      case "kulo_desktop":
        return runCap(scope, host.desktop, call.args, "桌面操控");
      case "kulo_android":
        return runCap(scope, host.android, call.args, "Android 设备控制");
      case "kulo_skill":
        return runCap(scope, host.skill, call.args, "Skill");
      case "kulo_web":
        return runCap(scope, host.web, call.args, "联网搜索与网页读取");
      case "kulo_living_summary": {
        const safeArgs = plainArgs(call.args);
        if (typeof safeArgs.summary === "string") noSecret("external_memory_secret", "禁止写入凭据。", safeArgs.summary);
        if (!host.livingSummary) fail("capability_unavailable", "Living Summary 能力未启用。");
        return runGuarded(scope, () => host.livingSummary!(scope, safeArgs));
      }
      default: fail("external_task_tool_unknown", "不支持此工具。");
    }
  };
}
