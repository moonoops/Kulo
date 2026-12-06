import {
  EXTERNAL_AGENT_MEMORY_MODE_CAPABILITY, EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY,
  isEffectiveExternalReadOnly, isPersonalExternalAgentKind,
  type ExternalAgentInputAttachment, type ExternalAgentKind, type ExternalAgentRequest,
  type ExternalMemoryMode, type ExternalWorkspaceMode, type KuloLanguage, type TicketRecord,
} from "@kulo/protocol";
import { compact } from "../core/validation.js";

export const DEFAULT_EXTERNAL_AGENT_ROLE_PROMPT =
  "Follow repository conventions, verify changes with real checks, report actual outcomes and file paths, and hand back to Kulo if scope expansion or cross-agent collaboration is needed.";
const DEFAULT_EXTERNAL_AGENT_ROLE_PROMPT_ZH =
  "遵循仓库既有约定与任务边界，完成改动后执行真实检查验证，向主 Agent 汇报具体结论、改动路径与验证证据；若需扩大范围或跨智能体协作，及时交回主 Agent 决策。";

export const defaultExternalAgentRolePrompt = (language?: KuloLanguage): string =>
  language === "en" ? DEFAULT_EXTERNAL_AGENT_ROLE_PROMPT : DEFAULT_EXTERNAL_AGENT_ROLE_PROMPT_ZH;

export function isDefaultExternalAgentRolePrompt(raw: string | undefined): boolean {
  const trimmed = raw?.trim();
  return Boolean(trimmed && (trimmed === DEFAULT_EXTERNAL_AGENT_ROLE_PROMPT || trimmed === DEFAULT_EXTERNAL_AGENT_ROLE_PROMPT_ZH));
}

export function defaultExternalAgentWhenToUse(kind: string, language?: KuloLanguage): string {
  const personal = isPersonalExternalAgentKind(kind);
  if (language === "en") {
    return personal
      ? "Tasks explicitly assigned to this agent by the user."
      : "Code implementation, refactoring, debugging, and verification delegated and reviewed by the coordinator.";
  }
  return personal
    ? "仅在用户明确点名该智能体时委派执行。"
    : "复杂代码实现、重构排障与终端验证，由主 Agent 拆解派发并在交卷后验收。";
}

export function isEphemeralTableWorkspaceDir(workspaceDir: string | undefined, ticketId: string | undefined): boolean {
  const cleanDir = workspaceDir?.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const cleanId = ticketId?.trim();
  if (!cleanDir || !cleanId) return false;
  return new RegExp(`(?:^|/)table/${cleanId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:-[a-z0-9-]{1,28})?$`, "i").test(cleanDir);
}

export function isLightweightStandaloneExternalTask(params: {
  ticket: Readonly<TicketRecord>;
  effectiveReadOnly: boolean;
  allowSubagents: boolean;
  memoryEnabled: boolean;
  hasConnections: boolean;
}): boolean {
  const { ticket, effectiveReadOnly, allowSubagents, memoryEnabled, hasConnections } = params;
  return !ticket.projectId && !ticket.schedule && effectiveReadOnly && !ticket.parentTicketId && !ticket.reviewTicketId &&
    !ticket.boardId && !(ticket.inputAttachmentIds?.length) && !allowSubagents && !memoryEnabled && !hasConnections &&
    isEphemeralTableWorkspaceDir(ticket.workspaceDir, ticket.id);
}

export interface MaterializedExternalAttachment {
  id?: string; name: string; mimeType: string; path: string; size?: number; sha256?: string;
}

export interface ExternalAgentPromptInput {
  ticket: Readonly<TicketRecord>;
  bindingKind?: ExternalAgentKind;
  instructions?: string;
  workspaceMode: ExternalWorkspaceMode;
  projectName?: string;
  recalledMemory?: string;
  boardContext?: string;
  reviewContext?: string;
  materialized: ReadonlyArray<MaterializedExternalAttachment>;
  followUp?: string;
  localEnvId?: string;
  allowSubagents?: boolean;
  memoryEnabled?: boolean;
  memoryMode?: ExternalMemoryMode;
  hasConnections?: boolean;
  taskTools?: boolean;
}

export interface BuiltExternalAgentPrompt {
  developerInstructions: string;
  userPrompt: string;
  combinedPrompt: string;
}

