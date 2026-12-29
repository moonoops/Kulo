import { isPreviewRun } from "./orchestrator-preview.js";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { GenerationTask, LiveDoc, ToolTask, type ContextView, type ConversationId, type Harness, type HookApi, type EntryId, type Cursor, defineExtension, hook, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { redactSensitiveText } from "@kulo/protocol";
import * as RO from "./report-overflow.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import { KuloStateDoc, isOrchestratorConversation } from "./state.js";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { normalizeShellOutput, takeShellCapture } from "@kulo/env";
import { MEMORY_TOOL_ECHO_SKIP_NAMES, marksPrivateHealthTurn, privateBatchCall } from "./builtin-memory-entries.js";
import { asRecord } from "./core/validation.js";
import { authorityEpoch, contextAuthorityStamp } from "./native-memory-scope.js";
import { resolveTicketExecutionScope } from "./state.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { projectScope } from "./chat-project-scope.js";
import { matchesWorkerProjectGrant } from "./worker-project-scope.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { prefixDigest, signedEnd } from "./model-native-tools.js";
import { toolOutputArchive, type ToolArchiveScope } from "./tool-output-archive.js";

export {
  ORCHESTRATOR_TOOL_OVERFLOW_ALLOWLIST, ORCHESTRATOR_TOOL_OVERFLOW_HEAD_CHARS,
  ORCHESTRATOR_TOOL_OVERFLOW_MAX_BYTES, ORCHESTRATOR_TOOL_OVERFLOW_MAX_LINES,
  ORCHESTRATOR_TOOL_OVERFLOW_TAIL_CHARS, ORCHESTRATOR_TOOL_OVERFLOW_THRESHOLD_CHARS,
  TOOL_OVERFLOW_MARKER_PREFIX, TOOL_OVERFLOW_MARKER_RE, containsToolOverflowMarker,
} from "./report-overflow.js";

export interface OrchestratorToolOverflowEvent {
  kind: "spilled" | "degraded_redaction" | "degraded_io"; conversationId: number; toolName: string; callId: string; assetId?: string;
}
export type ArchiveRuntime = { stateDir: string; nodeId?: string; mcpAuthority: () => string };
export interface OrchestratorToolOverflowOptions extends ArchiveRuntime {
  getHarness?: () => Harness;
  redact: (text: string) => string; redactArchive?: (text: string) => string; isKnownSecret?: (text: string) => boolean;
  thresholdChars?: number; headChars?: number; tailChars?: number; onEvent?: (event: OrchestratorToolOverflowEvent) => void;
}

const key = (cid: number, first: number) => `durable:${cid}:${first}`;
type Turn = { turnKey: string; scope: ToolArchiveScope; first: EntryId };
type Reader = Pick<HookApi, "snapshot" | "conversationId">;
export async function activeArchiveTurn(o: ArchiveRuntime, api: Reader, ctx: Context): Promise<Turn | undefined> {
  const [live, scope] = await Promise.all([api.snapshot(LiveDoc, api.conversationId, ctx), archiveScope(o, api, ctx)]);
  const first = live?.run?.first;
  if (scope && first) return { first, turnKey: key(+api.conversationId, first), scope };
}

async function archiveScope(o: ArchiveRuntime, api: Reader, ctx: Context): Promise<ToolArchiveScope | undefined> {
  const cid = api.conversationId;
  const [st, settings, stamp] = await Promise.all([
    api.snapshot(KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx),
    contextAuthorityStamp(api, ctx, +cid),
  ]);
  if (!st || isActiveSettingsConversation(cid, settings) || ctx.abortSignal?.aborted) return;
  const ticket = resolveTicketExecutionScope(st, cid)?.ticket;
  const topic = st.topics?.[st.conversationToTopic?.[cid] ?? ""];
  if (ticket ? ticket.status !== "running" || ticket.memberExecution?.previewOnly
    : !isOrchestratorConversation(cid, st) || topic?.deletedAt || topic?.archived) return;
  if (ticket && (ticket.memberExecution || ticket.executionVersion !== undefined) && !memberTicketInScope(st, ticket)) return;
  if (ticket?.projectId || topic?.projectId) {
    const projects = await api.snapshot(KuloProjectsDoc, ctx);
    if (ticket && !matchesWorkerProjectGrant(projects, ticket)) return;
    try { if (!ticket && topic) projectScope(topic, projects); }
    catch (error) { if (error instanceof ProjectError) return; throw error; }
  }
  return {
    conversationId: +cid, nodeId: o.nodeId, ticketId: ticket?.id, projectId: ticket?.projectId ?? topic?.projectId ?? undefined,
    runEpoch: ticket?.runEpoch ?? 0, authorityStamp: authorityEpoch(stamp, o.mcpAuthority()), clearEpoch: stamp.clearTargetEpoch,
  };
}

export const ACTIVE_TOOL_BYTES = 256 * 1024;
const CACHEABLE_TEXT_BYTES = 8 * 1024;
const PROTECTED_ROUNDS = 3;

export function activeToolResultTextBytes(messages: readonly Message[]) {
  let bytes = 0;
  for (const m of messages) if (m.role === "toolResult") {
    for (const part of m.content) if (part.type === "text") bytes += Buffer.byteLength(part.text);
  }
  return bytes;
}

type Route = Pick<Model<Api>, "api" | "reasoning">;
// Some providers sign a chain only when a later assistant uses reasoning.
// Restrict projection to stateless, unsigned chat and keep the stored transcript untouched.
const canProject = (model?: Route) => model?.reasoning === false
  && (model.api === "openai-completions" || model.api === "openai-responses" || model.api === "azure-openai-responses");
type Inline = Map<string, { id: string; tool: string; digest: string }>;

const blocked = new Set(["blocked", "tool_unavailable", "invalid_arguments", "aborted", "abandoned", "interrupted"]);
// Internal Kulo tools return presentation text and details. Only the MCP
// bridge may externalize those results. A snapshot or memo ahead of a
// publication can reorder the file/card queue before it receives the calls.
const archiveCandidate = (call: { name: string; arguments: Readonly<Record<string, unknown>> }) =>
  RO.ORCHESTRATOR_TOOL_OVERFLOW_ALLOWLIST.has(call.name) || call.arguments.operation === "mcp" ||
  !call.name.startsWith("kulo_");
const sensitive = /health|private|memory|history|credential|auth|login|password|secret|token|keychain|vault|cookie|session|pairing/i;
export const privateMetadata = (data: unknown): boolean => {
  if (typeof data === "string") return /"(?:privateIds|privateContext|privateHealth|excludeFromMemory)\\?"\s*:/.test(data);
  if (!data || typeof data !== "object") return false;
  const pending: unknown[] = [data], visited = new WeakSet<object>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string") {
      if (privateMetadata(item)) return true;
      continue;
    }
    if (!item || typeof item !== "object" || visited.has(item)) continue;
    visited.add(item);
    const d = asRecord(item);
    if (d?.privateContext || d?.privateHealth || d?.privateIds || d?.excludeFromMemory) return true;
    for (const value of Object.values(item)) pending.push(value);
  }
  return false;
};
export function privateCall(call: { name: string; arguments: Readonly<Record<string, unknown>> }) {
  if (call.name === "kulo_evolve" && call.arguments.action === "observe") return true;
  if ((call.name === "kulo_status" || call.name === "kulo_tasks")
    && (call.arguments.action === "conversation" || call.arguments.action === "environment")) return true;
  if (privateBatchCall(call.name, call.arguments) || MEMORY_TOOL_ECHO_SKIP_NAMES.has(call.name) || sensitive.test(call.name) || privateMetadata(call.arguments)) return true;
  if (call.name !== "kulo_connection_use") return false;
  if (call.arguments.operation !== "mcp") return true;
  try {
    const params = JSON.parse(String(call.arguments.params_json ?? "{}"));
    return sensitive.test(String(params.tool)) || privateMetadata(params.arguments);
  } catch { return true; }
}

