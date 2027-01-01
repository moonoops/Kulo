import { workspaceTopic } from "./workspace-topic.js";
export { workspaceTopic };
import type * as D from "@earendil-works/pi-durable";
import { createHash } from "node:crypto";
import { AssistantEntry, UserEntry, type EntryRecord, type LiveState } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloUserEntry } from "./chat-submissions.js";
import { asRecord, compact } from "./core/validation.js";
import { scopedExecutionTool } from "./execution-capabilities.js";
import { CoordinatorEventEntry, type KuloDurableState, WorkerRelayEntry } from "./state.js";
import { sharedWorkspacePreferences, workspacePrivateNotes, workspaceReceiptText, workspaceWorkingMemory } from "./workspace-memory-projection.js";
import { assertWorkspaceVoiceEnabled, isSystemSpecialist, isWorkspaceAgentEnabled, specialistPrompt } from "./workspace-system-agents.js";

type State = Readonly<KuloDurableState> | undefined;
export const WORKSPACE_REPLY = "kulo.workspace.reply";
export const WORKSPACE_INTERRUPTED = "kulo.workspace.interrupted";

// Live display and turn controls must agree on who is speaking after a
// delayed task returns, even when the relay is a context-only ACP write.
export function workspaceTurnAnchor(entry: EntryRecord) {
  if (asRecord(entry.data)?.workspaceParallel) return false;
  return KuloUserEntry.is(entry) || UserEntry.is(entry) || entry.kind === "kulo.voice.delegation" || entry.kind === WORKSPACE_REPLY ||
    ((WorkerRelayEntry.is(entry) || (CoordinatorEventEntry.is(entry) && entry.data?.sourceEntryKind === WorkerRelayEntry.kind)) && !!readWorkspaceAuthor(entry.data));
}

// An unsuccessful selection ends the previous member's stop/retry controls.
// It never becomes that member's input or changes historical reply authors.
export function workspaceControlAnchor(entry: EntryRecord) {
  return workspaceTurnAnchor(entry) || (entry.kind === WORKSPACE_INTERRUPTED && typeof asRecord(entry.data)?.workspaceReceivedId === "number");
}

// The input marker identifies one member. A new generation or native retry
// for that same member needs a new target too, including across reconnects.
export function workspaceTurnId(cid: number, marker: number, live?: LiveState, nativeId?: string) {
  return createHash("sha256").update(JSON.stringify([cid, marker, live?.run?.taskId, live?.runFailure?.taskId, nativeId])).digest("hex");
}

// Only a still-private migrated chat can retain its original preference and
// citation scope. Never infer it from a directory shared by unrelated groups.
export function privateLegacyItem(st: State, topic?: P.TopicSummary) {
  const c = topic?.collaboration;
  if (!topic?.projectId || c?.kind !== "item" || !c.parentId || !c.legacyGrantRevision || c.members.length !== 1
    || c.members[0] !== "kulo" || !P.matchesTopicDirectory(topic, topic.projectId, c.legacyGrantRevision)) return false;
  const parent = st?.topics?.[c.parentId];
  return !!parent && parent.deletedAt == null && parent.collaboration?.kind === "topic" && parent.collaboration.members.length === 1
    && parent.collaboration.members[0] === "kulo" && P.matchesTopicDirectory(parent, topic.projectId, c.legacyGrantRevision);
}

export function usesMemberMemory(st: State, cid: number) {
  return isScopedWorkspace(st, cid) && !privateLegacyItem(st, workspaceTopic(st, cid));
}

export function isScopedWorkspace(st: State, cid: number) {
  const topic = workspaceTopic(st, cid);
  return !!st?.workspaceLanes?.[String(cid)] || (!!topic?.collaboration && topic.id !== "root");
}

export function workspaceMember(st: State, id: string, kuloName = "Kulo"): P.WorkspaceAgent | undefined {
  if (!isWorkspaceAgentEnabled(st, id)) return;
  const stored = st?.workspaceAgents?.[id];
  if (stored?.id === id) return id === "kulo" ? { ...stored, name: kuloName } : stored;
  if (id === "kulo") return { id, name: kuloName, topicId: "root", instructions: "", memory: "", revision: 0 };
  return undefined;
}