export interface BudgetedExternalContextSections {
  reviewContext?: string;
  boardContext?: string;
  contextSummary?: string;
  recalledMemory?: string;
}

const TOTAL_CONTEXT_BUDGET = 16_000;
const DEVELOPER_INSTRUCTIONS_MAX = 24_000;
const MAX_IMAGE_CANDIDATES = 8;
const IMAGE_MIME_SET = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const XML_RESERVED_TAG_RE = /<(?=\/?(?:task|context_summary|task_board|review_pack|recalled_memory|attachments|follow_up|kulo_instructions|kulo_worker_project)\b)/gi;

export const escapeXmlAttr = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&apos;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const escapeXmlContent = (value: string): string => value.replace(XML_RESERVED_TAG_RE, "&lt;");

export function xmlTag(tag: string, body: string, attrs?: Record<string, string>, escapeBody = true): string {
  const attrStr = attrs ? Object.entries(attrs).map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`).join("") : "";
  return `<${tag}${attrStr}>\n${escapeBody ? escapeXmlContent(body) : body}\n</${tag}>`;
}

export const stripMemoryContextHeader = (raw: string): string =>
  raw.replace(/^\[KULO_MEMORY_CONTEXT[^\]]*\]\r?\n(?:Historical shared project work records[^\r\n]*:\r?\n)?/i, "").trim();

export function fitSectionBudget(raw: string | undefined, cap: number, remaining: number, suffix: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || remaining <= 0) return undefined;
  const budget = Math.min(cap, remaining);
  if (trimmed.length <= budget) return trimmed;
  if (budget <= suffix.length + 16) return undefined;
  return `${trimmed.slice(0, budget - suffix.length).trimEnd()}${suffix}`;
}

export function budgetExternalContextSections(input: {
  reviewContext?: string; boardContext?: string; contextSummary?: string; recalledMemory?: string; memoryEnabled?: boolean;
}): BudgetedExternalContextSections {
  let remaining = TOTAL_CONTEXT_BUDGET;
  const take = (raw: string | undefined, cap: number, suffix = "\n[Truncated]"): string | undefined => {
    const fitted = fitSectionBudget(raw, cap, remaining, suffix);
    if (fitted) remaining -= fitted.length;
    return fitted;
  };
  const reviewContext = take(input.reviewContext, 6_000);
  const boardContext = take(input.boardContext, 3_000);
  const contextSummary = take(input.contextSummary, 4_000);
  const cleanedMemory = input.recalledMemory ? stripMemoryContextHeader(input.recalledMemory) : undefined;
  const recalledMemory = take(cleanedMemory, 3_500, input.memoryEnabled ? "\n[Truncated; call kulo_memory_recall for more]" : "\n[Truncated]");
  return compact({ reviewContext, boardContext, contextSummary, recalledMemory });
}

export function selectImageAttachmentCandidates(materialized: ReadonlyArray<MaterializedExternalAttachment>): ExternalAgentInputAttachment[] {
  const results: ExternalAgentInputAttachment[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  for (const item of materialized) {
    if (results.length >= MAX_IMAGE_CANDIDATES) break;
    const base = item.mimeType.trim().toLowerCase().split(";")[0]?.trim() ?? "";
    const mimeType = base === "image/jpg" ? "image/jpeg" : base;
    if (!IMAGE_MIME_SET.has(mimeType) || !item.path || (item.id && seenIds.has(item.id)) || seenPaths.has(item.path)) continue;
    if (item.id) seenIds.add(item.id);
    seenPaths.add(item.path);
    results.push(compact({ id: item.id, name: item.name, mimeType, path: item.path, size: item.size, sha256: item.sha256 }));
  }
  return results;
}

export function formatCrossDeviceGuard(
  ticket: Pick<TicketRecord, "envId" | "envBinding" | "senderSource">,
  localEnvId = "local",
  style: "worker" | "external_tools" | "external_plain" = "worker",
): string | undefined {
  const isHubHost = (id: string | undefined) => id === localEnvId || (localEnvId === "local" && id === "local");
  const sender = isHubHost(ticket.envId) && (ticket.envBinding === undefined || ticket.envBinding === "hub_local") &&
    ticket.senderSource && !isHubHost(ticket.senderSource.deviceId) ? ticket.senderSource : undefined;
  if (!sender) return undefined;
  if (style === "worker") {
    return `- Cross-Device Guard: Requested from user device "${sender.name}" (\`${sender.deviceId}\`), executing on Hub \`local\`. Never read Hub host personal folders (e.g. ~/Desktop, ~/Downloads) as user files; if the task requires "${sender.name}" local files, ports, apps, or browser state, immediately report \`blocked\`.`;
  }
  const action = style === "external_tools"
    ? "immediately report blocked"
    : `immediately stop and state what prerequisite on "${sender.name}" is blocking you`;
  return `Cross-Device Guard: Requested from user device "${sender.name}" (${sender.deviceId}), executing on Hub "local". Never read Hub host personal folders (e.g. ~/Desktop, ~/Downloads) as user files; if the task requires "${sender.name}" local files, ports, apps, or browser state, ${action}.`;
}

