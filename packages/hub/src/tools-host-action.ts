import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  HOST_ACTION_MAX_COMMAND_CHARS, HOST_ACTION_MAX_COMMANDS, HOST_ACTION_MAX_PATHS,
  HOST_ACTION_MAX_TIMEOUT_MS, redactSecrets, type HostActionResult, type HostInspectScope,
} from "@kulo/protocol";
import { jsonToolResult, optEnum, optNum, optStr, optStrArr, reqStr, strEnum, toolErrorResult, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import { isMainOrchestratorApi } from "./settings-doc.js";
import { resolveTicketExecutionScope } from "./state.js";

export type HostActionCaller =
  | { kind: "orchestrator"; conversationId: number; callId: string; toolTaskId?: number; isSettings?: boolean }
  | {
      kind: "worker"; conversationId: number; callId: string; ticketId: string; runEpoch: number;
      envId: string; readOnly: boolean; isSubagent: boolean; originConversationId: number;
    };

export type HostActionRunOutcome =
  | { status: "executed"; envId: string; envName: string; routedToHubFallback?: boolean; result: HostActionResult }
  | { status: "awaiting_orchestrator_decision"; requestId: string; envId: string; envName: string; message: string }
  | { status: "awaiting_user_confirmation"; cardId: string; envId: string; envName: string; message: string };

export type HostActionDecideOutcome =
  | { status: "executed"; requestId: string; envId: string; envName: string; result: HostActionResult; settledCardId?: string; message: string }
  | { status: "denied"; requestId: string; ticketId?: string; settledCardId?: string; message: string }
  | { status: "awaiting_user_confirmation"; requestId: string; cardId: string; envId: string; envName: string; message: string }
  | { status: "already_resolved"; requestId: string; message: string };

export interface HostActionController {
  inspect(
    caller: HostActionCaller,
    input: { envId?: string; scope: HostInspectScope; filter?: string; paths?: string[]; limit?: number },
    context: Context,
  ): Promise<{ envId: string; envName: string; routedToHubFallback?: boolean; result: HostActionResult }>;
  run(
    caller: HostActionCaller,
    input: { envId?: string; summary: string; commands: string[]; cwd?: string; timeoutMs?: number },
    context: Context,
  ): Promise<HostActionRunOutcome>;
  decide?(
    caller: Extract<HostActionCaller, { kind: "orchestrator" }>,
    input: { requestId: string; decision: "approve" | "deny" | "ask_user"; reason?: string },
    context: Context,
  ): Promise<HostActionDecideOutcome>;
}

const hasCtrl = (s: string) => /[\x00-\x1f\x7f]/.test(s);
const inIntRange = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

async function resolveCaller(api: ToolExecutionApi, audience: HostActionCaller["kind"], context: Context): Promise<HostActionCaller> {
  context.abortSignal?.throwIfAborted();
  const main = await isMainOrchestratorApi(api, context);
  context.abortSignal?.throwIfAborted();
  const conversationId = Number(api.conversationId);
  if (!Number.isSafeInteger(conversationId) || conversationId < 0) throw new Error("本机操作调用来源无效。");
  if (main.allowed) {
    if (audience !== "orchestrator") throw new Error("本机操作调用入口不匹配。");
    if (!main.isSettings) {
      const topicId = main.state?.conversationToTopic?.[String(api.conversationId)] ?? "root";
      if (main.state?.topics?.[topicId]?.deletedAt) throw new Error("当前会话已删除。");
    }
    const parsedTaskId = Number(api.taskId);
    return compact({
      kind: "orchestrator" as const, conversationId, callId: String(api.callId),
      toolTaskId: Number.isSafeInteger(parsedTaskId) ? parsedTaskId : undefined,
      isSettings: main.isSettings ? true : undefined,
    });
  }
  if (audience !== "worker") throw new Error("本机操作调用入口不匹配。");
  const scope = resolveTicketExecutionScope(main.state, api.conversationId);
  if (!scope || scope.ticket.status !== "running" || (scope.subagent && scope.subagent.state !== "running")) {
    throw new Error("本机操作需要正在运行的任务。");
  }
  if (scope.ticket.executionDomain === "android") throw new Error("Android 任务不支持电脑本机诊断或运维操作。");
  return {
    kind: "worker", conversationId, callId: String(api.callId), ticketId: scope.ticket.id,
    runEpoch: scope.ticket.runEpoch, envId: scope.ticket.envId, readOnly: scope.readOnly,
    isSubagent: scope.isSubagent, originConversationId: scope.ticket.originConversationId ?? 0,
  };
}

export function createHostActionTool(controller: HostActionController, audience: HostActionCaller["kind"]) {
  const isOrch = audience === "orchestrator";
  return defineTool({
    name: "kulo_host_action", deferred: true, replay: "unsafe",
    description:
      `Read-only host diagnostics (\`action='inspect'\`: cross-platform process list without env vars, listening ports, real user home path, and non-sensitive path existence/listing${isOrch ? "" : "—no approval required"}) and credential-isolated host maintenance outside the project workspace (\`action='run'\`: e.g. package install/uninstall, cleanup, user service control; ${isOrch ? "executes directly with full main-Agent authority" : "submitted to the main Agent for smart approval before execution"}, never escalates to sudo/root or exposes credentials). Group related maintenance steps into one \`run\` call. 关键词：本机诊断 进程列表 监听端口 宿主机排查 本机运维 安装卸载 清理软件`,
    parameters: toolObj({
      action: strEnum(["inspect", "run"] as const),
      env_id: optStr("Target device env ID (orchestrator only; Workers lock to their bound device). When omitted, targets the user's current computer (or falls back to the Hub host when sent from a phone). Explicitly pass the Hub host's env_id when inspecting Hub-hosted services such as Hindsight, Home Assistant, or connection bridges."),
      scope: optEnum(["summary", "processes", "ports"] as const, { description: "For action='inspect': summary (default), processes, or ports." }),
      filter: optStr("Optional case-insensitive filter keyword for processes or ports (e.g. 'hindsight' or '3000')."),
      paths: optStrArr("Optional host paths (up to 32, supports '~/' for real user home) to check existence/listing while respecting protected credential paths. When a directory result includes protectedEntriesOmitted=true, protected files were hidden by security policy—never infer that omitted files are missing or unconfigured."),
      limit: optNum("Optional max rows for processes/ports (1..200)."),
      summary: optStr("Required for action='run': concise 1-line summary of the host maintenance operation shown to the user."),
      commands: optStrArr("Required for action='run': 1..8 sequential shell commands to run inside the credential-isolated host maintenance sandbox."),
      cwd: optStr("Optional working directory for action='run' (supports '~/' for real user home; defaults to real user home)."),
      timeout_ms: optNum("Optional timeout in ms for action='run' (1000..600000, default 120000)."),
    }),
    execute: async (args, api, context) => {
      try {
        const caller = await resolveCaller(api, audience, context);
        const envId = args.env_id?.trim() || undefined;
        if (caller.kind === "worker" && envId && envId !== caller.envId) {
          return toolErrorResult(`Worker 仅允许在当前绑定设备 '${caller.envId}' 上执行本机操作。`);
        }
        if (args.action === "inspect") {
          if (args.filter !== undefined && (args.filter.length > 120 || hasCtrl(args.filter))) {
            throw new Error("filter 参数无效（最多 120 字符，不能包含控制字符）。");
          }
          if (args.limit !== undefined && !inIntRange(args.limit, 1, 200)) throw new Error("limit 需为 1~200 的整数。");
          if (args.paths !== undefined) {
            if (args.paths.length > HOST_ACTION_MAX_PATHS) throw new Error(`单次最多检查 ${HOST_ACTION_MAX_PATHS} 个路径。`);
            if (args.paths.some((i) => !i.trim() || i.length > 1024 || hasCtrl(i))) throw new Error("paths 包含无效路径。");
          }
          const outcome = await controller.inspect(caller, compact({
            envId, scope: (args.scope ?? "summary") as HostInspectScope,
            filter: args.filter?.trim() || undefined,
            paths: args.paths?.length ? args.paths.map((i) => i.trim()) : undefined,
            limit: args.limit,
          }), context);
          return jsonToolResult(outcome, { details: outcome as never });
        }

        if (caller.kind === "orchestrator" && caller.isSettings) {
          return toolErrorResult("设置助手仅支持 action='inspect' 只读诊断；如需变更宿主机请使用受控设置工具或主会话任务。");
        }
        if (caller.kind === "worker" && caller.readOnly) {
          return toolErrorResult("当前角色为只读模式，仅可使用 action='inspect' 诊断，不能执行本机变更命令。");
        }
        const summary = args.summary?.trim() ?? "";
        if (!summary || summary.length > 240) throw new Error("执行本机操作需要简短的 summary 说明（1~240 字符）。");
        const commands = (args.commands ?? []).map((c) => c.trim()).filter(Boolean);
        if (commands.length < 1 || commands.length > HOST_ACTION_MAX_COMMANDS) {
          throw new Error(`commands 需提供 1~${HOST_ACTION_MAX_COMMANDS} 条有效命令。`);
        }
        if (commands.some((c) => c.length > HOST_ACTION_MAX_COMMAND_CHARS || c.includes("\0"))) {
          throw new Error(`单条命令不能超过 ${HOST_ACTION_MAX_COMMAND_CHARS} 字符且不能包含空字节。`);
        }
        if (args.cwd !== undefined && (!args.cwd.trim() || args.cwd.length > 4096 || hasCtrl(args.cwd))) {
          throw new Error("cwd 参数无效。");
        }
        if (args.timeout_ms !== undefined && !inIntRange(args.timeout_ms, 1_000, HOST_ACTION_MAX_TIMEOUT_MS)) {
          throw new Error(`timeout_ms 需为 1000~${HOST_ACTION_MAX_TIMEOUT_MS} 的整数毫秒。`);
        }
        const outcome = await controller.run(caller, compact({
          envId, summary, commands, cwd: args.cwd?.trim() || undefined, timeoutMs: args.timeout_ms,
        }), context);
        if (outcome.status === "awaiting_user_confirmation" || outcome.status === "awaiting_orchestrator_decision") {
          return jsonToolResult(outcome, compact({ details: outcome as never, control: caller.kind === "worker" ? { terminate: true } : undefined }));
        }
        return jsonToolResult(outcome, { details: outcome as never, isError: !outcome.result.ok });
      } catch (error) {
        return toolErrorResult(redactSecrets(error instanceof Error ? error.message : "本机操作失败"));
      }
    },
  });
}

export function createHostActionDecideTool(controller: HostActionController) {
  return defineTool({
    name: "kulo_host_action_decide", deferred: true, replay: "unsafe",
    description: "Decide on a Worker's pending `kulo_host_action(run)` request (main Agent only). Audit the raw `commands`, `cwd`, and `envId` against the user's real intent: call `decision='approve'` to run immediately and resume the Worker (and settle any open card), `decision='deny'` with `reason` to reject/redirect the Worker, or `decision='ask_user'` to present an interactive confirmation card (Allow / Reject / Manual input) when risky or out of scope. 关键词：审批本机操作 批准拒绝Worker命令 本机运维裁决",
    parameters: toolObj({
      request_id: reqStr("Pending host action request ID (or card ID) from [KULO_HOST_ACTION_REQUEST]."),
      decision: strEnum(["approve", "deny", "ask_user"] as const),
      reason: optStr("Optional denial/redirection guidance for the Worker, or concise risk note shown on the card when decision='ask_user'."),
    }),
    execute: async (args, api, context) => {
      try {
        const caller = await resolveCaller(api, "orchestrator", context);
        if (caller.kind !== "orchestrator" || !controller.decide) return toolErrorResult("仅主智能体可以裁决本机操作申请。");
        const requestId = args.request_id.trim();
        if (!requestId) throw new Error("缺少 request_id。");
        const outcome = await controller.decide(caller, compact({ requestId, decision: args.decision, reason: args.reason?.trim() || undefined }), context);
        return jsonToolResult(outcome, { details: outcome as never });
      } catch (error) {
        return toolErrorResult(redactSecrets(error instanceof Error ? error.message : "裁决本机操作申请失败"));
      }
    },
  });
}