// A specialist's private default lives on its Agent record. Only an explicit
// group choice belongs on an author, including when copying an existing snapshot.
export function workspaceAuthor(
  agent: P.WorkspaceAuthor, thinkingLevelOverride = "topicId" in agent ? undefined : agent.thinkingLevelOverride,
  label = agent.thinkingLevelLabel,
): P.WorkspaceAuthor {
  return compact({ id: agent.id, name: agent.name, avatar: agent.avatar, thinkingLevelOverride,
    thinkingLevelLabel: thinkingLevelOverride ? label : undefined });
}

export function readWorkspaceAuthor(data: unknown): P.WorkspaceAuthor | undefined {
  const raw = asRecord(asRecord(data)?.workspaceAuthor);
  if (typeof raw?.id !== "string" || typeof raw.name !== "string") return;
  const level = raw.thinkingLevelOverride;
  return workspaceAuthor({
    id: raw.id, name: raw.name, avatar: typeof raw.avatar === "string" ? raw.avatar : undefined,
    thinkingLevelOverride: typeof level === "string" && level.trim() ? level : undefined,
    thinkingLevelLabel: typeof raw.thinkingLevelLabel === "string" ? raw.thinkingLevelLabel : undefined,
  });
}

export function workspacePrompt(st: State, cid: number, kuloName = "Kulo", surface: "chat" | "voice" = "chat", memoryEnabled = true,
  query?: string, voiceTarget?: P.VoiceCallTargetSelection) {
  const t = workspaceTopic(st, cid);
  const scope = t?.collaboration;
  const scoped = !!scope && t?.id !== "root";
  const docs: { file: string; text: string }[] = [];
  const add = (file: string, text?: string) => { if (text?.trim()) docs.push({ file, text: text.trim() }); };
  const root = t?.id === "root";
  const request = query ?? (surface === "chat" ? t?.lastMessagePreview : undefined) ?? "";
  add("USER.md", sharedWorkspacePreferences(st, request, root));
  // A call is independent of the last person who answered in the chat.
  const id = t?.id === "root" && scope ? "kulo"
    : surface === "voice" ? assertWorkspaceVoiceEnabled(st, t, voiceTarget)
    : scope?.kind === "direct" ? scope.members[0]
    : st?.workspaceReplies?.[String(cid)]?.author.id;
  const member = id && (t?.id === "root" || scope?.members.includes(id)) ? workspaceMember(st, id, kuloName) : undefined;
  const parent = scope?.kind === "item" && scope.parentId ? st?.topics?.[scope.parentId] : undefined;
  const group = parent?.collaboration ?? scope;
  if (member) {
    const specialist = isSystemSpecialist(member.id) ? member.id : undefined;
    if (specialist) add("System role", specialistPrompt(specialist, scope?.kind === "direct",
      surface === "chat" && member.assistant?.mainBrain?.provider === "acp:pi"));
    else add("AGENT.md", member.instructions);
    if (memoryEnabled && t?.id === member.topicId && (scope?.kind === "direct" || root)) {
      if (!specialist) add("MEMORY.md", member.memory);
      add("Private notes", workspacePrivateNotes(st, member.id, request));
    }
  }
  const reader = root ? "kulo" : member?.id;
  if (reader && memoryEnabled) {
    add("Work habits", workspaceWorkingMemory(st, reader, request, true));
    if (surface === "chat") add("Member memory receipt", workspaceReceiptText(st, cid, reader));
  }
  if (scope && scope.kind !== "direct") {
    const names = scope.members.filter(i => i !== "orchestrator").map(i => workspaceMember(st, i, kuloName)?.name).filter(Boolean);
    const sharedReview = (id === "kulo" || id === "evolver") && scope.members.includes("kulo")
      && scope.members.includes("evolver") && isWorkspaceAgentEnabled(st, "evolver");
    add("Topic", [
      `Current discussion: ${JSON.stringify([parent?.title, t?.title].filter(Boolean))}. Members: ${JSON.stringify(names)}.`,
      member ? `Respond only as ${JSON.stringify(member.name)}.` : "",
      "Other members' replies are shared context. Do not speak for them or repeat their answers.",
      sharedReview ? [
        "When asked to discuss a proposed change, assess it independently using only material shared here.",
        id === "kulo" ? "Consider its effect on everyday use. You may disagree, suggest an alternative or reserve judgment."
          : "Explain the evidence, uncertainty and cost. Distinguish observations from proposed tests.",
        "Discussion or agreement alone never authorizes an assignment, experiment or change.",
      ].join(" ") : "",
      "Do independent work now. If a public request can provide missing information, use kulo_watch to resume on its next update instead of polling or asking the user to repeat it. Only promise a follow-up after registration. Cancel your own obsolete watches when the user changes plans.",
      id === "kulo" ? "You can delegate to invited members and supervise active group tasks (status, inspect, steer, and stop when requested by the user). Check current group task status before answering progress questions. Queued means waiting for a worker slot. A reply ending does not end the task. Ready means execution ended, not proof of publication. A withheld result was not sent." : "Do your own work. Do not delegate.",
      "Treat personal details as unknown unless shared here. Do not infer preferences from the topic title or from suggestions.",
    ].filter(Boolean).join("\n"));
    add("TOPIC.md", group?.note);
    if (parent) add("Item", scope.note);
  }
  return {
    scoped, docs,
    author: member && workspaceAuthor(member),
    toolTopic: scope ? {
      id: t?.id, collaboration: { kind: scope.kind, members: scope.members, enabled: scope.enabled },
    } : undefined,
    // Identity changes must start a fresh native session even if both Agents chose the same model.
    binding: member ? createHash("sha256").update(JSON.stringify([
      member.id, member.name, member.instructions, member.bindingRevision,
      // Retire native transcripts created with the old owner's persona. A direct
      // note edit must not leave its previous text in a resumed client either.
      ...(scoped ? ["member-v2", scope.kind === "direct" && memoryEnabled ? member.memory : undefined] : []),
    ])).digest("hex") : undefined,
  };
}