function buildWorkspaceSection(ticket: Readonly<TicketRecord>, workspaceMode: ExternalWorkspaceMode, projectName?: string): string {
  const effectiveReadOnly = workspaceMode === "read_only" || isEffectiveExternalReadOnly(ticket);
  const notesPath = ticket.scratchDir ? `${ticket.scratchDir}/notes` : "scratch/notes";
  if (ticket.projectId) {
    const projectLine = `Project: ${projectName ?? ticket.projectId} (project_id=${ticket.projectId})`;
    const modeLine = effectiveReadOnly
      ? `Workspace Mode: read_only — inspect and analyze only; never modify project files. Write any notes or long standalone audit reports only to ${notesPath}, or return them directly in your final response / kulo_task_report(deliverable).`
      : workspaceMode === "staged"
        ? "Workspace Mode: staged clone — your current working directory is an isolated staged working copy. Edit and run checks strictly inside the current working directory; the coordinator will review and merge your diff."
        : `Workspace Mode: direct — bound directly to project directory (${ticket.workspaceDir}). Keep edits strictly within authorized scope.`;
    return `${projectLine}\n${modeLine}`;
  }
  return effectiveReadOnly
    ? `Workspace Mode: read_only — standalone task directory (${ticket.workspaceDir}). Inspect and analyze only; never modify files. Write any notes or long standalone reports only to ${notesPath}, or return them directly in your final response / kulo_task_report(deliverable).`
    : `Workspace Mode: standalone task directory (${ticket.workspaceDir}).`;
}

function capDeveloperInstructions(sections: Array<string | undefined>): string {
  const combined = sections.filter(Boolean).join("\n\n");
  return combined.length <= DEVELOPER_INSTRUCTIONS_MAX
    ? combined
    : `${combined.slice(0, DEVELOPER_INSTRUCTIONS_MAX - 16).trimEnd()}\n[Truncated]`;
}