// Durable may resume after a crash or stop before afterRun. Never infer a
// closed, public turn from a single tool's permission at execution time.
async function publicRange(api: HookApi, ctx: Context, minEntryId: EntryId, maxEntryId?: EntryId, results?: Map<string, number>, inline?: Inline) {
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries({ minEntryId, maxEntryId }, 100, cursor, ctx);
    if (page.items.some(e => privateMetadata(e.data) || marksPrivateHealthTurn(e, MEMORY_TOOL_ECHO_SKIP_NAMES)
      || e.model?.some(m => m.role === "assistant" && m.content.some(c => c.type === "toolCall" && privateCall(c))))) return false;
    if (results) for (const entry of page.items) {
      for (const m of entry.model ?? []) {
        if (m.role !== "toolResult" || m.toolName === "kulo_tool_output_read") continue;
        const stored = inline?.get(m.toolCallId), first = m.content[0];
        if (stored && m.toolName === stored.tool && first?.type === "text" && prefixDigest(first.text) === stored.digest) {
          results.set(stored.id, +entry.id);
          continue;
        }
        for (const block of m.content) {
          if (block.type !== "text") continue;
          const id = RO.TOOL_OVERFLOW_MARKER_RE.exec(block.text)?.[1];
          if (id) results.set(id, +entry.id);
        }
      }
    }
    cursor = page.next;
  } while (cursor);
  return true;
}

