import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc, defineExtension, defineTool, GenerationTask, hook, LiveDoc, type ConversationId, type Harness, type JsonObject,
  type ToolExecutionApi, type ToolRegistration, type Tx,
} from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { ARTIFACT_PREVIEW_DESCRIPTION, ARTIFACT_PREVIEW_ROOTS, isKuloMcpMultimodalResult } from "@kulo/protocol";
import { preparedInputDigest } from "./execution-inputs.js";
import { previewTaskArtifact } from "./artifact-preview.js";
import { checkPublicSelection, publicSubmission } from "./assignment-submission.js";
import { canCoordinate } from "./execution-handoff.js";
import type { ExecutionTool } from "./execution-actions.js";
import type { EnvManager } from "@kulo/env";
import { withoutPriorPrivateBatches } from "./builtin-memory-entries.js";
import type { ChatAttachment, TicketRecord, WorkerReportRecord } from "@kulo/protocol";
import { optStr, reqStr, strEnum, textToolResult, toolErrorResult, toolObj } from "./core/tool-helpers.js";
import { asRecord, compact } from "./core/validation.js";
import { checkedExecutionPath, executionFileInfo } from "./execution-files.js";
import { executionToolNames, hasExecutionGrant } from "./execution-capabilities.js";
import { memberRequestId, memberResponse, type MemberRequests } from "./member-observation.js";
import type { KuloProjects } from "./projects.js";
import { containsToolOverflowMarker, spillOversizedReport } from "./report-overflow.js";
import { isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { readEnvDirPages } from "./skill-runtime.js";
import * as S from "./state.js";
import { cloneDurable, sha256Hex } from "./ticket-card-view.js";
import { assertTicketProjectAuthorized, hasHardExecuteRedline, isInsideDir, pathApiForPlatform } from "./ticket-dispatch.js";
import { currentReviewSource } from "./ticket-review-source.js";
import { isToolSurfaceAllowed, type ToolSurfaceRuntimeState } from "./tool-surface.js";
import type { ContentToolsOptions } from "./tools-content.js";
import type { KuloUploadStore } from "./uploads.js";
import { createConnectionTools, type ConnectionToolController } from "./tools-connections.js";
import { publishMemberUpdate } from "./workspace-delivery.js";
import { reportDelegatedProgressInTx } from "./work-progress.js";
import { splitShellArgs } from "./worker-permission-policy.js";

type Ticket = Readonly<TicketRecord>;
type MemberExecutionOptions = {
  protectedPaths(): readonly string[];
  execution?: ExecutionTool;
  requests?: MemberRequests;
  harness(): Harness;
  projects(): KuloProjects;
  connections?: ConnectionToolController;
  connectionScopeCurrent?(t: Ticket): boolean;
  sharedTools: readonly ToolRegistration[];
  computerSurface(t: Ticket): ToolSurfaceRuntimeState;
  envManager: EnvManager;
  uploads: KuloUploadStore;
  publishAsset: NonNullable<ContentToolsOptions["publishAsset"]>;
  ticketAgentBlock(t: Ticket): string | undefined;
  redact(text: string): string;
  notifyTickets(): void;
};

export { memberRequestId };

// The worker has already taken its input snapshot. A later, accepted steer
// belongs to the next generation, before any more calls from this one.
export function pendingMemberGuidance(t: Ticket) {
  return !!(t.memberExecution && !t.externalExecution && t.status === "running"
    && !t.waiting && t.wakePending && t.resumePrompt);
}

// A blocked report on a running ticket would let the wait reconciler park
// it before delivery. Persist the tool receipt privately until the scheduler
// can publish the report and its delivery checkpoint in the same commit.
export const MemberReportDoc = defineDoc<{
  runEpoch?: number; report?: WorkerReportRecord; missing?: string[]; verified?: string[]; progressReads?: string[];
} & JsonObject>({
  kind: "kulo.member-report", version: 1, scope: "conversation", history: "latest", fork: "initial",
  checkpointWhen: () => true, initial: () => ({}),
});

export const missingMaterials = "未读到本次任务指定的原文件，无法核实结果。请提供可读取的文件或授权访问对应目录。";

// Direct answers and tool reports share one output boundary. Never claim a
// complete preview when the bounded text omitted part of the member's answer.
export function memberReport(t: Ticket, uploads: KuloUploadStore, version: string, report: WorkerReportRecord): WorkerReportRecord {
  const preview = t.memberExecution?.previewOnly;
  const result = spillOversizedReport({
    uploads: preview ? undefined : uploads, ticketId: t.id, runEpoch: t.runEpoch, version,
    ownerConversationId: t.workerConversationId, originConversationId: t.originConversationId, report,
  });
  if (preview && result.state === "ready" && (result.summary !== report.summary || result.deliverable !== report.deliverable)) {
    return { ...result, state: "blocked", deliverable: result.deliverable ?? result.summary,
      summary: "预览过长，当前只展示了部分内容。", question: "可以拆分预览，请指定先展示哪一部分。" };
  }
  return result;
}

function filePaths(t: Ticket, platform?: string) {
  const path = pathApiForPlatform(platform);
  // Darwin's temporary root can be displayed as /var or /private/var.
  // Resolve known aliases back to the granted spelling before checking each
  // component for symlinks. Do not follow arbitrary model-supplied links.
  const canonical = (v: string) => platform === "darwin" ? v.replace(/^\/private\/(?=var\/|tmp\/)/, "/") : v;
  const cwd = S.getEffectiveWorkspaceDir(t);
  const resolve = (base: string, s: string) => {
    const file = canonical(path.resolve(base, s));
    for (const root of [t.scratchDir, cwd]) {
      if (root && isInsideDir(path, canonical(root), file)) return path.join(root, path.relative(canonical(root), file));
    }
    if (t.projectId && S.getActiveStagedCwd(t) && isInsideDir(path, canonical(t.workspaceDir), file)) {
      return path.join(cwd, path.relative(canonical(t.workspaceDir), file));
    }
    return file;
  };
  return { path, canonical, cwd, resolve };
}

// Only a failed read of a file explicitly called for in this assignment
// blocks delivery. A missing optional file must not break unrelated work.
function requiredFile(t: Ticket, raw: unknown, platform?: string) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 4096) return;
  const { path, canonical, cwd, resolve } = filePaths(t, platform);
  const file = resolve(t.projectId ? cwd : t.scratchDir!, raw.replace(/^@/, ""));
  const base = t.projectId ? cwd : t.scratchDir!;
  const relative = isInsideDir(path, base, file) ? path.relative(base, file) : undefined;
  const references = [file, relative, relative && t.projectId && path.join(t.workspaceDir, relative)];
  const sourced = t.executionRoute?.kind === "own" && t.executionRoute.sourceEntryIds.length;
  const text = [t.goal, t.scope, t.assignment, t.acceptance, ...(sourced ? [] : [t.title, t.contextSummary])].join("\n");
  if (!references.some(ref => ref && (text.includes(ref) || text.includes(canonical(ref))))) return;
  return sha256Hex(file);
}