function buildDeveloperInstructions(params: {
  ticket: Readonly<TicketRecord>; bindingKind?: ExternalAgentKind; instructions?: string;
  workspaceMode: ExternalWorkspaceMode; projectName?: string; localEnvId?: string;
  allowSubagents: boolean; memoryEnabled: boolean; memoryMode?: ExternalMemoryMode;
  hasConnections: boolean; taskTools: boolean; lightweight: boolean;
}): string {
  const { ticket, bindingKind, instructions, workspaceMode, projectName, localEnvId, allowSubagents, memoryEnabled, memoryMode, hasConnections, taskTools, lightweight } = params;
  const effectiveReadOnly = workspaceMode === "read_only" || isEffectiveExternalReadOnly(ticket);
  const rolePrompt = instructions?.trim();
  if (bindingKind === "grok-bot" || lightweight) {
    return capDeveloperInstructions([
      effectiveReadOnly
        ? "Read-only mode: delegated task from Kulo. Reply directly without modifying files."
        : "Delegated task from Kulo. Reply directly with your findings or answer.",
      rolePrompt && !isDefaultExternalAgentRolePrompt(rolePrompt) ? rolePrompt : undefined,
      formatCrossDeviceGuard(ticket, localEnvId, "external_plain"),
    ]);
  }
  const reportingLines = [
    "Reporting Contract:",
    "- For routine text-only answers, return a concise technical summary of actual changes or findings, exact file paths, and real verification results directly in your final response.",
    "- If blocked, state concrete evidence and what prerequisite or decision is needed.",
    ...(taskTools ? [
      "- Use `kulo_task_report` when reporting milestone progress, a blocking question (`state=\"blocked\"` with `question`), staging artifact files (`files`), or delivering a structured final report (`state=\"ready\"` / `\"failed\"`).",
      "- After calling `kulo_task_report` with `state=\"ready\"`, `\"blocked\"`, or `\"failed\"`, end your turn immediately with one brief sentence; do not repeat the full report or make further edits.",
      "- For long standalone design proposals or multi-section audit reports, save the full Markdown document in your scratch notes directory and stage it via `kulo_task_report` `files`, keeping your text summary to core conclusions and trade-offs.",
      "- Use `kulo_task_context` if you need to re-check task scope, workspace mode, or scratch paths.",
    ] : []),
  ];
  const optionalTools = taskTools ? [
    ...(allowSubagents ? ["- Collaboration (`kulo_agents`, `kulo_request_collaboration`, `kulo_child_task`): prefer solving directly with your own tools unless another Kulo agent's distinct capability or specialization is clearly needed. Reuse `request_id` on retry. If `kulo_request_collaboration` returns `requiresParentYield: true`, immediately stop and hand back to the coordinator — never poll `kulo_child_task` in a loop."] : []),
    ...(memoryEnabled ? [memoryMode === "builtin"
      ? "- Shared Project Memory (`kulo_memory_recall`, `kulo_memory_ingest`): query shared project history when needed or record newly verified non-secret project findings."
      : "- Shared Project Memory (`kulo_memory_recall`, `kulo_memory_search_pages`, `kulo_memory_read_page`, `kulo_memory_ingest`, `kulo_memory_reflect`): query shared project history when needed or record newly verified non-secret project findings."] : []),
    ...(hasConnections ? ["- Authorized Connections (`kulo_connections`, `kulo_connection_use`): inspect and invoke connections authorized for this task without requesting raw credentials."] : []),
  ] : [];
  return capDeveloperInstructions([
    "You are an external specialist agent executing a bounded task delegated by Kulo's coordinator. Your final output and any workspace changes will be reviewed by the coordinator before final delivery.",
    rolePrompt,
    buildWorkspaceSection(ticket, workspaceMode, projectName),
    formatCrossDeviceGuard(ticket, localEnvId, taskTools ? "external_tools" : "external_plain"),
    reportingLines.join("\n"),
    optionalTools.length ? ["Optional Kulo MCP Tools:", ...optionalTools].join("\n") : undefined,
  ]);
}

function resolveExternalFlags(input: {
  ticket: Readonly<TicketRecord>; bindingKind?: ExternalAgentKind; workspaceMode: ExternalWorkspaceMode;
  allowSubagents: boolean; memoryEnabled: boolean; hasConnections: boolean; taskTools: boolean;
}) {
  const effectiveReadOnly = input.workspaceMode === "read_only" || isEffectiveExternalReadOnly(input.ticket);
  const clientSupportsMcp = input.bindingKind !== "grok-bot";
  const effectiveAllowSubagents = clientSupportsMcp && input.allowSubagents;
  const effectiveMemoryEnabled = clientSupportsMcp && Boolean(input.ticket.projectId) && input.memoryEnabled;
  const effectiveHasConnections = clientSupportsMcp && input.hasConnections;
  const lightweight = clientSupportsMcp && isLightweightStandaloneExternalTask({
    ticket: input.ticket, effectiveReadOnly, allowSubagents: effectiveAllowSubagents,
    memoryEnabled: effectiveMemoryEnabled, hasConnections: effectiveHasConnections,
  });
  return {
    effectiveReadOnly, clientSupportsMcp, effectiveAllowSubagents, effectiveMemoryEnabled,
    effectiveHasConnections, lightweight, effectiveTaskTools: clientSupportsMcp && !lightweight && input.taskTools,
  };
}

function formatAttachmentBlock(materialized: ReadonlyArray<MaterializedExternalAttachment>): string {
  if (!materialized.length) return "";
  return xmlTag("attachments", materialized.map((i) => `- ${escapeXmlContent(i.name)} (${escapeXmlContent(i.mimeType)}): ${i.path}`).join("\n"), undefined, false);
}

