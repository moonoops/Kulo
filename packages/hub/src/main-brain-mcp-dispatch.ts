import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { MainBrainToolHandler } from "@kulo/env";
import {
  MAIN_BRAIN_MCP_TOOL_NAMES,
  redactSensitiveText,
  type MainBrainMcpToolName,
  type TicketCardView,
} from "@kulo/protocol";
import { isSafeMemoryText } from "./hindsight.js";
import type { StopTicketOrigin } from "./ticket-control-service.js";
import type { DispatchTicketInput } from "./ticket-dispatch-service.js";
import type { DispatchTicketModelOutcome } from "./tools-router.js";

export const MAIN_BRAIN_MCP_RESULT_MAX_BYTES = 128 * 1024;
const ALLOWED_TOOL_NAMES = new Set<string>(MAIN_BRAIN_MCP_TOOL_NAMES);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface MainBrainAuthorizedTurn {
  conversationId: number;
  topicId: string;
  envId: string;
  inputEntryIds: number[];
  markPrivateHealth: () => void;
}

export interface MainBrainMcpDispatchDeps {
  authorizeToolCall(scope: {
    envId: string;
    conversationId: number;
    turnToken: string;
  }): MainBrainAuthorizedTurn | undefined;
  dispatchTicketForModel(
    params: DispatchTicketInput,
    context?: Context,
  ): Promise<DispatchTicketModelOutcome>;
  stopTicket(
    ticketId: string,
    reason: string | undefined,
    context?: Context,
    origin?: StopTicketOrigin,
  ): Promise<TicketCardView>;
  listTickets(conversationId: number, taskId?: string): Promise<unknown>;
  memoryRecall(query: string, budget?: "low" | "mid" | "high"): Promise<unknown>;
  memoryRetain(content: string): Promise<unknown>;
  historySearch(conversationId: number, query: string): Promise<unknown>;
  redact(text: string): string;
}

export class MainBrainMcpDispatchError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MainBrainMcpDispatchError";
  }
}

function fail(code: string, message: string): never {
  throw new MainBrainMcpDispatchError(code, message);
}

function argumentsObject(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("invalid_main_brain_tool_arguments", "主脑工具参数无效。");
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.includes(key)) {
      fail("invalid_main_brain_tool_arguments", `主脑工具参数包含不支持的字段 '${key}'。`);
    }
  }
  return obj;
}

function requireText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength || value.includes("\0")) {
    fail("invalid_main_brain_tool_arguments", `${label}无效。`);
  }
  return value.trim();
}

function optionalText(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  return requireText(value, label, maxLength);
}

function optionalStringArray(
  value: unknown,
  label: string,
  maxItems: number,
  maxLength: number,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) {
    fail("invalid_main_brain_tool_arguments", `${label}无效或超过上限。`);
  }
  return value.map((item) => requireText(item, label, maxLength));
}

function deriveDispatchTitle(goal: string): string {
  const firstLine = goal.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return firstLine.slice(0, 60) || "后台任务";
}

function authorizeTurn(
  deps: MainBrainMcpDispatchDeps,
  invocation: Parameters<MainBrainToolHandler>[0],
): MainBrainAuthorizedTurn {
  if (
    !invocation ||
    invocation.scopeKind !== "main" ||
    typeof invocation.envId !== "string" ||
    !invocation.envId.trim() ||
    typeof invocation.conversationId !== "number" ||
    !Number.isSafeInteger(invocation.conversationId) ||
    invocation.conversationId < 1 ||
    typeof invocation.turnToken !== "string" ||
    !invocation.turnToken.trim()
  ) {
    fail("main_brain_scope_invalid", "主脑工具调用上下文无效。");
  }
  const turn = deps.authorizeToolCall({
    envId: invocation.envId,
    conversationId: invocation.conversationId,
    turnToken: invocation.turnToken,
  });
  if (
    !turn ||
    turn.conversationId !== invocation.conversationId ||
    turn.envId !== invocation.envId ||
    !Array.isArray(turn.inputEntryIds) ||
    turn.inputEntryIds.length === 0
  ) {
    fail("main_brain_scope_invalid", "主脑回合授权无效或已过期。");
  }
  return turn;
}

/**
 * Hub-side dispatcher for ACP main-brain MCP tool calls (`kulo_memory`, `kulo_dispatch`, `kulo_tasks`).
 * Always attaches authenticated `originTurn` provenance (never `trustedManual`, never synthetic `originToolTaskId`).
 */
