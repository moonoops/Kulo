import { randomUUID } from "node:crypto";
import { checkPublicSelection } from "./assignment-submission.js";
import { privateCall, privateMetadata } from "./orchestrator-tool-overflow.js";
import { sliceHeadTail } from "./report-overflow.js";
import { toolOutputArchive, type ToolArchiveScope } from "./tool-output-archive.js";
import {
  EXTERNAL_AGENT_MCP_TOOL_NAMES, isArtifactPreviewArgs, isEffectiveExternalReadOnly, isKuloMcpMultimodalResult,
  mcpOutcome, mcpReceipt, mcpTextBudget, MCP_TEXT_MAX_BYTES, redactSensitiveText,
  type ConnectionUseOperation, type ExternalAgentMcpToolName, type TicketRecord, type WorkerReportRecord,
} from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import type { AndroidCalls } from "./capability-kernel.js";
import { ProgressEvidence } from "./work-progress-evidence.js";
import { executionInput } from "./prompts/external-agent.js";

interface OutputCall { name: string; args: Record<string, unknown>; callId?: string; inlineTextBytes?: number }
const readFields = new Set(["archive_id", "tool_call_id", "start_line", "end_line", "max_bytes"]);
const safeOutputs = new Set(["kulo_skill", "kulo_web", "kulo_browser", "kulo_android", "kulo_desktop"]);

// The archive is already redacted. Keep its receipt usable even when the
// preview itself needs escaping on the way into the text block.
function outputPreview(text: string, budget: number, facts: Record<string, unknown>, callId: string,
  saved?: { archive_id: string; line_count: number; bytes: number }) {
  const fits = (result: unknown) => Buffer.byteLength(JSON.stringify(result)) <= budget;
  const receipt = saved ? { ...facts, ...saved, tool_call_id: callId, read_with: "kulo_tool_output_read" }
    : { ...facts, archive_status: "unavailable" };
  const preview = (size: number) => ({ ...receipt, ...sliceHeadTail(text, size * 2, size) });
  const full = preview(2000);
  if (fits(full)) return full;
  let lo = 0, hi = 2000;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (fits(preview(mid))) lo = mid;
    else hi = mid;
  }
  if (lo) return preview(lo);
  if (fits(receipt)) return receipt;
  if (saved) {
    const compact = { ...facts, archive_id: saved.archive_id, read_with: "kulo_tool_output_read" };
    if (fits(compact)) return compact;
  }
  return { ...facts, archive_status: "unavailable" };
}

/** One native run owns its pending results. Cancellation, a private call or an
 * unjoined RPC closes this object permanently, including for late callbacks. */
export class McpOutputTurn {
  #closed = false;
  #inflight = 0;
  #staged = false;
  #scheduled = false;
  readonly #tasks = new Set<string>();
  readonly #store: ReturnType<typeof toolOutputArchive>;
  readonly #progress: ProgressEvidence;

  constructor(
    stateDir: string, private readonly key: string, private readonly scope: ToolArchiveScope,
    private readonly isCurrent: (tasks: ReadonlySet<string>) => Promise<boolean>, private readonly redact: (s: string) => string,
    private readonly inputEntryId?: number,
  ) {
    this.#store = toolOutputArchive(stateDir);
    this.#progress = new ProgressEvidence(redact);
  }

  async progressEvidence() {
    return await this.#check() ? this.#progress : undefined;
  }

  ownsTicket(s: ExternalAgentToolScope) {
    return this.scope.ticketId === s.taskId && this.scope.runEpoch === s.runEpoch;
  }

  discard() {
    this.#closed = true;
    this.#progress.close();
    this.#store.discard(this.key);
  }