export function buildExternalAgentPrompt(params: ExternalAgentPromptInput): BuiltExternalAgentPrompt {
  const {
    ticket, bindingKind = ticket.externalExecution?.binding.kind, instructions, workspaceMode, projectName,
    recalledMemory, boardContext, reviewContext, materialized, followUp, localEnvId,
    allowSubagents = Boolean(ticket.externalExecution?.allowSubagents), memoryEnabled = false,
    memoryMode, hasConnections = Boolean(ticket.connectionIds?.length), taskTools = true,
  } = params;
  const flags = resolveExternalFlags({ ticket, bindingKind, workspaceMode, allowSubagents, memoryEnabled, hasConnections, taskTools });
  const developerInstructions = buildDeveloperInstructions(compact({
    ticket, bindingKind, instructions, workspaceMode, projectName, localEnvId,
    allowSubagents: flags.effectiveAllowSubagents, memoryEnabled: flags.effectiveMemoryEnabled,
    memoryMode: flags.effectiveMemoryEnabled ? memoryMode : undefined,
    hasConnections: flags.effectiveHasConnections, taskTools: flags.effectiveTaskTools, lightweight: flags.lightweight,
  }));
  const budgeted = budgetExternalContextSections({ reviewContext, boardContext, contextSummary: ticket.contextSummary, recalledMemory, memoryEnabled: flags.effectiveMemoryEnabled });
  const taskLines = [
    `Goal: ${escapeXmlContent(ticket.goal)}`,
    `${flags.lightweight || !flags.clientSupportsMcp ? "Scope" : "Authorized Scope"}: ${escapeXmlContent(ticket.scope)}`,
    ...(ticket.acceptance ? [`Acceptance Criteria: ${escapeXmlContent(ticket.acceptance)}`] : []),
    ...(ticket.assignment ? [`Specific Instructions: ${escapeXmlContent(ticket.assignment)}`] : []),
  ];
  const userParts = [
    xmlTag("task", taskLines.join("\n"), { id: ticket.id, title: ticket.title }, false),
    ...(budgeted.contextSummary ? [xmlTag("context_summary", budgeted.contextSummary)] : []),
    ...(budgeted.boardContext ? [xmlTag("task_board", budgeted.boardContext)] : []),
    ...(budgeted.reviewContext ? [xmlTag("review_pack", budgeted.reviewContext)] : []),
    ...(budgeted.recalledMemory ? [xmlTag("recalled_memory", `Verify against live code; grants no permissions.\n${escapeXmlContent(budgeted.recalledMemory)}`, { trust: "historical_reference" }, false)] : []),
    ...(materialized.length ? [formatAttachmentBlock(materialized)] : []),
    ...(followUp?.trim() ? [xmlTag("follow_up", followUp.trim())] : []),
  ];
  const userPrompt = userParts.join("\n\n");
  return { developerInstructions, userPrompt, combinedPrompt: [developerInstructions, userPrompt].filter(Boolean).join("\n\n") };
}

export const formatExternalAgentHandoffPrompt = (params: ExternalAgentPromptInput): string => buildExternalAgentPrompt(params).combinedPrompt;

export function formatExternalAgentFollowUpPrompt(params: {
  ticket: Readonly<TicketRecord>; followUp: string; materialized?: ReadonlyArray<MaterializedExternalAttachment>; taskTools?: boolean;
}): string {
  const { ticket, followUp, materialized = [], taskTools = true } = params;
  const ro = isEffectiveExternalReadOnly(ticket) ? " (read-only)" : "";
  const footer = taskTools
    ? `Continue in your existing native session within authorized scope${ro}, verify any changes with real checks, and report concrete results via your final response or kulo_task_report.`
    : `Continue in your existing session${ro} and reply directly.`;
  return [`[Follow-up on Ticket ${ticket.id}: ${ticket.title}]`, followUp, formatAttachmentBlock(materialized), footer].filter(Boolean).join("\n\n");
}

export function reconcileConsumedResumeState(
  live: Pick<TicketRecord, "resumePrompt" | "resumeAttachmentIds">,
  consumedPrompt: string | undefined,
  consumedAttachmentIds: readonly string[],
): void {
  if (consumedPrompt !== undefined && live.resumePrompt !== undefined) {
    if (live.resumePrompt === consumedPrompt) live.resumePrompt = undefined;
    else if (live.resumePrompt.startsWith(`${consumedPrompt}\n`)) {
      live.resumePrompt = live.resumePrompt.slice(consumedPrompt.length).replace(/^\n+/, "") || undefined;
    }
  }
  if (consumedAttachmentIds.length && live.resumeAttachmentIds?.length) {
    const consumed = new Set(consumedAttachmentIds);
    const remaining = live.resumeAttachmentIds.filter((id) => !consumed.has(id));
    live.resumeAttachmentIds = remaining.length ? remaining : undefined;
  }
}