export function createOrchestratorToolOverflowExtension(o: OrchestratorToolOverflowOptions) {
  const archive = toolOutputArchive(o.stateDir), pending = new Map<number, Turn>(), tainted = new Map<number, string>();
  const inline = new Map<string, Inline>();
  const redact = o.redactArchive ?? ((t: string) => o.redact(redactSensitiveText(t, [], { toolArchive: true })));
  const discard = (turn: Turn) => {
    inline.delete(turn.turnKey);
    archive.discard(turn.turnKey);
    if (pending.get(turn.scope.conversationId) === turn) pending.delete(turn.scope.conversationId);
  };
  function taint(cid: number, turnKey: string) {
    // A terminal failure has no afterRun. Keep only one tombstone per active conversation.
    tainted.set(cid, turnKey);
    const turn = pending.get(cid);
    if (turn?.turnKey === turnKey) discard(turn);
  }

  // Keep the three newest tool rounds (including all parallel calls). A
  // same-turn reference is readable in memory and never published by this hook.
  async function projectTools(cid: ConversationId, view: ContextView, model: Route | undefined, ctx: Context,
    api?: HookApi, messages: readonly Message[] = view.messages): Promise<readonly Message[]> {
    if (!o.getHarness || !canProject(model) || activeToolResultTextBytes(messages) <= ACTIVE_TOOL_BYTES
      || signedEnd(messages) >= 0 || messages.some(m => "kuloNativeContent" in m)
      || !getCurrentTools(messages).some(t => t.name === "kulo_tool_output_read")) return messages;
    let rounds = 0, until = 0;
    for (let i = messages.length - 1; i >= 0; --i) {
      const m = messages[i]!;
      if (m.role === "assistant" && m.content.some(part => part.type === "toolCall") && ++rounds === PROTECTED_ROUNDS) {
        until = i;
        break;
      }
    }
    if (!until) return messages;
    const h = o.getHarness();
    const pendingTurn = pending.get(+cid);
    let current: Turn | undefined, staged: Parameters<typeof archive.references>[1];
    if (api && pendingTurn && api.conversationId === cid && tainted.get(+cid) !== pendingTurn.turnKey) {
      const results = new Map<string, number>();
      if (await isPreviewRun(api, ctx, await api.snapshot(KuloStateDoc, ctx))
        || !await publicRange(api, ctx, pendingTurn.first, undefined, results, inline.get(pendingTurn.turnKey))) return messages;
      current = await activeArchiveTurn(o, api, ctx);
      if (current?.turnKey !== pendingTurn.turnKey || pending.get(+cid) !== pendingTurn) return messages;
      staged = { turnKey: pendingTurn.turnKey, results };
    }
    const scope = current?.scope ?? await archiveScope(o, { conversationId: cid, snapshot: h.snapshot.bind(h) }, ctx);
    if (!scope) return messages;
    const refs = archive.references(scope, staged);
    if (!refs.size) return messages;
    // A generation reads a historical cutoff and can receive separate object
    // instances. Exact content and an unambiguous call are required after edits.
    const byCall = new Map<string, { id: number; text: string; time: number } | null>();
    for (const entry of view.entries) {
      const m = entry.model?.[0];
      if (m?.role !== "toolResult") continue;
      const first = m.content[0];
      byCall.set(m.toolCallId, !byCall.has(m.toolCallId) && entry.conversationId === cid && first?.type === "text"
        ? { id: +entry.id, text: first.text, time: m.timestamp } : null);
    }
    let projected: Message[] | undefined;
    for (let i = 0; i < until; ++i) {
      const m = messages[i]!;
      if (m.role !== "toolResult" || m.isError) continue;
      const entry = byCall.get(m.toolCallId), first = m.content[0];
      if (!entry || entry.time !== m.timestamp || first?.type !== "text" || first.text.length < 1_024 || first.text !== entry.text) continue;
      const ref = refs.get(entry.id);
      if (!ref || ref.tool_call_id !== m.toolCallId || ref.tool_name !== m.toolName) continue;
      const { head, tail } = RO.sliceHeadTail(first.text, 384, 256);
      const marker = `${RO.TOOL_OVERFLOW_MARKER_PREFIX}archive_id="${ref.archive_id}" lines=${ref.line_count} bytes=${ref.bytes}] Partial output. Use kulo_tool_output_read for specific lines.`;
      const text = [head, marker, tail].join("\n\n");
      if (text.length >= first.text.length) continue;
      projected ??= [...messages];
      projected[i] = { ...m, content: [{ type: "text", text }, ...m.content.slice(1)] };
    }
    return projected ?? messages;
  }
  // A generation abort does not run afterRun. Recheck pending buffers when
  // Durable commits cancellation or a grant change, outside the commit lock.
  let scheduled = false;
  function revalidate(harness: Harness) {
    if (scheduled || !pending.size) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      for (const [cid, turn] of pending) {
        const reader: Reader = { snapshot: harness.snapshot.bind(harness), conversationId: cid as HookApi["conversationId"] };
        void activeArchiveTurn(o, reader, BG).then(current => {
          if (pending.get(cid) === turn && JSON.stringify(current) !== JSON.stringify(turn)) taint(cid, turn.turnKey);
        }, () => discard(turn));
      }
    });
  }

  const extension = defineExtension({
    name: "kulo-orchestrator-tool-overflow",
    hooks: [hook(ToolTask, {
      beforeTool: async (call, api, ctx) => {
        if (privateCall(call)) {
          const first = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run?.first;
          if (first) taint(+api.conversationId, key(+api.conversationId, first));
        } else if (!call.parent && archiveCandidate(call)) {
          const turn = await activeArchiveTurn(o, api, ctx);
          // Never re-label the output of an in-flight operation with a newer grant.
          await api.memo("kulo.archive.start", JSON.stringify(turn ?? null), ctx);
        }
        return undefined;
      },
      afterTool: async (call, res, api, ctx) => {
        const capture = takeShellCapture(ctx, api.taskId), cid = +api.conversationId;
        if (privateCall(call) || privateMetadata(res.output) || privateMetadata(res.details) || privateMetadata(res.structuredOutput)
          || res.diagnostics?.some(d => d.code && blocked.has(d.code))) {
          const first = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run?.first;
          if (first) taint(cid, key(cid, first));
          return;
        }
        if (call.parent || !archiveCandidate(call) || capture?.partial) return;
        const mcp = call.arguments.operation === "mcp" || /^mcp[_-]/i.test(call.name);
        const plain = RO.ORCHESTRATOR_TOOL_OVERFLOW_ALLOWLIST.has(call.name);
        const structured = !plain && res.structuredOutput != null && typeof res.structuredOutput === "object";
        if (!plain && !mcp && !structured) return;
        const displayed = (res.output ?? []).flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
        const raw = capture?.raw ?? (structured ? JSON.stringify(res.structuredOutput) : displayed);
        if (!raw) return;
        const spill = plain ? RO.shouldSpillText(raw, o.thresholdChars ?? RO.ORCHESTRATOR_TOOL_OVERFLOW_THRESHOLD_CHARS)
          : Math.max(Buffer.byteLength(raw), Buffer.byteLength(displayed)) > 32 * 1024;
        // A succession of medium reads can dominate a long context. Cache them
        // under the same publication rules, without changing their recent text.
        if (!spill) {
          if (!o.getHarness || !plain || res.isError || res.output?.length !== 1 || res.output[0]?.type !== "text"
            || Buffer.byteLength(displayed) < CACHEABLE_TEXT_BYTES || RO.containsToolOverflowMarker(displayed)) return;
          const model = (await api.agent(ctx)).model;
          if (!model || !canProject(api.models.getModel(model.provider, model.modelId))) return;
        }
        const event = (kind: OrchestratorToolOverflowEvent["kind"]) =>
          o.onEvent?.({ kind, conversationId: cid, toolName: call.name, callId: call.id });
        const replace = (text: string): ToolExecutionResult => ({
          ...res, output: [{ type: "text", text }, ...(res.output ?? []).filter(p => p.type !== "text")],
          diagnostics: res.diagnostics?.filter(d => d.code !== "full_output"),
          ...(res.details && Buffer.byteLength(JSON.stringify(res.details)) > 32 * 1024 ? { details: undefined } : {}),
          ...(typeof res.structuredOutput === "string" ? { structuredOutput: text } : {}),
        });
        let clean: string, preview: string;
        try {
          clean = redact(raw);
          if (redact(clean) !== clean || o.isKnownSecret?.(clean)) throw new Error("redaction");
          preview = capture ? (clean === raw ? redact(displayed)
            : normalizeShellOutput(String(call.arguments.command ?? ""), clean, capture.exitCode).output) : clean;
        } catch {
          if (!spill) return;
          event("degraded_redaction");
          return replace(`[KULO_TOOL_OVERFLOW_DEGRADED tool="${call.name}" reason="redaction_verification_failed"] Output omitted.`);
        }
        if (!spill && clean !== displayed) return;
        const { head, tail } = RO.sliceHeadTail(preview, o.headChars ?? RO.ORCHESTRATOR_TOOL_OVERFLOW_HEAD_CHARS,
          o.tailChars ?? RO.ORCHESTRATOR_TOOL_OVERFLOW_TAIL_CHARS);
        let reason = "storage_unavailable";
        const result = (marker: string) => replace([capture && `exit=${capture.exitCode} · ${capture.lines} lines · ${capture.bytes} bytes`,
          head, marker, tail].filter(Boolean).join("\n\n"));
        try {
          const turn = await activeArchiveTurn(o, api, ctx);
          if (!turn) return;
          const start = await api.memo?.<string>("kulo.archive.start", ctx);
          if (start && start !== JSON.stringify(turn)) {
            taint(cid, turn.turnKey);
            reason = "revoked";
          } else if (await isPreviewRun(api, ctx, await api.snapshot(KuloStateDoc, ctx))) reason = "preview_only";
          else if (tainted.get(cid) === turn.turnKey || !(await publicRange(api, ctx, turn.first))) reason = "private_turn";
          else if (!ctx.abortSignal?.aborted && tainted.get(cid) !== turn.turnKey) {
            const prior = pending.get(cid);
            if (prior && prior.turnKey !== turn.turnKey) discard(prior);
            const saved = archive.stage(turn.scope, turn.turnKey, {
              toolCallId: call.id, toolName: call.name, text: clean, inputEntryId: +turn.first,
            });
            if (saved) {
              pending.set(cid, turn);
              if (!spill) {
                const refs = inline.get(turn.turnKey) ?? new Map();
                refs.set(call.id, { id: saved.archive_id, tool: call.name, digest: prefixDigest(displayed) });
                inline.set(turn.turnKey, refs);
                return;
              }
              event("spilled");
              return result(`${RO.TOOL_OVERFLOW_MARKER_PREFIX}archive_id="${saved.archive_id}" tool="${call.name}" lines=${saved.line_count} bytes=${saved.bytes}] Partial output. Use kulo_tool_output_read for specific lines.`);
            }
          }
        } catch { reason = "storage_unavailable"; }
        if (!spill) return;
        event("degraded_io");
        return result(`[KULO_TOOL_OVERFLOW_DEGRADED tool="${call.name}" reason="${reason}"] Partial output only.`);
      },
    }), hook(GenerationTask, {
      beforeRequest: async (request, api, ctx) => {
        if (!o.getHarness || activeToolResultTextBytes(request.messages) <= ACTIVE_TOOL_BYTES) return;
        const ref = (await api.agent(ctx)).model;
        const model = ref && api.models.getModel(ref.provider, ref.modelId);
        if (!canProject(model)) return;
        const conv = await o.getHarness().conversation(api.conversationId, ctx), view = await conv?.context(ctx);
        if (!view) return;
        const messages = await projectTools(api.conversationId, view, model, ctx, api, request.messages);
        if (messages !== request.messages) return { messages };
        return;
      },
      afterRun: async (run, api, ctx) => {
        const cid = +api.conversationId, turn = pending.get(cid);
        tainted.delete(cid);
        if (!turn) return;
        try {
          const results = new Map<string, number>();
          if (run.reason !== "answer" || run.first !== turn.first || !(await publicRange(api, ctx, run.first, run.last, results, inline.get(turn.turnKey)))) return;
          const current = await activeArchiveTurn(o, api, ctx);
          if (current?.turnKey === turn.turnKey && !ctx.abortSignal?.aborted) archive.finish(current.scope, turn.turnKey, results);
        } finally { discard(turn); }
        return undefined;
      },
    })],
  });
  return { ...extension, revalidate, projectTools };
}