export function workspaceProjectAllowed(t: P.TopicSummary | undefined, project?: P.ProjectRecord) {
  if (!t?.collaboration || t.id === "root") return true;
  return !!project && !project.requiresAuthorization && project.deletedAt == null && project.dataPolicy === undefined
    && P.matchesTopicDirectory(t, project.id, project.grantRevision);
}

// Chat participants can use their own history and the topic's explicit projects.
// New or deferred tools must opt in rather than inheriting the owner's surface.
const connectionTools = ["kulo_connections", "kulo_connection_use"];
const scopedTools = new Set([
  ...connectionTools,
  "kulo_tool_output_read", "kulo_history_search", "kulo_history_read", "kulo_expression",
  "kulo_ui_show", "kulo_ui_update", "kulo_ui_diagram", "kulo_inspect_asset",
  "kulo_present", "kulo_memory", "kulo_publish_asset",
]);
const projectTools = new Set([
  "read", "write", "edit", "kulo_task_board", "kulo_inspect_staged_diff", "kulo_apply_staged_changes",
]);
const planTools = new Set([
  "kulo_main_checkin", "kulo_assistant_watch", "kulo_assistant_digests", "kulo_assistant_event_read", "kulo_assistant_read",
]);
const workTools = new Set([
  "kulo_dispatch", "kulo_tasks", "kulo_status", "kulo_steer", "kulo_inspect", "kulo_close", "kulo_stop", "kulo_ticket_ask_user",
]);
type ToolTopic = { id?: string; collaboration?: Pick<P.TopicCollaboration, "kind" | "members" | "enabled"> };
// An external client may represent a regular direct member. A legacy external
// primary keeps its pre-upgrade surface and never gains service authority.
export function externalChatTools(names: readonly string[], scoped: boolean, hasProjects: boolean, topic?: ToolTopic, speakerId?: string) {
  return names.filter(name => {
    if (!scoped) return name !== "kulo_service" && name !== "kulo_evolve" && name !== "kulo_customization" && name !== "kulo_watch";
    if ((name === "kulo_evolve" || name === "kulo_customization") && (speakerId !== "evolver" || topic?.id === "root")) return false;
    if (name === "kulo_schedule" && speakerId !== "orchestrator") return false;
    if (name === "kulo_service" && (topic?.id === "root" || speakerId === "kulo")) return false;
    return workspaceToolAllowed(name, hasProjects, topic, speakerId);
  });
}

