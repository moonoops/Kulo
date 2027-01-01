import type * as P from "@kulo/protocol";
import {
  ARTIFACT_PREVIEW_CAPABILITY, EXTERNAL_AGENT_WEB_FETCH_ONLY_CAPABILITY, externalClientConnectionId, hasWorkerBasicOrFullIsolationCaps,
  hasWorkerStrictNetworkIsolationCaps, isEffectiveExternalReadOnly,
} from "@kulo/protocol";
import { executionBindingValid } from "./execution-wait-guard.js";
import { isSystemSpecialist } from "./workspace-system-agents.js";

export interface MainBrainToolSelection {
  envId: string; kind: P.ExternalAgentKind; posture: P.MainBrainPosture; capabilityHints?: P.AgentCapabilityHints; scoped?: boolean;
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

export function allowsNativeSearch(kind: P.CapabilityArbitrationInput["kind"], posture: P.MainBrainPosture,
  scope: P.CapabilityArbitrationInput["scope"] = "main") {
  return scope !== "main" || posture === "federated_os" || kind === "antigravity" || kind === "hermes";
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
  {
    builtin: ["kulo_skill_read"], mcp: "kulo_skill", chat: "direct",
    suppress: i => !i.host.hasSkills ? "no_skills" : undefined,
  },
  { builtin: ["kulo_skill_materialize"], chat: "task" },
  {
    builtin: ["web_fetch", "web_search"], mcp: "kulo_web", chat: "all",
    suppress: i => !i.kuloWebFetchOnly && i.nativeWebSearch && allowsNativeSearch(i.kind, i.posture, i.scope)
      ? "native_web_search" : undefined,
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

function previewFileAccess(t: Ticket, caps: readonly string[]) {
  // ACP opens an offline, read-only file channel. Pi already has its sandboxed worker Env.
  return !!(t.executionRoute?.version === 1 && executionBindingValid(t) && hasExecutionGrant(t)
    && !isEffectiveExternalReadOnly(t) && (t.projectId || t.externalExecution ? t.workspaceDir : t.scratchDir)
    && (t.externalExecution ? hasWorkerStrictNetworkIsolationCaps(caps) : hasWorkerBasicOrFullIsolationCaps(caps)));
}

/** Unlike a shared browser, a preview can see only this grant's offline draft. */
export function canPreviewArtifact(device: Readonly<P.EnvNodeDescriptor> | undefined,
  settings: Readonly<P.ComputerUseSettings>, t: Ticket): boolean {
  return !!(device?.online && device.executionKind === "pi-env" && device.id === t.envId && settings.browserEnabled
    && device.capabilities.includes(ARTIFACT_PREVIEW_CAPABILITY) && previewFileAccess(t, device.capabilities));
}

export const DEFAULT_HINTS_BY_KIND: Partial<Record<P.ExternalAgentKind, P.AgentCapabilityHints>> = {
  "claude-code": { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  codex: { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  antigravity: { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  opencode: { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  grok: { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  "gemini-cli": { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  cursor: { nativeWebSearch: false, imageInput: true, nativeBrowser: false },
  kiro: { nativeWebSearch: false, imageInput: true, nativeBrowser: false },
  copilot: { nativeWebSearch: false, imageInput: true, nativeBrowser: false },
  hermes: { nativeWebSearch: true, imageInput: true, nativeBrowser: true, posture: "federated_os" },
  openclaw: { nativeWebSearch: true, imageInput: true, nativeBrowser: true, posture: "federated_os" },
  pi: { httpMcp: true, nativeWebSearch: false, imageInput: true, nativeBrowser: false },
  dsh: { nativeWebSearch: false, imageInput: false, nativeBrowser: false },
};

// The isolated agy launcher allows search_web only. Codex chat has no native
// search grant, Claude workers already have WebFetch, and Pi has no web tools.
// Older Envs cannot restrict a combined tool to fetch, so keep it suppressed.
export function webFetchOnly(kind: P.ExternalAgentKind | undefined, hints: P.AgentCapabilityHints | undefined,
  caps: readonly string[] | undefined, scope: "main" | "member" | "worker"): true | undefined {
  if (scope === "member" || (kind !== "antigravity" && !(scope === "worker" && kind === "codex"))) return;
  const effective = hints ?? DEFAULT_HINTS_BY_KIND[kind];
  if (effective?.nativeWebSearch && effective.httpMcp !== false && caps?.includes(EXTERNAL_AGENT_WEB_FETCH_ONLY_CAPABILITY)) return true;
}

export function externalWorkerHints(binding: P.ExternalAgentBinding | undefined,
  clients: Readonly<Record<string, P.ExternalClientConnection>>, clientId?: string) {
  if (!binding) return;
  const matches = (c: P.ExternalClientConnection) => c.kind === binding.kind && c.envId === binding.envId && c.agentRef === binding.agentRef;
  const key = externalClientConnectionId(binding);
  const client = clientId ? clients[clientId] : clients[key] ?? Object.values(clients).find(matches);
  const defaults = DEFAULT_HINTS_BY_KIND[binding.kind];
  if (!client) return defaults;
  if (matches(client)) return client.capabilityHints ?? defaults;
  // Older keyed records may only contain hints. Honor an explicit opt-out
  // without borrowing a different member's positive capabilities.
  if (client === clients[key] && !client.kind && !client.envId && !client.agentRef) {
    return client.capabilityHints?.imageInput === false ? { ...defaults, imageInput: false } : defaults;
  }
  return { ...defaults, imageInput: false };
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
    (c !== ARTIFACT_PREVIEW_CAPABILITY || (settings.browserEnabled && !!ticket && previewFileAccess(ticket, caps))) &&
    (c !== "agent-browser" || (allowed && settings.browserEnabled)) &&
    (c !== "agent-desktop" || (allowed && settings.desktopEnabled)));
}

export function computerAccess(device: Readonly<P.EnvNodeDescriptor> | undefined,
  settings: Readonly<P.ComputerUseSettings>, ticket?: Ticket) {
  const online = device?.online && (!ticket || ticket.envId === device.id);
  const capabilities = online ? filterComputerCapabilities(device.capabilities, settings, ticket) : [];
  return { capabilities, browserEnabled: capabilities.includes("agent-browser"), desktopEnabled: capabilities.includes("agent-desktop") };
}
