import type * as P from "@kulo/protocol";
import { isSystemSpecialist } from "./workspace-system-agents.js";

export interface MainBrainToolSelection {
  envId: string; kind: P.ExternalAgentKind; posture: P.MainBrainPosture; capabilityHints?: P.AgentCapabilityHints;
}

type Ticket = Readonly<P.TicketRecord>;
type McpName = P.ExternalAgentMcpToolName & P.MainBrainMcpToolName;
interface ExecutionCapability {
  /** Pi tools are the original registrations, including schemas and replay policy. */
  builtin: readonly string[];
  /** Access from a scoped conversation. Device operations run in a separate task. */
  chat: "all" | "direct" | "task";
  mcp?: McpName;
  suppress?: (input: P.CapabilityArbitrationInput) => string | undefined;
}

// One entry per shared capability. MCP can expose several Pi operations through
// one tool. Discovery and handoff are native to the respective transports.
export const executionCapabilities: readonly ExecutionCapability[] = [
  { builtin: ["tool_search"], chat: "direct" },
  {
    builtin: ["kulo_browser"], mcp: "kulo_browser", chat: "task",
    suppress: i => !i.host.browserEnabled ? "host_disabled"
      : i.nativeBrowser && i.posture === "federated_os" ? "native_browser" : undefined,
  },
  {
    builtin: ["kulo_desktop"], mcp: "kulo_desktop", chat: "task",
    suppress: i => !i.host.desktopEnabled ? "host_disabled" : undefined,
  },
  { builtin: ["kulo_computer_handoff"], chat: "task" },
  {
    builtin: ["kulo_skill_read"], mcp: "kulo_skill", chat: "direct",
    suppress: i => !i.host.hasSkills ? "no_skills" : undefined,
  },
  { builtin: ["kulo_skill_materialize"], chat: "task" },
  {
    builtin: ["web_fetch", "web_search"], mcp: "kulo_web", chat: "all",
    suppress: i => i.nativeWebSearch && !(i.scope === "main" && i.posture === "isolated_brain"
      && i.kind !== "antigravity" && i.kind !== "hermes") ? "native_web_search" : undefined,
  },
];

export const executionToolNames: ReadonlySet<string> = new Set(executionCapabilities.flatMap(c => c.builtin));
const chatAccess = new Map(executionCapabilities.flatMap(c =>
  [...c.builtin, ...(c.mcp ? [c.mcp] : [])].map(name => [name, c.chat] as const)));

export function scopedExecutionTool(name: string, direct?: string) {
  const access = chatAccess.get(name);
  return access === "all" || (access === "direct" && !!direct && !isSystemSpecialist(direct));
}

// This is a ceiling, not an authentication check. The caller also verifies the
// current conversation, member, model, grant revision and execution epoch.
export function hasExecutionGrant(t: Ticket) {
  const m = t.memberExecution;
  if (!m || m.version !== 1 || m.previewOnly || !m.grantKey || t.schedule || t.parentTicketId
      || !["private", "topic", "item"].includes(m.scope)
      || isSystemSpecialist(m.memberId) || !m.memberId || t.executionDomain !== "computer") return false;
  if (m.mode === "self" ? m.authorId !== m.memberId
    : m.mode !== "delegated" || m.authorId !== "kulo" || m.memberId === m.authorId) return false;
  return (Number.isSafeInteger(m.sourceEntryId) && m.sourceEntryId! > 0) || t.agentAssignment?.source === "manual";
}

function hasComputerGrant(t: Ticket) {
  if (t.executionDomain === "android") return false;
  if (!t.memberExecution) return !t.executionVersion;
  if (!hasExecutionGrant(t)) return false;
  // A model-selected Env or an attached directory is not a grant to share a
  // personal screen with a group. Only an owner-selected target qualifies.
  return t.memberExecution.scope === "private" || t.envBinding === "message_target" || t.envBinding === "topic_target";
}

export function filterComputerCapabilities(caps: readonly string[], settings: Readonly<P.ComputerUseSettings>, ticket?: Ticket) {
  const allowed = !ticket || hasComputerGrant(ticket);
  return caps.filter(c =>
    (c !== "agent-browser" || (allowed && settings.browserEnabled)) &&
    (c !== "agent-desktop" || (allowed && settings.desktopEnabled)));
}

export function computerAccess(device: Readonly<P.EnvNodeDescriptor> | undefined,
  settings: Readonly<P.ComputerUseSettings>, ticket?: Ticket) {
  const online = device?.online && (!ticket || ticket.envId === device.id);
  const capabilities = online ? filterComputerCapabilities(device.capabilities, settings, ticket) : [];
  return { capabilities, browserEnabled: capabilities.includes("agent-browser"), desktopEnabled: capabilities.includes("agent-desktop") };
}