// A single cat stream has no file boundaries. This only recognizes simple
// inspection commands against multiple originals explicitly named by the job.
// Do not rewrite shell commands, pipelines or intentional output redirections.
function joinedOriginals(t: Ticket, command: string, platform?: string) {
  if (!t.projectId || /[|<>$\x60]/.test(command)) return;
  const files = new Set<string>();
  for (const part of command.split(/&&|[;\n]/)) {
    if (!part.trim()) continue;
    const [bin, ...args] = splitShellArgs(part.trim()) ?? [];
    const name = bin?.replace(/^\/(?:usr\/)?bin\//, "");
    if (name === "ls" || name === "pwd") continue;
    if (name !== "cat") return;
    for (const arg of args) {
      const key = !arg.startsWith("-") && requiredFile(t, arg, platform);
      if (key) files.add(key);
    }
  }
  return files.size > 1 ? files : undefined;
}

export function memberToolNames(t: Ticket, sandboxed: boolean, surface?: MemberExecutionOptions["computerSurface"]) {
  const m = t.memberExecution;
  const allowed = new Set(["kulo_report"]);
  if (t.executionRoute?.version === 1 && m && !m.previewOnly && !t.schedule) allowed.add(t.executionRoute.kind === "own" ? "kulo_context" : "kulo_context_recall");
  if (canCoordinate(t)) allowed.add("kulo_work");
  if (m?.previewOnly) {
    if (t.projectId) allowed.add("read");
    return allowed;
  }
  allowed.add("kulo_tool_output_read");
  if (t.connectionIds?.length) {
    allowed.add("kulo_connections");
    allowed.add("kulo_connection_use");
  }
  if (m?.sourceEntryId && !t.parentTicketId && !t.schedule) allowed.add("kulo_service");
  // Built-in runs must have a matching frozen sandbox grant for this epoch.
  if (surface && sandboxed && !t.externalExecution && hasExecutionGrant(t)) {
    const runtime = { ...surface(t), hasScratch: !!t.scratchDir };
    if (t.executionRoute?.version === 1 && !t.readOnly && isToolSurfaceAllowed("kulo_artifact", runtime)) allowed.add("kulo_artifact");
    for (const name of executionToolNames) {
      if (isToolSurfaceAllowed(name, runtime)) allowed.add(name);
    }
  }
  if (t.projectId || t.scratchDir) allowed.add("read");
  if (t.scratchDir || (t.projectId && !t.readOnly)) {
    allowed.add("write");
    allowed.add("edit");
    allowed.add("kulo_publish_asset");
  }
  // Shell code requires an OS-enforced boundary. A trusted file grant alone
  // cannot constrain a command or the project script it invokes.
  if (t.projectId && (sandboxed || t.readOnly || S.getActiveStagedCwd(t))) allowed.add("bash");
  return allowed;
}

const denied = "本轮任务、成员或目录授权已变更，已停止执行。";
class MemberExpired extends Error { constructor(message = denied) { super(message); } }
async function activeMember(tx: Tx, cid: ConversationId, opts: MemberExecutionOptions) {
  const state = await tx.doc(S.KuloStateDoc);
  const id = state.conversationToTicket[String(cid)];
  const t = id ? state.tickets[id] : undefined;
  if (!t?.memberExecution || t.externalExecution || t.workerConversationId !== Number(cid)
    || t.status !== "running" || t.waiting || t.cleanupPending || !state.slots.holders.includes(t.id)
    || (t.workspaceStaging?.mode === "staged" && !S.getActiveStagedCwd(t))
    || opts.ticketAgentBlock(t) || !await isWorkerRelayOriginCurrent(tx, t)) throw new MemberExpired();
  if (pendingMemberGuidance(t)) throw new MemberExpired("已收到新的补充要求，旧步骤已停止。");
  const input = await tx.submissionByRequest(cid, memberRequestId(t));
  const live = (await tx.doc(LiveDoc, cid)).run;
  const pending = await tx.doc(MemberReportDoc, cid);
  if (!input || input.status !== "placed" || live?.inputs.length !== 1 || live.inputs[0] !== input.id
    || (pending.report && pending.runEpoch === t.runEpoch)) throw new MemberExpired();
  if (t.reviewTicketId) await currentReviewSource(tx, t);
  return { t, state, live, pending, input };
}

export function createMemberExecutionExtension(opts: MemberExecutionOptions) {
  const rejected = (err: unknown) => err instanceof MemberExpired
    ? textToolResult(err.message, { isError: true, control: { terminate: true } })
    : toolErrorResult(opts.redact(err instanceof Error ? err.message : denied));
  async function check(api: ToolExecutionApi, ctx: Context, name: string) {
    ctx.abortSignal?.throwIfAborted();
    return api.commit(async tx => {
      const { t, state, pending } = await activeMember(tx, api.conversationId, opts);
      if (name === "kulo_publish_asset" && pending.runEpoch === t.runEpoch && pending.missing?.length) throw new Error(missingMaterials);
      const mode = state.ticketExecutionModes?.[t.id];
      const allowed = memberToolNames(t, mode?.runEpoch === t.runEpoch && mode.mode === "sandboxed",
        executionToolNames.has(name) || name === "kulo_artifact" ? opts.computerSurface : undefined);
      if (t.latestReport && t.latestReport.state !== "progress") throw new MemberExpired();
      if (!allowed.has(name)) {
        if (executionToolNames.has(name) || name === "kulo_artifact") throw new Error("当前任务或目标设备已不再提供此工具。");
        throw new MemberExpired();
      }
      return cloneDurable(t);
    }, ctx);
  }

  async function recordRead(api: ToolExecutionApi, ctx: Context, key: string, ok: boolean, original = false) {
    await api.commit(async tx => {
      const { t, pending } = await activeMember(tx, api.conversationId, opts);
      if (pending.runEpoch !== t.runEpoch) {
        pending.runEpoch = t.runEpoch;
        delete pending.missing;
        delete pending.verified;
        delete pending.progressReads;
      }
      if (ok) {
        if (original) pending.progressReads = [...(pending.progressReads ?? []).slice(-15), api.callId];
        pending.verified = [...new Set([...(pending.verified ?? []), key])];
        pending.missing = (pending.missing ?? []).filter(id => id !== key);
      } else if (!pending.verified?.includes(key)) {
        pending.missing = [...new Set([...(pending.missing ?? []), key])];
      }
    }, ctx);
  }

  async function checkedFile(t: Ticket, name: string, raw: unknown, api: ToolExecutionApi, ctx: Context) {
    if (typeof raw !== "string" || !api.env) throw new Error("任务文件路径或执行环境不可用。");
    const { path, cwd, resolve } = filePaths(t, opts.envManager.getEnvDescriptor(t.envId)?.platform);
    const writing = name === "write" || name === "edit";
    const scratchOnly = !t.projectId || (t.readOnly && (writing || name === "kulo_publish_asset"));
    const target = raw.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/gu, " ").replace(/^@/u, "");
    if (!target.trim() || target.startsWith("~") || target.split(/[\\/]/).includes("..")
      || /(?:^|[\\/])(?:\.env(?:\.|$)|credentials\.json$|\.git(?:[\\/]|$)|\.kulo-state(?:[\\/]|$)|\.secure(?:[\\/]|$))/iu.test(target)) {
      throw new Error("文件必须位于任务授权范围内，不能访问凭据或内部状态。");
    }
    const abs = resolve(scratchOnly ? t.scratchDir! : cwd, target);
    const assertActive = async () => { await check(api, ctx, name); };
    // A relative read following a read-only report write must see that
    // output, even when a project file happens to have the same name.
    if (t.projectId && t.readOnly && name === "read" && t.scratchDir && !path.isAbsolute(target)) {
      const output = resolve(t.scratchDir, target);
      if (isInsideDir(path, t.scratchDir, output) && await executionFileInfo(api.env, t.scratchDir, ctx)) {
        const checked = await checkedExecutionPath(api.env, t.scratchDir, output, ctx, { assertActive });
        if (await executionFileInfo(api.env, checked, ctx)) return checked;
      }
    }
    const scratch = t.scratchDir && isInsideDir(path, t.scratchDir, abs);
    if (scratchOnly && !scratch) throw new Error(name === "read"
      ? "该路径不在任务授权目录内，未读取文件。回读刚写的成果请沿用相对路径。缺少必要原件时请用 blocked 请求文件或目录授权，不能编造内容或声称已核验。"
      : "请使用相对路径将成果写入任务临时目录，原目录未授权写入。");
    if (scratch && (writing || name === "kulo_publish_asset") && isInsideDir(path, path.join(t.scratchDir!, "inputs"), abs)) {
      throw new Error("输入材料只能读取，不能覆盖或作为生成的成果提交。");
    }
    const root = scratch ? t.scratchDir! : cwd;
    if (!isInsideDir(path, root, abs)) throw new Error("文件必须位于任务授权范围内。");
    return checkedExecutionPath(api.env, root, abs, ctx, { assertActive, allowDirectory: name === "read" && t.memberExecution?.previewOnly });
  }

  // A plain directory listing replaces shell-based discovery for previews.
  // No command execution, recursion, symlinks or hidden credentials.
  async function listDirectory(path: string, filter: unknown, api: ToolExecutionApi, ctx: Context) {
    const names: string[] = [];
    const query = typeof filter === "string" ? filter.toLowerCase() : "";
    let scanned = 0, length = 0;
    const limited = () => scanned >= 4096 || length >= 8000;
    await readEnvDirPages(api.env!, path, ctx, {
      pageSize: () => limited() ? 0 : 128,
      onInvalidPage: () => { throw new Error("无法核对目录内容。"); },
      onEntry: ({ name, kind }) => {
        if (limited()) return;
        scanned++;
        if (!name || name.length > 255 || kind === "symlink" || /^(?:\.|credentials\.json$)|[\x00-\x1f\x7f/\\]/iu.test(name)
          || !name.toLowerCase().includes(query)) return;
        names.push(kind === "directory" ? name + "/" : name);
        length += name.length + 2;
      },
    });
    await check(api, ctx, "read");
    return textToolResult(JSON.stringify({ entries: names.sort(), truncated: limited() }));
  }

  const wrap = (name: string) => ({
    kind: "tool" as const, tool: name,
    wrap: (tool: ToolRegistration): ToolRegistration => ({
      ...tool,
      ...(name === "kulo_publish_asset" ? {
        description: "Stage a generated file from this task for review. pending_review is not a delivery receipt.",
        parameters: toolObj({ path: reqStr("Path of an output file."), name: optStr(), mime_type: optStr(), caption: optStr() }),
      } : {}),
      replay: executionToolNames.has(name) ? tool.replay :
        name === "read" || name === "kulo_tool_output_read" || name === "kulo_publish_asset" ? "safe" : "unsafe",
      execute: async (args, api, ctx) => {
        let required: string | undefined;
        try {
          const t = await check(api, ctx, name);
          await assertTicketProjectAuthorized(opts.projects(), opts.envManager, t, ctx);
          if (executionToolNames.has(name) || name === "kulo_tool_output_read" || name === "kulo_connections" || name === "kulo_connection_use") {
            return await tool.execute(args, api, ctx);
          }
          const a = asRecord(args) ?? {};
          const platform = opts.envManager.getEnvDescriptor(t.envId)?.platform;
          if (name === "read") required = requiredFile(t, a.path, platform);
          if (name === "bash") {
            if (typeof a.command !== "string" || hasHardExecuteRedline(a.command)) {
              return toolErrorResult("命令超出当前任务的执行权限。请说明阻塞原因，不要发布、提权或向外发送。");
            }
            const combined = joinedOriginals(t, a.command, platform);
            if (combined) {
              for (const key of combined) await recordRead(api, ctx, key, false);
              return toolErrorResult("原文件可能没有结尾换行，合并输出无法区分来源。请用 read 分别读取每个文件再核对。");
            }
            const timeout = typeof a.timeout === "number" ? Math.min(a.timeout, 300) : 120;
            await check(api, ctx, name);
            const result = await tool.execute({ ...a, timeout }, api, ctx);
            if (!result.isError && !asRecord(result.structuredOutput)?.truncated
              && !result.output?.some(p => p.type === "text" && containsToolOverflowMarker(p.text))
              && !/[;&|<>$\n]/.test(a.command)) {
              const [bin, ...files] = splitShellArgs(a.command) ?? [];
              if (bin && /^(?:\/(?:usr\/)?bin\/)?(?:cat|head|tail)$/.test(bin)) {
                for (const file of files) {
                  const key = !file.startsWith("-") && requiredFile(t, file, platform);
                  if (key) await recordRead(api, ctx, key, true);
                }
              }
            }
            return result;
          }
          if (name === "kulo_publish_asset" && (a.ticket_id !== undefined || a.asset_id !== undefined)) {
            return toolErrorResult("只能按路径提交当前任务生成的文件。");
          }
          const path = await checkedFile(t, name, a.path, api, ctx);
          if (name === "read" && t.memberExecution?.previewOnly && (await executionFileInfo(api.env!, path, ctx))?.kind === "directory") {
            return await listDirectory(path, a.filter, api, ctx);
          }
          // The relative path may resolve to an output in scratch. Reading
          // that draft cannot supply evidence about a missing project file.
          if (name === "read") required = requiredFile(t, path, platform);
          await check(api, ctx, name);
          const result = await tool.execute({ ...a, path }, api, ctx);
          if (required) {
            const fp = filePaths(t, platform);
            const original = name === "read" && !!t.projectId && !!t.readOnly && !a.offset && !a.limit
              && isInsideDir(fp.path, fp.cwd, path) && !asRecord(result.structuredOutput)?.truncated;
            await recordRead(api, ctx, required, !result.isError, original);
          }
          return result;
        } catch (err) {
          ctx.abortSignal?.throwIfAborted();
          if (required && !(err instanceof MemberExpired)) {
            await recordRead(api, ctx, required, false);
            return toolErrorResult(`${opts.redact(String(err))} 未读到指定原件。请核对目录或请求提供文件，不能编造内容或声称已核验。`);
          }
          return rejected(err);
        }
      },
    }),
  });

  async function acceptsImages(api: ToolExecutionApi, ctx: Context) {
    const agent = await api.agent(ctx);
    const model = agent.model && api.models.getModel(agent.model.provider, agent.model.modelId);
    return !!model?.input.includes("image");
  }
  const artifact = defineTool({
    name: "kulo_artifact", deferred: true, replay: "unsafe",
    description: ARTIFACT_PREVIEW_DESCRIPTION + " No clicks or publication.",
    parameters: toolObj({
      action: strEnum(["preview"]), path: str({ minLength: 1, maxLength: 4096 }), root: opt(strEnum(ARTIFACT_PREVIEW_ROOTS)),
      widths: opt(arr(int({ minimum: 240, maximum: 1920 }), { minItems: 1, maxItems: 3 })), motion: opt(bool()),
    }),
    execute: async (a, api, ctx) => {
      try {
        if (!api.env) return toolErrorResult("当前执行环境不支持文件预览。");
        const current = async () => {
          const t = await check(api, ctx, "kulo_artifact");
          await assertTicketProjectAuthorized(opts.projects(), opts.envManager, t, ctx, { checkRevision: true });
          return t;
        };
        const result = await previewTaskArtifact({
          current, ticket: await current(), env: api.env, manager: opts.envManager, ctx,
          inputDigest: (t, name) => preparedInputDigest({ harness: opts.harness(), uploads: opts.uploads, envManager: opts.envManager, redact: opts.redact }, t, name, ctx),
          protectedPaths: opts.protectedPaths(), uploads: opts.uploads, images: await acceptsImages(api, ctx),
        }, a);
        return isKuloMcpMultimodalResult(result)
          ? { output: [{ type: "text" as const, text: JSON.stringify(result.data) }, ...result.images] }
          : textToolResult(JSON.stringify(result));
      } catch (err) { ctx.abortSignal?.throwIfAborted(); return rejected(err); }
    },
  });
  async function runExecution(name: string, args: Record<string, unknown>, api: ToolExecutionApi, ctx: Context) {
    try {
      const ticket = await check(api, ctx, name);
      if (!opts.execution) throw new MemberExpired();
      const result = await opts.execution(ticket, name, args, api.callId, ctx);
      if (isKuloMcpMultimodalResult(result)) {
        if (!await acceptsImages(api, ctx)) return textToolResult(JSON.stringify({
          ...asRecord(result.data), contentProvided: false, imageWidths: undefined, note: "本次模型无法审阅图像，尚未视觉核验。",
        }));
        return { output: [{ type: "text" as const, text: JSON.stringify(result.data) }, ...result.images] };
      }
      const wait = name === "kulo_work" && args.action === "wait" && asRecord(result)?.waiting === true;
      return textToolResult(JSON.stringify(result), wait ? { control: { terminate: true } } : {});
    } catch (err) { return rejected(err); }
  }
  const work = defineTool({
    name: "kulo_work", replay: "safe",
    description: "Use inspect result_refs[].ref as inputs to prepare files or delegate accepted outputs. limit is a cap, offset=nextOffset. members; delegate(member_id,goal); wait(review_ids?) to suspend until all results, a blocker or a listed task arrives; optional notice on status/inspect only for a long next step; status; inspect(task_id); accept or revise(task_id,feedback) after inspection.",
    parameters: toolObj({
      action: strEnum(["members","delegate","status","inspect","prepare","accept","revise","deliver","wait"]),
      delivery: opt(strEnum(["internal","on_ready","on_accept"])),
      task_id: optStr(), member_id: optStr(), goal: opt(str({minLength:1,maxLength:16000})),
      scope: opt(str({maxLength:4000})), acceptance: opt(str({maxLength:4000})), context_summary: opt(str({maxLength:16000})),
      read_only: opt(bool()), attachments: opt(arr(str(), { maxItems: 16 })),
      inputs: opt(arr(str({maxLength:128}), { minItems: 1, maxItems: 16 })),
      review_ids: opt(arr(str({maxLength:160}), {maxItems:64})), notice: opt(str({maxLength:160})),
      assignment_versions: opt(arr(int({minimum:1}), {maxItems:64})), feedback: opt(str({maxLength:4000})),
      asset_id: optStr(), offset: opt(int({minimum:0})), limit: opt(int({minimum:1,maximum:24000})),
    }),
    execute: (a,api,ctx) => runExecution("kulo_work", a, api, ctx),
  });
  const recall = defineTool({
    name: "kulo_context_recall", replay: "safe",
    description: "Look up authorized work preferences within this assignment.",
    parameters: toolObj({ query: str({ minLength: 1, maxLength: 1024 }) }),
    execute: (a,api,ctx) => runExecution("kulo_context_recall", a, api, ctx),
  });
  const context = defineTool({
    name: "kulo_context", replay: "safe",
    description: "Read authorized work memory with recall(query). Own tasks may also use history_search(query), history_read(ref,offset?,limit?).",
    parameters: toolObj({
      action: strEnum(["recall","history_search","history_read"]),
      query: opt(str({maxLength:1024})), ref: opt(str({maxLength:128})), offset: opt(int({minimum:0})), limit: opt(int({minimum:1,maximum:6000})),
    }),
    execute: (a,api,ctx) => runExecution("kulo_context", a, api, ctx),
  });
  const report = defineTool({
    name: "kulo_report", replay: "safe",
    description: "Report a milestone with progress and continue. Use blocked with one question for missing input, failed for unresolved errors, ready after checking results. Only ready may submit files. Only if instructed, provide public_text and/or mark public files for Hub delivery. A final report ends this turn.",
    parameters: toolObj({
      state: strEnum(["progress", "blocked", "failed", "ready"]),
      summary: reqStr("In the user's language, include key results and figures, checks run, untested scope, blockers and open decisions."),
      question: optStr("Required for blocked."),
      deliverable: optStr("Optional when files and summary suffice. Preserve separate requested text, usage, sources and evidence. For progress, quote a complete sentence from a verified read in both summary and deliverable."),
      public_text: opt(str({ minLength: 1, maxLength: 4000 })),
      files: opt(arr(obj({ path: str({ minLength: 1, maxLength: 4096 }), name: optStr(), public: opt(bool()), caption: opt(str({ maxLength: 500 })) }), { maxItems: 16 })),
    }),
    execute: async (a, api, ctx) => {
      if (!a.summary.trim() || (a.state === "blocked" && !a.question?.trim())) return toolErrorResult("请简述结果，受阻时需提供具体问题。");
      if (a.files?.length && a.state !== "ready") return toolErrorResult("只有完成报告能提交最终文件。");
      try {
        const t = await check(api, ctx, "kulo_report");
        if (t.memberExecution?.previewOnly && a.files?.length) return toolErrorResult("本次只预览，请直接回复文本，不提交文件。");
        if (a.state === "ready" && await api.commit(async tx => {
          const { pending } = await activeMember(tx, api.conversationId, opts);
          if (pending.runEpoch !== t.runEpoch || !pending.missing?.length) return false;
          pending.report = { state: "blocked", summary: missingMaterials, question: missingMaterials, at: api.now() };
          return true;
        }, ctx)) return textToolResult(missingMaterials, { control: { terminate: true } });
        checkPublicSelection(t, a.state, a.public_text, a.files, opts.redact);
        const submitted: ChatAttachment[] = [];
        for (const [idx, file] of (a.files ?? []).entries()) {
          const path = await checkedFile(t, "kulo_publish_asset", file.path, api, ctx);
          await check(api, ctx, "kulo_publish_asset");
          submitted.push(await opts.publishAsset(compact({ path, name: file.name }), { ...api, callId: `${api.callId}:file:${idx}` }, ctx));
        }
        await api.commit(async tx => {
          const { t: cur, pending, input } = await activeMember(tx, api.conversationId, opts);
          if (cur.runEpoch !== t.runEpoch || (cur.latestReport && cur.latestReport.state !== "progress")) throw new MemberExpired();
          const result = memberReport(cur, opts.uploads, api.callId, compact({
            state: a.state, summary: opts.redact(a.summary.trim()), at: api.now(),
            publicSubmission: publicSubmission(cur, a.state, a.public_text, a.files, submitted, opts.uploads, opts.redact),
            deliverable: a.deliverable?.trim() ? opts.redact(a.deliverable.trim()) : undefined,
            question: a.state === "blocked" ? opts.redact(a.question!.trim()) : undefined,
          }));
          if (a.state === "progress") {
            cur.latestReport = result;
            cur.updatedAt = api.now();
            if (cur.executionRoute?.kind !== "assignment" && !await publishMemberUpdate(tx, cur) && input.entry && !pending.missing?.length) {
              await reportDelegatedProgressInTx(tx, cur, {
                kind: "builtin", sourceEntryId: Number(input.entry), redact: opts.redact,
                reads: pending.runEpoch === cur.runEpoch ? pending.progressReads : undefined,
              }, api.now());
            }
          } else {
            pending.runEpoch = t.runEpoch;
            pending.report = result;
          }
        }, ctx);
        if (a.state === "progress") opts.notifyTickets();
        if (a.state === "progress") return textToolResult("已记录进展，请继续执行。");
        const receipt = t.memberExecution?.previewOnly ? "已记录预览结果。" : "已记录任务结果。"
          + (a.files?.length ? "提交附件不代表已送达聊天。" : "")
          + (S.getActiveStagedCwd(t) ? "项目副本中的变更需另行确认应用。" : "");
        return textToolResult(receipt, { control: { terminate: true } });
      } catch (err) {
        ctx.abortSignal?.throwIfAborted();
        return rejected(err);
      }
    },
  });

  const connections = opts.connections ? createConnectionTools(opts.connections, "worker").filter(tool => tool.name !== "kulo_connection_request") : [];
  return defineExtension({
    name: "kulo-member-execution", tools: [report, work, context, recall, artifact, ...connections, ...opts.sharedTools],
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        try {
          const preview = await opts.harness().commit(async tx => {
            const { t, live, input } = await activeMember(tx, api.conversationId, opts);
            if (live.taskId !== api.taskId || opts.connectionScopeCurrent?.(t) === false) throw new MemberExpired();
            if (ctx.abortSignal && t.originTopicId === "root" && !t.projectId && t.memberExecution?.scope === "private"
                && t.memberExecution.sourceEntryId && !t.schedule && !t.parentTicketId) {
              opts.requests?.set(ctx.abortSignal, { task: +api.taskId, admission: +input.id });
            }
            return t.memberExecution?.previewOnly === true;
          }, ctx);
          if (!preview) {
            const clean = withoutPriorPrivateBatches(messages);
            return clean === messages ? undefined : { messages: [...clean] };
          }
          // A completed text preview has one output channel, the final answer.
          // Keep the registered tool compatible with previously issued calls.
          return { messages: messages.map(m => m.role === "system" && m.toolsAdded?.length
            ? { ...m, toolsAdded: m.toolsAdded.map(tool => tool.name !== "kulo_report" ? tool : {
              ...tool, description: "Report progress, a blocker or failure. Return a completed preview as the final answer.",
              parameters: toolObj({ state: strEnum(["progress", "blocked", "failed"]),
                summary: reqStr("Progress or problem."), question: optStr("Required for blocked.") }),
            }) } : m) };
        } catch (error) {
          // Pi treats thrown hook errors as diagnostics. Explicitly mark
          // this generation aborted; the mark cancels our own join via ctx.
          if (!ctx.abortSignal?.aborted) {
            if (!(error instanceof MemberExpired)) console.error("[MemberExecution]", opts.redact(String(error)));
            try { await opts.harness().abortTask(api.taskId, ctx); }
            catch (err) { if (!ctx.abortSignal?.aborted) console.error("[MemberExecutionAbort]", opts.redact(String(err))); }
          }
          return { messages: [] };
        }
      },
      afterResponse: async (answer, api, ctx) => {
        if (!ctx.abortSignal || !opts.requests) return;
        const save = memberResponse(opts.requests, ctx.abortSignal, +api.taskId, answer);
        if (!save) return;
        await opts.harness().commit(async tx => {
          const state = await tx.doc(S.KuloStateDoc);
          const id = state.conversationToTicket[String(api.conversationId)];
          const t = id && state.tickets[id];
          if (t && t.workerConversationId === +api.conversationId && t.status === "running" && !t.externalExecution) {
            await save(tx, api.conversationId, memberRequestId(t));
          }
        }, ctx);
      },
    })],
    wraps: ["read", "write", "edit", "bash", "kulo_tool_output_read", "kulo_publish_asset",
      ...connections.map(t => t.name), ...executionToolNames].map(wrap),
  });
}