  async #check() {
    if (this.#closed) return false;
    try {
      if (await this.isCurrent(this.#tasks) && !this.#closed) return true;
    } catch {
      console.warn("[Kulo] MCP 输出授权核验失败，已丢弃暂存。");
    }
    this.discard();
    return false;
  }

  revalidate() {
    if (this.#scheduled || !this.#staged || this.#closed) return;
    this.#scheduled = true;
    setImmediate(() => {
      this.#scheduled = false;
      void this.#check();
    });
  }

  async finish() {
    try {
      if (this.#staged && !this.#inflight && await this.#check() && !this.#inflight) this.#store.finish(this.scope, this.key);
    } finally { this.discard(); }
  }

  async read(args: Record<string, unknown>, inlineTextBytes?: number) {
    if (!isRecord(args) || Object.keys(args).some(k => !readFields.has(k))) return { status: "unavailable" };
    if (!await this.#check()) return { status: "revoked" };
    return this.#store.read(this.scope, args, this.key, mcpTextBudget(inlineTextBytes));
  }

  async invoke(call: OutputCall, execute: () => Promise<unknown>) {
    const { name, args } = call;
    const connection = name === "kulo_connection_use" || (name === "kulo_connections" && args?.action === "use");
    if (!isRecord(args) || privateCall({ name: connection ? "kulo_connection_use" : name, arguments: args })
      || name === "kulo_life" || name === "kulo_messages" || name === "kulo_living_summary") this.discard();
    const eligible = safeOutputs.has(name) || (name === "kulo_tasks" && args?.action === "diff")
      || (connection && args?.operation === "mcp");
    this.#inflight++;
    try {
      const value = await execute();
      if (privateMetadata(value)) this.discard();
      if (this.#closed || !eligible) return value;
      if (name === "kulo_web") this.#progress.record(name, call.callId || randomUUID(), value);
      const raw = JSON.stringify(value);
      if (!raw) return value;
      const budget = mcpTextBudget(call.inlineTextBytes);
      const size = Buffer.byteLength(raw);
      if (/"type":"(?:image|audio|video)"|"mimeType":"(?:image|audio|video)\//.test(raw)) return value;
      const outcome = () => {
        const facts = mcpOutcome(value);
        for (const [key, fact] of Object.entries(facts)) {
          if (typeof fact === "string") facts[key] = this.redact(fact);
        }
        return { ...facts, truncated: true };
      };
      if (size > 8 * 1024 * 1024) return { ...outcome(), archive_status: "unavailable" };
      const text = this.redact(raw);
      const fits = Buffer.byteLength(text) <= budget;
      // Keep the existing safe archive threshold independent of the presentation
      // budget. A cached result can still reach its caller in full on this turn.
      if (fits && size <= Math.min(32 * 1024, budget)) return value;
      if (name === "kulo_tasks" && typeof args.task_id === "string") this.#tasks.add(args.task_id.trim());
      if (!await this.#check()) return { truncated: true, status: "revoked" };
      const facts = outcome();
      if (this.redact(text) !== text) return { ...facts, archive_status: "unavailable" };
      const toolCallId = call.callId ?? randomUUID();
      const saved = this.#store.stage(this.scope, this.key, { text, toolName: name, toolCallId, inputEntryId: this.inputEntryId });
      this.#staged ||= Boolean(saved);
      if (fits) {
        if (text === raw) return value;
        // Redaction can shrink a result below the wire limit. Only forward a
        // valid, bounded JSON object through the remaining cleanup stages.
        try {
          const cleaned: unknown = JSON.parse(text);
          if (Buffer.byteLength(JSON.stringify(cleaned)) <= budget) return cleaned;
        } catch { return { ...facts, archive_status: "unavailable" }; }
      }
      // Older small clients consume the compact head/tail receipt. Larger
      // pages can begin the real archive read here, with an exact next line.
      if (saved && budget > mcpTextBudget()) {
        const header = { ...facts, tool_call_id: toolCallId, read_with: "kulo_tool_output_read" };
        const room = budget - Buffer.byteLength(JSON.stringify(header));
        if (room > 0) {
          const page = this.#store.read(this.scope, { archive_id: saved.archive_id }, this.key, room);
          if (page.status === "ok" && page.next_line) {
            const { status: _archiveStatus, ...range } = page;
            return { ...header, ...range };
          }
        }
      }
      return outputPreview(text, budget, facts, toolCallId, saved);
    } finally { this.#inflight--; }
  }
}

export const EXTERNAL_AGENT_TOOL_HANDLER_NAMES: readonly ExternalAgentMcpToolName[] = EXTERNAL_AGENT_MCP_TOOL_NAMES;
const ALLOWED_TOOLS = new Set<string>(EXTERNAL_AGENT_TOOL_HANDLER_NAMES);
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

export interface ExternalAgentToolScope {
  inlineTextBytes?: number;
  envId: string; runId: string; taskId: string; runEpoch: number; callId?: string; androidCalls?: AndroidCalls;
}
export interface ExternalAgentToolCall extends ExternalAgentToolScope, OutputCall {}
export interface ExternalAgentReportFile { public?: boolean; path: string; name?: string; mimeType?: string; caption?: string; }
export interface ExternalAgentToolSnapshot { ticket: TicketRecord; children: Record<string, { taskId: string; fingerprint: string }>; }
export interface ExternalAgentToolHost {
  artifact?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  execution?(s: ExternalAgentToolScope, name: "kulo_work" | "kulo_context" | "kulo_context_recall", args: Record<string, unknown>): Promise<unknown>;
  output?(s: ExternalAgentToolScope): McpOutputTurn | undefined;
  readOutput?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  service?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  read(s: ExternalAgentToolScope): Promise<ExternalAgentToolSnapshot>;
  report(s: ExternalAgentToolScope, r: WorkerReportRecord, files?: ExternalAgentReportFile[], publicText?: string): Promise<unknown>;
  inspect(s: ExternalAgentToolScope, childTaskId: string): Promise<unknown>;
  memory?(s: ExternalAgentToolScope, tool: "kulo_memory_recall", args: Record<string, unknown>): Promise<unknown>;
  connectionsList?(s: ExternalAgentToolScope): Promise<unknown>;
  connectionUse?(s: ExternalAgentToolScope, i: { connectionId: string; operation: ConnectionUseOperation }): Promise<unknown>;
  browser?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  desktop?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  android?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  skill?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  web?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  livingSummary?(s: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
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
  const cleanResult = (v: unknown): unknown => {
    const s = JSON.stringify(v);
    if (s !== undefined && Buffer.byteLength(s) <= MCP_TEXT_MAX_BYTES) {
      const safe = redact(s);
      if (Buffer.byteLength(safe) <= MCP_TEXT_MAX_BYTES) return JSON.parse(safe);
    }
    const receipt = mcpReceipt(v);
    if (!receipt) fail("external_task_result_too_large", "结果过大，请先核对原状态，勿重复操作。");
    return JSON.parse(redact(JSON.stringify(receipt)));
  };
  const runGuarded = async (s: ExternalAgentToolScope, fn: () => Promise<unknown>) => { await read(s); return fn(); };
  const noSecret = (code: string, msg: string, ...vals: Array<string | undefined>) => { if (vals.some((v) => v !== undefined && redact(v) !== v)) fail(code, msg); };
  const runMem = (s: ExternalAgentToolScope, snap: ExternalAgentToolSnapshot, tool: "kulo_memory_recall", args: Record<string, unknown>) => {
    if (snap.ticket.memberExecution) fail("external_memory_unavailable", "本任务只能使用已提供的授权上下文。");
    if (!host.memory) fail("external_memory_unavailable", "记忆服务未启用。");
    if (!snap.ticket.projectId) fail("external_memory_project_required", "未关联工作目录的任务不能访问共享记忆库。");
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
    const scope: ExternalAgentToolScope = { envId: call.envId, runId: call.runId, taskId: call.taskId, runEpoch: call.runEpoch, inlineTextBytes: mcpTextBudget(call.inlineTextBytes) };
    const snap = await read(scope);
    if (!ALLOWED_TOOLS.has(call.name)) fail("external_task_tool_unknown", "不支持此工具。");

    if (call.name === "kulo_tool_output_read") {
      return host.readOutput?.(scope, call.args) ?? { status: "unavailable" };
    }
    const output = host.output?.(scope);
    const run = () => dispatch(call, scope, snap);
    const result = await (output ? output.invoke(call, run) : run());
    // Clean bounded text only. Image payloads are verified independently.
    if ((call.name === "kulo_artifact" || (call.name === "kulo_work" && call.args.action === "inspect")
        || (call.name === "kulo_browser" && call.args.action === "screenshot"))
        && isKuloMcpMultimodalResult(result)) {
      return { __kuloMcpContent: result.__kuloMcpContent, data: cleanResult(result.data), images: result.images };
    }
    return cleanResult(result);
  };

  async function dispatch(call: ExternalAgentToolCall, scope: ExternalAgentToolScope, snap: ExternalAgentToolSnapshot) {
    switch (call.name as ExternalAgentMcpToolName) {
      case "kulo_artifact":
        if (!host.artifact || snap.ticket.executionRoute?.version !== 1 || !snap.ticket.memberExecution ||
            snap.ticket.memberExecution.previewOnly || isEffectiveExternalReadOnly(snap.ticket)) fail("capability_disabled", "当前任务不能预览草稿。");
        if (!isArtifactPreviewArgs(call.args)) badArg("请用 preview 和相对 HTML 文件名，可选 root（cwd 或 scratch）、widths、motion。");
        return host.artifact(scope, call.args);
      case "kulo_work":
      case "kulo_context_recall":
      case "kulo_context":
        if (!host.execution || snap.ticket.executionRoute?.version !== 1) fail("external_task_scope_invalid", "本次执行未开放此工具。");
        return host.execution(scope, call.name as "kulo_context" | "kulo_work" | "kulo_context_recall", plainArgs(call.args));
      case "kulo_service":
        if (!snap.ticket.memberExecution || snap.ticket.parentTicketId || snap.ticket.schedule) {
          fail("external_task_scope_invalid", "只有当前委托的执行成员可以提交申请。");
        }
        return runCap(scope, host.service, call.args, "专业服务");
      case "kulo_task_context": {
        argsObj(call.args, []);
        const t = snap.ticket;
        const e = t.externalExecution;
        const stagedCwd = e?.stagedAppliedAt ? undefined : e?.stagedCwd;
        const { title, own, amended } = executionInput(t);
        return compact({
          taskId: t.id, title, goal: t.goal, goalSource: own ? "user request" : undefined,
          correctionPriority: amended ? "Latest confirmed user corrections apply." : undefined,
          scope: own && t.scope === t.goal ? undefined : t.scope, acceptance: t.acceptance, projectId: t.projectId,
          workspaceDir: stagedCwd ?? (e?.workspaceMode === "staged" ? undefined : t.workspaceDir), workspaceMode: e?.workspaceMode,
          stagedCwd, scratchNotesDir: t.scratchDir ? `${t.scratchDir}/notes` : undefined,
          readOnly: isEffectiveExternalReadOnly(t), member: t.memberExecution?.name, allowSubagents: false,
          hasConnections: Boolean(t.connectionIds?.length), children: Object.values(snap.children).map((c) => c.taskId),
        });
      }
      case "kulo_task_report": {
        const a = argsObj(call.args, ["state", "summary", "public_text", "deliverable", "question", "files", "proposed_facts"]);
        if (!["progress", "blocked", "ready", "failed"].includes(String(a.state))) fail("invalid_task_report_state", "汇报状态无效。");
        let files: ExternalAgentReportFile[] | undefined;
        if (a.files !== undefined) {
          if (!Array.isArray(a.files) || a.files.length > 16) badArg("文件列表无效。");
          files = a.files.map((raw) => {
            const i = argsObj(raw, ["path", "name", "mime_type", "caption", "public"]);
            if (i.public !== undefined && typeof i.public !== "boolean") badArg("公开标记须为布尔值。");
            return compact({
              public: i.public === true || undefined, path: textArg(i.path, "路径", 4096)!, name: textArg(i.name, "名称", 180, true),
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
        const publicText = textArg(a.public_text, "公开正文", 4000, true);
        try { checkPublicSelection(snap.ticket, report.state, publicText, files, redact); }
        catch (err) { badArg(err instanceof Error ? err.message : "请核查公开正文和文件选择。"); }
        return runGuarded(scope, () => host.report(scope, report, files, publicText));
      }
      case "kulo_memory_recall": {
        const a = argsObj(call.args, ["query", "budget", "max_tokens"]);
        assertOptInt(a.max_tokens, 100, 4000, "长度无效。");
        return runMem(scope, snap, "kulo_memory_recall", compact({ query: textArg(a.query, "检索词", 3000)!, scope: "project", budget: optBudget(a.budget), max_tokens: a.max_tokens }));
      }
      case "kulo_memory_ingest":
        fail("external_memory_readonly", "当前任务不能写入共享记忆。");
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
      case "kulo_agents":
      case "kulo_request_collaboration":
      case "kulo_collab_call":
        fail("external_collaboration_disabled", "执行中的任务不能再转派。请向原会话报告需要的协助。");
      case "kulo_child_task": {
        // A restored run can inspect the children it already owns. Old
        // permission flags never authorize listing roles or starting work.
        const childId = idArg(argsObj(call.args, ["task_id"]).task_id, "子任务编号");
        if (snap.ticket.memberExecution || !Object.values(snap.children).some(c => c.taskId === childId)) {
          fail("external_child_task_forbidden", "只能读取本任务已有的子任务。");
        }
        return runGuarded(scope, () => host.inspect(scope, childId));
      }
      case "kulo_browser":
        return runCap(scope, host.browser, call.args, "浏览器");
      case "kulo_desktop":
        return runCap(scope, host.desktop, call.args, "桌面操控");
      case "kulo_android":
        return runCap({ ...scope, callId: call.callId || randomUUID() }, host.android, call.args, "Android 设备控制");
      case "kulo_skill":
        return runCap(scope, host.skill, call.args, "Skill");
      case "kulo_web":
        return runCap(scope, host.web, call.args, "联网搜索与网页读取");
      case "kulo_living_summary": {
        if (snap.ticket.memberExecution) fail("external_memory_unavailable", "本任务不能访问共享摘要。");
        const safeArgs = plainArgs(call.args);
        if (typeof safeArgs.summary === "string") noSecret("external_memory_secret", "禁止写入凭据。", safeArgs.summary);
        if (!host.livingSummary) fail("capability_unavailable", "Living Summary 能力未启用。");
        return runGuarded(scope, () => host.livingSummary!(scope, safeArgs));
      }
      default: fail("external_task_tool_unknown", "不支持此工具。");
    }
  }
}
