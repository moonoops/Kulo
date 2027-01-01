import { isDeepStrictEqual } from "node:util";
import { redactSensitiveText } from "@kulo/protocol";
import type { ExternalDriverContext } from "./external-agent-drivers.js";
import { asObj, asStr, isObj, sha256, V, type ExternalAgentRpc, type RpcValue } from "./external-agent-rpc.js";
import {
  getActiveLoopbackMcpPorts, MAIN_BRAIN_MCP_SERVER_NAME, TASK_MCP_SERVER_NAME, type LoopbackMcpServer,
} from "./loopback-mcp-server.js";

export const codexServerName = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_") || TASK_MCP_SERVER_NAME;

export function managedCodexServer(ctx: ExternalDriverContext, probe: boolean) {
  const mcp = ctx.managedMcp;
  if (!mcp || probe || ctx.connectionCheck || ctx.prewarmOnly || ctx.binding.kind !== "codex") return;
  const { server, port } = mcp;
  if ((server.name !== MAIN_BRAIN_MCP_SERVER_NAME && server.name !== TASK_MCP_SERVER_NAME)
    || !mcp.enabledTools.length || !ctx.servers.includes(server)
    || ctx.servers.filter(s => codexServerName(s.name) === server.name).length !== 1
    || server.url !== `http://127.0.0.1:${port}/mcp` || !getActiveLoopbackMcpPorts().has(port)) {
    mcp.delivery?.downgrade();
    return;
  }
  return mcp;
}

// The effective feature belongs to the opened thread (including a resumed
// thread's project config). Query just this flag instead of reading user config.
export async function checkCodexToolMode(rpc: ExternalAgentRpc, threadId: string, mcp?: LoopbackMcpServer) {
  if (!mcp?.delivery?.enhanced) return;
  const name = "code_mode_only_strict_3p_tools";
  const flags = await rpc.call("experimentalFeature/list", { threadId, names: [name] }, 3_000)
    .then(result => result.data, () => undefined);
  if (!Array.isArray(flags) || flags.length !== 1 || flags[0]?.name !== name || flags[0]?.enabled !== false) {
    mcp.delivery.downgrade();
  }
}

type Scope = {
  submitted: boolean; closed: boolean; cancelReq: boolean; sid?: string; turnId?: string; confirmedTurnId?: string;
};
type Call = { id: string; turnId: string; tool: string; args: RpcValue; request?: string | number };
const fields = new Set(["threadId", "turnId", "serverName", "environmentId", "mode", "message", "requestedSchema", "_meta"]);
const metaFields = new Set(["codex_approval_kind", "persist", "tool_name", "tool_params", "tool_params_display",
  "tool_annotations", "tool_description", "tool_title"]);
const emptyForm = { type: "object", properties: {} };

// Codex 0.180.0 does not include a tool call ID in the approval form. Require
// exactly one live item with the same original arguments, never the display text.
export function codexMcpApprovals(ctx: ExternalDriverContext, mcp: LoopbackMcpServer, state: Scope) {
  const { server } = mcp;
  const calls = new Map<string, Call>();
  const seen = new Set<string>();
  const requests = new Set<string | number>();
  const active = (p: RpcValue) => state.submitted && !state.closed && !state.cancelReq && !!state.sid && p.threadId === state.sid;
  const observe = (method: string, p: RpcValue) => {
    if (!active(p)) return;
    if (method === "serverRequest/resolved") {
      if (typeof p.requestId === "number" || typeof p.requestId === "string") requests.add(p.requestId);
      for (const call of calls.values()) {
        if (call.request !== undefined && call.request === p.requestId) calls.delete(call.id);
      }
      return;
    }
    if ((method !== "item/started" && method !== "item/completed") || !V.clean(256)(p.turnId) ||
      (state.turnId && state.turnId !== p.turnId)) return;
    const item = asObj(p.item);
    const id = asStr(item.id), tool = asStr(item.tool);
    if (item.type !== "mcpToolCall" || !V.clean(256)(id)) return;
    if (method === "item/completed" || seen.has(id)) {
      calls.delete(id);
      seen.add(id);
      return;
    }
    seen.add(id);
    if (item.status !== "inProgress" || item.server !== server.name || item.environmentId != null
      || item.appContext != null || item.pluginId != null || item.mcpAppUi != null
      || !mcp.enabledTools.includes(tool) || !isObj(item.arguments) || !mcp.validCall(tool, item.arguments)) return;
    calls.set(id, { id, turnId: asStr(p.turnId), tool, args: item.arguments });
  };

  const approve = async (p: RpcValue, id: string | number) => {
    const meta = asObj(p._meta);
    if (!active(p) || !state.confirmedTurnId || state.confirmedTurnId !== p.turnId || state.turnId !== p.turnId
      || !((Number.isSafeInteger(id) && Number(id) >= 0) || V.clean(256)(id)) || requests.has(id)
      || p.mode !== "form" || p.serverName !== server.name || p.environmentId != null
      || !asStr(p.message).trim() || !isDeepStrictEqual(p.requestedSchema, emptyForm)
      || Object.keys(p).some(k => !fields.has(k)) || Object.keys(meta).some(k => !metaFields.has(k))
      || (meta.persist !== undefined && meta.persist !== "session" && meta.persist !== "always"
        && !isDeepStrictEqual(meta.persist, ["session", "always"]))
      || meta.codex_approval_kind !== "mcp_tool_call" || !isObj(meta.tool_params)) return false;
    requests.add(id);
    const matching = () => [...calls.values()].filter(call => call.turnId === p.turnId && call.tool === meta.tool_name
      && isDeepStrictEqual(call.args, meta.tool_params));
    const matches = matching(), call = matches[0];
    if (!call || matches.length !== 1 || call.request !== undefined) return false;
    call.request = id;
    const valid = () => active(p) && state.turnId === call.turnId && mcp.server === server && server.name === p.serverName
      && managedCodexServer(ctx, false) === mcp && mcp.enabledTools.includes(call.tool) && mcp.validCall(call.tool, call.args);
    try {
      ctx.assertWorkspace?.();
      if (!valid()) return false;
      if (mcp.grantedTaskCall(call.tool, call.args)) return true;
      const requestHash = sha256(JSON.stringify([p.threadId, p.turnId, id, call.id, server.name, call.tool, call.args]));
      const decision = await ctx.permission(`codex:${requestHash}`,
        `${server.name}/${call.tool}: ${redactSensitiveText(JSON.stringify(call.args))}`,
        [{ id: "allow", label: "Allow once", kind: "allow_once" }, { id: "deny", label: "Reject", kind: "reject_once" }],
        // This is an MCP action, not a command eligible for shell auto-approval.
        call.tool, { toolKind: "mcp", rawInput: call.args, requestHash });
      if (decision !== "allow") return false;
      ctx.assertWorkspace?.();
      return valid() && calls.get(call.id) === call && matching().length === 1;
    } catch {
      ctx.event("state", "Codex MCP approval unavailable or expired");
      return false;
    }
  };
  return { observe, approve };
}