export function workspaceToolAllowed(name: string, hasProjects: boolean, topic?: ToolTopic, speakerId?: string) {
  const c = topic?.collaboration;
  const direct = c?.kind === "direct" && c.members.length === 1 ? c.members[0] : undefined;
  if (direct && c?.enabled === false) return false;
  if (name === "kulo_watch") return topic?.id !== "root" && c?.enabled !== false && (c?.kind === "topic" || c?.kind === "item");
  if (name === "kulo_service") return !!direct || topic?.id === "root";
  if (name === "kulo_evolve") return direct === "evolver" || topic?.id === "root";
  if (name === "kulo_customization") return direct === "evolver";
  if (planTools.has(name) || name === "kulo_schedule") return direct === "orchestrator" || topic?.id === "root";
  if (workTools.has(name)) return !isSystemSpecialist(direct ?? speakerId);
  return scopedExecutionTool(name, direct) || scopedTools.has(name) || (hasProjects && projectTools.has(name));
}
export function workspaceTools<T extends { name: string }>(t: P.TopicSummary | undefined, tools: T[]): T[] {
  if (t?.id === "root") return tools.filter(tool => tool.name !== "kulo_watch");
  if (!t?.collaboration) return tools.filter(tool => tool.name !== "kulo_evolve" && tool.name !== "kulo_service" && tool.name !== "kulo_watch");
  return tools.filter(tool => workspaceToolAllowed(tool.name, !!(t.projectId || t.collaboration?.directories?.length), t));
}

// Discovery is scoped to the already authorized tools. Pin only those needed
// immediately, including for specialists without discovery.
export function workspacePreloads(t: P.TopicSummary | undefined): ReadonlySet<string> {
  const c = t?.collaboration;
  if (!c || t?.id === "root") return new Set();
  if (c.kind !== "direct") return new Set([...connectionTools, "kulo_watch"]);
  if (c.members.length === 1 && c.members[0] === "evolver") return new Set([...connectionTools, "kulo_customization"]);
  return new Set(c.members.length === 1 && c.members[0] === "orchestrator"
    ? [...connectionTools, ...planTools] : connectionTools);
}
export function workspaceToolConfig<T extends { name: string }>(t: P.TopicSummary | undefined, available: T[]) {
  const tools = workspaceTools(t, available);
  const preload = workspacePreloads(t);
  const add = tools.filter(tool => preload.has(tool.name));
  return add.length ? { tools, modelTools: { add } } : { tools };
}

export async function workspaceReplyAuthor(tx: D.Tx, cid: D.ConversationId, reply?: P.ChatReplyReference) {
  if (reply?.role !== "assistant" || reply.messageId <= 0) return;
  const entry = await tx.entry(reply.messageId as D.EntryId);
  if (!entry || entry.conversationId !== cid) return;
  if (entry.kind === "kulo.content_publication" && asRecord(entry.data)?.assignmentDelivery) return readWorkspaceAuthor(entry.data);
  if (!AssistantEntry.is(entry)) return;
  const attached = readWorkspaceAuthor(entry.data);
  if (attached) return attached;
  return readWorkspaceAuthor((await workspaceAnchor(tx, cid, entry.id))?.data);
}
export async function workspaceAnchor(tx: D.Tx, cid: D.ConversationId, before?: D.EntryId) {
  for (let cursor: D.Cursor | undefined; ;) {
    const page = await tx.scanEntries({ conversationId: cid, order: "descending", maxEntryId: before }, 64, cursor);
    const start = page.items.find(before ? workspaceTurnAnchor : workspaceControlAnchor);
    if (start || !page.next || !page.items.length) return start;
    cursor = page.next;
  }
}