export function createMainBrainMcpDispatcher(deps: MainBrainMcpDispatchDeps): MainBrainToolHandler {
  const redact = (text: string): string => redactSensitiveText(deps.redact(text));

  const cleanResult = (value: unknown): unknown => {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      fail("main_brain_result_invalid", "主脑工具返回结果无效。");
    }
    const redacted = redact(serialized);
    if (Buffer.byteLength(redacted, "utf8") > MAIN_BRAIN_MCP_RESULT_MAX_BYTES) {
      fail("main_brain_result_too_large", "主脑工具返回结果过大，请缩小查询范围。");
    }
    return JSON.parse(redacted);
  };

  return async (invocation) => {
    const turn = authorizeTurn(deps, invocation);
    if (!ALLOWED_TOOL_NAMES.has(invocation.name)) {
      fail("main_brain_tool_unknown", "不支持此主脑工具。");
    }
    const toolName = invocation.name as MainBrainMcpToolName;
    const originTurn = {
      conversationId: turn.conversationId,
      inputEntryIds: [...turn.inputEntryIds],
    };

    switch (toolName) {
      case "kulo_memory": {
        const args = argumentsObject(invocation.args, ["action", "query", "content", "budget"]);
        const action = typeof args.action === "string" ? args.action : "";
        if (action === "recall") {
          const query = requireText(args.query, "记忆检索词", 3000);
          const budget = args.budget === undefined ? undefined : String(args.budget);
          if (budget !== undefined && budget !== "low" && budget !== "mid" && budget !== "high") {
            fail("invalid_main_brain_tool_arguments", "记忆检索预算无效。");
          }
          return cleanResult(await deps.memoryRecall(query, budget));
        }
        if (action === "retain") {
          const content = requireText(args.content, "记忆内容", 16_000);
          if (deps.redact(content) !== content || redact(content) !== content || !isSafeMemoryText(content)) {
            fail("main_brain_memory_secret", "长期记忆禁止写入凭据、口令或密钥明文。");
          }
          return cleanResult(await deps.memoryRetain(content));
        }
        if (action === "history_search") {
          const query = requireText(args.query, "历史检索词", 3000);
          return cleanResult(await deps.historySearch(turn.conversationId, query));
        }
        fail("invalid_main_brain_tool_arguments", "kulo_memory 仅支持 recall、retain 或 history_search。");
      }

      case "kulo_dispatch": {
        const args = argumentsObject(invocation.args, [
          "goal",
          "target_device",
          "project_id",
          "agent",
          "read_only",
          "scope",
          "acceptance",
          "attachments",
        ]);
        const goal = redact(requireText(args.goal, "任务目标", 16_000));
        const targetDevice = optionalText(args.target_device, "目标设备", 120);
        const projectId = optionalText(args.project_id, "项目编号", 120);
        const agent = optionalText(args.agent, "智能体", 120);
        if (args.read_only !== undefined && typeof args.read_only !== "boolean") {
          fail("invalid_main_brain_tool_arguments", "read_only 必须是布尔值。");
        }
        const scope = optionalText(args.scope, "任务范围", 4000);
        const acceptance = optionalText(args.acceptance, "验收标准", 4000);
        const attachments = optionalStringArray(args.attachments, "附件列表", 16, 200);

        const dispatchParams: DispatchTicketInput = {
          commandId: `main-brain:${turn.conversationId}:${randomUUID()}`,
          title: deriveDispatchTitle(goal),
          goal,
          scope: scope ? redact(scope) : goal,
          ...(acceptance ? { acceptance: redact(acceptance) } : {}),
          ...(targetDevice ? { envId: targetDevice } : {}),
          ...(projectId ? { projectId } : {}),
          ...(agent ? { role: agent } : {}),
          ...(args.read_only === true ? { workspaceMode: "read_only" } : {}),
          ...(attachments?.length ? { attachmentIds: attachments } : {}),
          originConversationId: turn.conversationId,
          originTurn,
        };
        const outcome = await deps.dispatchTicketForModel(dispatchParams, BACKGROUND_CONTEXT);
        return cleanResult({
          ticket: outcome.ticket,
          ...(outcome.inlineDelivery ? { inline_delivery: outcome.inlineDelivery } : {}),
          ...(outcome.blockedByPendingMerge ? { blocked_by_pending_merge: outcome.blockedByPendingMerge } : {}),
        });
      }

      case "kulo_tasks": {
        const args = argumentsObject(invocation.args, ["action", "task_id", "reason"]);
        const action = typeof args.action === "string" ? args.action : "";
        if (action === "status") {
          const taskId = optionalText(args.task_id, "任务编号", 120);
          return cleanResult(await deps.listTickets(turn.conversationId, taskId));
        }
        if (action === "stop") {
          const taskId = requireText(args.task_id, "任务编号", 120);
          const reason = optionalText(args.reason, "停止原因", 500);
          const card = await deps.stopTicket(
            taskId,
            reason ?? "主脑按当前对话请求停止任务",
            BACKGROUND_CONTEXT,
            {
              conversationId: turn.conversationId,
              originTurn,
            },
          );
          return cleanResult({ ticket: card });
        }
        fail("main_brain_task_action_denied", "当前主脑任务工具仅支持 status 与 stop 操作。");
      }
    }
  };
}
