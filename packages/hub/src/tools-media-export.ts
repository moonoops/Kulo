import { createHash } from "node:crypto";
import fs from "node:fs";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTool, type Harness, type JsonObject, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, opt } from "@earendil-works/pi-schema";
import type { CapabilitySnapshot, MediaJob, MediaJobRequest, MediaJobSource } from "@kulo/protocol";
import { InFlightDedupe } from "./capability-helpers.js";
import { jsonToolResult, optBool, optEnum, optStr, optStrArr, reqStr, strEnum, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import {
  EXECUTION_FILE_CHUNK_BYTES, ExecutionFileError, checkedExecutionPath,
  executionFileHash, executionFileInfo, writeExecutionFile,
} from "./execution-files.js";
import { MediaJobError, type KuloMediaJobs } from "./media-jobs.js";
import { parseSettingsTopicConversationId } from "./settings-doc.js";
import { resolveDeferredAddTools } from "./tool-surface.js";
import { MAX_VIDEO_UPLOAD_BYTES, type KuloUploadStore } from "./uploads.js";

interface ExportReceipt {
  fingerprint: string; target: string; assetId: string; hash: string; size: number; completed: boolean;
}
export const KuloMediaExportsDoc = defineDoc<{ operations: Record<string, ExportReceipt> } & JsonObject>({
  kind: "kulo.media-exports", version: 1, scope: "session",
  initial: () => ({ operations: {} }) as { operations: Record<string, ExportReceipt> } & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

export interface MediaExportOptions {
  scope: (api: ToolExecutionApi) => Promise<MediaJobSource>;
  validateInput: (assetId: string, source: MediaJobSource) => Promise<void>;
  assertActive: (source: MediaJobSource) => Promise<void>;
  uploads: () => KuloUploadStore;
  harness: () => Harness;
}
export interface MediaExportInput { asset_id: string; path: string; overwrite?: boolean }
export interface MediaExportResult { path: string; assetId: string; reused: boolean }

const digest = (input: string | Uint8Array) => createHash("sha256").update(input).digest("hex");
function check(cond: unknown, status: number, code: string, message: string): asserts cond {
  if (!cond) throw new ExecutionFileError(status, code, message);
}

export function createMediaExporter(options: MediaExportOptions) {
  const dedupe = new InFlightDedupe<MediaExportResult>();
  return async (input: MediaExportInput, api: ToolExecutionApi, context: Context): Promise<MediaExportResult> => {
    const source = await options.scope(api);
    check(source.ticketId && !source.readOnly && api.env, 403, "media_export_scope_denied", "只能由有写资格的运行中 Worker 转存项目素材。");
    const { env } = api;
    const assertActive = () => options.assertActive(source);
    await assertActive();
    await options.validateInput(input.asset_id, source);
    const loaded = options.uploads().getUpload(input.asset_id);
    check(loaded, 404, "media_export_asset_missing", "受管资源不存在。");
    check(loaded.record.size <= MAX_VIDEO_UPLOAD_BYTES, 413, "media_export_asset_too_large", "资源超过转存大小上限。");
    const target = await checkedExecutionPath(env, env.cwd, input.path, context, { assertActive });
    const handle = await fs.promises.open(loaded.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const initial = await handle.stat();
      check(initial.isFile() && initial.size === loaded.record.size, 409, "media_export_asset_changed", "受管资源已经变化。");
      async function* chunks(): AsyncGenerator<Uint8Array> {
        for (let offset = 0; offset < initial.size; ) {
          await assertActive();
          check(!context.abortSignal?.aborted, 499, "media_export_aborted", "素材转存已停止。");
          const buf = Buffer.alloc(Math.min(EXECUTION_FILE_CHUNK_BYTES, initial.size - offset));
          const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
          check(bytesRead === buf.length, 409, "media_export_asset_changed", "受管资源读取中断。");
          offset += bytesRead;
          yield buf;
        }
        const final = await handle.stat();
        check(final.size === initial.size && final.mtimeMs === initial.mtimeMs, 409, "media_export_asset_changed", "受管资源在转存期间发生变化。");
      }
      let hash = loaded.record.sha256;
      if (!hash) {
        const legacy = createHash("sha256");
        for await (const b of chunks()) {
          legacy.update(b);
        }
        hash = legacy.digest("hex");
      }
      const key = digest(`${Number(api.conversationId)}:${api.callId}`);
      const fp = digest(JSON.stringify({
        assetId: input.asset_id, target, hash, size: initial.size, overwrite: Boolean(input.overwrite),
        envId: env.id, ticketId: source.ticketId, projectId: source.projectId,
      }));
      const conflict = (): never => {
        throw new ExecutionFileError(409, "media_export_command_conflict", "同一工具调用不能转存不同的素材或路径。");
      };
      return (await dedupe.run(key, fp, conflict, async () => {
        const receipt = await options.harness().commit(async (tx) => {
          const ops = (await tx.doc(KuloMediaExportsDoc)).operations;
          if (!Object.hasOwn(ops, key)) {
            const next: ExportReceipt = { fingerprint: fp, target, assetId: input.asset_id, hash, size: initial.size, completed: false };
            ops[key] = next;
            return next;
          }
          if (ops[key]!.fingerprint !== fp) conflict();
          return JSON.parse(JSON.stringify(ops[key])) as ExportReceipt;
        }, BACKGROUND_CONTEXT);
        await assertActive();
        if (receipt.completed) {
          const info = await executionFileInfo(env, target, context);
          check(
            info?.kind === "file" && info.size === receipt.size
            && (await executionFileHash(env, target, receipt.size, context, assertActive)) === receipt.hash,
            409, "media_export_target_changed", "已转存文件已被修改或移除，未重复写入。",
          );
          return { path: target, assetId: input.asset_id, reused: true };
        }
        const written = await writeExecutionFile({
          env, root: env.cwd, target, size: initial.size, hash, chunks: chunks(),
          overwrite: input.overwrite, assertActive, context,
        });
        await assertActive();
        await options.harness().commit(async (tx) => {
          const cur = (await tx.doc(KuloMediaExportsDoc)).operations[key];
          check(cur?.fingerprint === fp, 409, "media_export_command_conflict", "转存记录已变化。");
          cur.completed = true;
        }, BACKGROUND_CONTEXT);
        return { path: written.path, assetId: input.asset_id, reused: written.reused };
      })).value;
    } finally {
      await handle.close();
    }
  };
}

export function createMediaExportExtension(options: MediaExportOptions) {
  const execute = createMediaExporter(options);
  return defineExtension({
    name: "kulo-media-export",
    tools: [defineTool({
      name: "kulo_media_export", deferred: true, replay: "safe",
      description: "Export a managed asset authorized for this task into the bound project workspace on its execution node and return the node file path (does not overwrite existing files unless overwrite=true). 关键词：导出素材 转存附件 保存生成图片到工作目录",
      parameters: toolObj({ asset_id: reqStr(), path: reqStr(), overwrite: optBool() }),
      execute: async (args, api, context) => {
        const v = await execute(args, api, context);
        return jsonToolResult(v, { details: { path: v.path, assetId: v.assetId, reused: v.reused } });
      },
    })],
  });
}

export interface MediaToolsOptions {
  get: () => KuloMediaJobs;
  capabilities: () => Promise<CapabilitySnapshot>;
  scope: (api: ToolExecutionApi) => MediaJobSource | Promise<MediaJobSource>;
  authorize?: (request: MediaJobRequest, api: ToolExecutionApi) => void | Promise<void>;
}

const toMediaResult = (value: unknown, addTools?: string[]) =>
  jsonToolResult(value, compact({ details: value as never, control: addTools?.length ? { addTools } : undefined }));
const canAccessMedia = (job: MediaJob, source: MediaJobSource) =>
  job.source.topicId === source.topicId && (!source.ticketId || job.source.ticketId === source.ticketId);

const BASE_MEDIA_PARAMS = {
  operation_id: reqStr("Idempotency key for this specific asset/version intent; reuse across retries/resumes, create a new ID only for a new asset or version."),
  capability_id: optStr("Specific enabled capability ID when explicitly requested by the user; omit for automatic routing."),
  prompt: reqStr("Detailed generation or editing prompt."),
  reference_asset_ids: optStrArr("Authorized assetIds in the current conversation/ticket (never pass cross-device file paths)."),
  duration_seconds: opt(int({ minimum: 1, maximum: 60 })),
  count: opt(int({ minimum: 1, maximum: 10 })),
};

type GenerateArgs = {
  operation_id: string; capability_id?: string; prompt: string; reference_asset_ids?: string[];
  format?: MediaJobRequest["format"]; aspect_ratio?: string; quality?: string; duration_seconds?: number;
  count?: number; parameters?: string; intent?: MediaJobRequest["intent"]; preference?: MediaJobRequest["preference"];
};

export function createMediaToolsExtension(options: MediaToolsOptions) {
  const genExec = (kind: "image" | "video") => async (args: GenerateArgs, api: ToolExecutionApi, context: Context) => {
    const source = await options.scope(api);
    let parameters: MediaJobRequest["parameters"];
    if (args.parameters !== undefined) {
      if (args.parameters.length > 16_000) throw new MediaJobError(400, "invalid_media_parameters", "图像参数过长。");
      try {
        parameters = JSON.parse(args.parameters) as MediaJobRequest["parameters"];
      } catch {
        throw new MediaJobError(400, "invalid_media_parameters", "图像参数需要有效JSON对象。");
      }
    }
    const request: MediaJobRequest = compact({
      operationId: args.operation_id, kind, capabilityId: args.capability_id, prompt: args.prompt,
      inputAssetIds: args.reference_asset_ids, format: args.format, aspectRatio: args.aspect_ratio,
      quality: args.quality, durationSeconds: args.duration_seconds, count: args.count, source,
      parameters, intent: args.intent, preference: args.preference,
    });
    await options.authorize?.(request, api);
    const job = await options.get().create(request);
    const unfinished = !["completed", "failed", "stopped"].includes(job.status);
    const nextStep = unfinished && source.ticketId
      ? "If waiting for completion, the parent Worker must suspend via kulo_wait(reason='external', job_id=...) rather than polling or resubmitting; subagents should return job_id to their parent Worker."
      : unfinished && !source.ticketId && !source.setupClientId && parseSettingsTopicConversationId(source.topicId) === null
        ? "Job is running in the background; do not poll. Assets will be published to chat automatically and you will be woken via [KULO_MEDIA_RELAY] once your current turn and sibling media jobs settle."
        : undefined;
    return toMediaResult(compact({ job, nextStep }), await resolveDeferredAddTools(api, context, ["kulo_media_job", "kulo_media_export"]));
  };

  return defineExtension({
    name: "kulo-media",
    tools: [
      defineTool({
        name: "kulo_media_capabilities", parameters: toolObj({}), deferred: true, replay: "safe",
        description: "Read enabled image/video capability IDs, models, formats, `imageProfile` parameter options, and routing rules (without credentials). Direct unconfigured capabilities to Capabilities & Skills. 关键词：生图能力 视频生成配置 查看画图模型参数",
        execute: async (_args, api, context) => {
          await options.scope(api);
          const snap = await options.capabilities();
          return toMediaResult({
            revision: snap.revision,
            capabilities: snap.capabilities.filter((i) => i.enabled).map(({
              connectionId, id, name, kind, modelId, formats, supportsEdit, isDefault,
              allowTaskGeneration, maxOutputs, status, imageProfile, defaults, routing,
            }) => ({
              id, name, kind, modelId, formats, supportsEdit, isDefault, allowTaskGeneration,
              maxOutputs, status, imageProfile, defaults, routing,
              adapter: snap.connections.find((c) => c.id === connectionId)?.adapter,
            })),
            imageRouting: snap.imageRouting,
          }, await resolveDeferredAddTools(api, context, ["kulo_generate_image", "kulo_generate_video", "kulo_media_job"]));
        },
      }),
      defineTool({
        name: "kulo_generate_image", deferred: true, replay: "safe",
        description: "Create or resume a durable image generation/edit job. Claim completion only after a job completes and returns real assets; check existing `job_id` via `kulo_media_job` before retrying. 关键词：生成图片 画图 生图 AI绘画 海报 插画 修图",
        parameters: toolObj({
          ...BASE_MEDIA_PARAMS,
          format: optEnum(["png", "jpeg", "webp", "gif", "svg", "mp4"] as const),
          aspect_ratio: optStr(), quality: optStr(),
          parameters: optStr("Optional JSON object matching capability imageProfile (size, quality, background, complexity, outputCompression, frameCount, frameDurationMs, thinkingLevel, grounding, svgModel, svgReasoning, custom)."),
          intent: optEnum(["generate", "edit", "animate", "vector"] as const),
          preference: optEnum(["balanced", "speed", "quality", "cost"] as const),
        }),
        execute: genExec("image"),
      }),
      defineTool({
        name: "kulo_generate_video", deferred: true, replay: "safe",
        description: "Create or resume a durable video job via the configured Flow Chrome subscription connection (never silently switches to paid APIs). Claim completion only after real assets are returned. 关键词：生成视频 AI视频 制作短片 动画视频",
        parameters: toolObj({ ...BASE_MEDIA_PARAMS, format: optEnum(["mp4"] as const) }),
        execute: genExec("video"),
      }),
      defineTool({
        name: "kulo_media_job", deferred: true, replay: "safe",
        description: "List, inspect, resume, or stop media jobs in the current conversation/ticket (`resume` retrieves/verifies the original job without re-billing). 关键词：查询生图进度 视频任务状态 恢复停止媒体作业",
        parameters: toolObj({ action: strEnum(["list", "get", "resume", "stop"] as const), job_id: optStr() }),
        execute: async (args, api) => {
          const source = await options.scope(api);
          if (args.action === "list") return toMediaResult((await options.get().list()).filter((j) => canAccessMedia(j, source)));
          if (!args.job_id) throw new MediaJobError(400, "media_job_required", "请指定媒体作业ID。");
          const job = await options.get().get(args.job_id);
          if (!canAccessMedia(job, source)) throw new MediaJobError(403, "media_job_forbidden", "不能操作其他会话或工单的媒体作业。");
          return toMediaResult(
            args.action === "get" ? job
              : args.action === "resume" ? await options.get().resume(job.id, source)
                : await options.get().stop(job.id),
          );
        },
      }),
    ],
  });
}