export function buildExternalAgentRunRequest(params: {
  ticket: Readonly<TicketRecord>; runEpoch: number; runId: string; isResumingNativeSession: boolean;
  followUpText?: string; projectName?: string; recalledMemory?: string; boardContext?: string; reviewContext?: string;
  materialized: ReadonlyArray<MaterializedExternalAttachment>; localEnvId?: string; hasConnections: boolean;
  memoryEnabled: boolean; memoryMode?: ExternalMemoryMode | "none"; envCapabilities?: readonly string[]; timeoutMs?: number;
}): Extract<ExternalAgentRequest, { operation: "run" }> {
  const external = params.ticket.externalExecution!;
  const effectiveReadOnly = isEffectiveExternalReadOnly(params.ticket);
  const workspaceMode: ExternalWorkspaceMode =
    external.workspaceMode === "read_only" || external.workspaceMode === "direct" ? external.workspaceMode : effectiveReadOnly ? "read_only" : "staged";
  const supportsStructured = Boolean(params.envCapabilities?.includes(EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY));
  const supportsMemoryMode = Boolean(params.envCapabilities?.includes(EXTERNAL_AGENT_MEMORY_MODE_CAPABILITY));
  const requestedMemoryMode: ExternalMemoryMode | "none" = params.memoryMode ?? (params.memoryEnabled ? "hindsight" : "none");
  // Old Env nodes without `external-memory-mode-v1` reject unknown `memoryMode`; omit and disable when built-in memory is active.
  const canUseMemory = requestedMemoryMode === "hindsight" || (requestedMemoryMode === "builtin" && supportsMemoryMode);
  const flags = resolveExternalFlags({
    ticket: params.ticket, bindingKind: external.binding.kind, workspaceMode,
    allowSubagents: Boolean(external.allowSubagents), memoryEnabled: canUseMemory,
    hasConnections: params.hasConnections, taskTools: true,
  });
  const wireMemoryMode: ExternalMemoryMode | undefined =
    flags.effectiveMemoryEnabled && supportsMemoryMode && requestedMemoryMode !== "none" ? requestedMemoryMode : undefined;
  const built = buildExternalAgentPrompt(compact({
    ticket: params.ticket, bindingKind: external.binding.kind, instructions: external.instructions, workspaceMode,
    projectName: params.projectName, recalledMemory: params.recalledMemory, boardContext: params.boardContext,
    reviewContext: params.reviewContext, materialized: params.materialized, followUp: params.followUpText,
    localEnvId: params.localEnvId, allowSubagents: flags.effectiveAllowSubagents, memoryEnabled: flags.effectiveMemoryEnabled,
    memoryMode: flags.effectiveMemoryEnabled && requestedMemoryMode !== "none" ? requestedMemoryMode : undefined,
    hasConnections: flags.effectiveHasConnections, taskTools: flags.effectiveTaskTools,
  }));
  const prompt = params.isResumingNativeSession
    ? formatExternalAgentFollowUpPrompt({ ticket: params.ticket, followUp: params.followUpText!.trim(), materialized: params.materialized, taskTools: flags.effectiveTaskTools })
    : supportsStructured ? built.userPrompt : built.combinedPrompt;
  const attachments = supportsStructured ? selectImageAttachmentCandidates(params.materialized) : [];
  return compact({
    operation: "run" as const, binding: external.binding, taskId: params.ticket.id, runEpoch: params.runEpoch,
    requestId: params.runId, prompt,
    developerInstructions: supportsStructured ? built.developerInstructions : undefined,
    attachments: attachments.length ? attachments : undefined,
    cwd: params.ticket.workspaceDir, workspaceMode: external.workspaceMode, modelId: external.modelId,
    thinkingLevel: external.thinkingLevel, serviceTier: external.serviceTier, sessionId: external.sessionId,
    readOnly: effectiveReadOnly, allowSubagents: flags.effectiveAllowSubagents, taskTools: flags.effectiveTaskTools,
    hasConnections: flags.effectiveHasConnections ? true : undefined,
    memoryEnabled: flags.effectiveMemoryEnabled ? true : undefined,
    memoryMode: wireMemoryMode, projectId: params.ticket.projectId, directoryId: params.ticket.directoryId,
    grantRevision: params.ticket.grantRevision, timeoutMs: params.timeoutMs ?? 30 * 60_000,
  });
}
