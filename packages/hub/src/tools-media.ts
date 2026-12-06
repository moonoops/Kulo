import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, opt } from "@earendil-works/pi-schema";
import type { CapabilitySnapshot, MediaJob, MediaJobRequest, MediaJobSource } from "@kulo/protocol";
import { jsonToolResult, optEnum, optStr, optStrArr, reqStr, strEnum, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import { MediaJobError, type KuloMediaJobs } from "./media-jobs.js";
import { parseSettingsTopicConversationId } from "./settings-doc.js";
import { resolveDeferredAddTools } from "./tool-surface.js";

export interface MediaToolsOptions {
  get: () => KuloMediaJobs; capabilities: () => Promise<CapabilitySnapshot>;
  scope: (api: ToolExecutionApi) => MediaJobSource | Promise<MediaJobSource>;
  authorize?: (request: MediaJobRequest, api: ToolExecutionApi) => void | Promise<void>;
}

const toResult = (value: unknown, addTools?: string[]) =>
  jsonToolResult(value, compact({ details: value as never, control: addTools?.length ? { addTools } : undefined }));
const canAccess = (job: MediaJob, source: MediaJobSource) =>
  job.source.topicId === source.topicId && (!source.ticketId || job.source.ticketId === source.ticketId);

const BASE_PARAMS = {
  operation_id: reqStr("Idempotency key for this specific asset/version intent; reuse across retries/resumes, create a new ID only for a new asset or version."),
  capability_id: optStr("Specific enabled capability ID when explicitly requested by the user; omit for automatic routing."),
  prompt: reqStr("Detailed generation or editing prompt."),
  reference_asset_ids: optStrArr("Authorized assetIds in the current conversation/ticket (never pass cross-device file paths)."),
  duration_seconds: opt(int({ minimum: 1, maximum: 60 })), count: opt(int({ minimum: 1, maximum: 10 })),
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
      try { parameters = JSON.parse(args.parameters) as MediaJobRequest["parameters"]; }
      catch { throw new MediaJobError(400, "invalid_media_parameters", "图像参数需要有效JSON对象。"); }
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
    return toResult(compact({ job, nextStep }), await resolveDeferredAddTools(api, context, ["kulo_media_job", "kulo_media_export"]));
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
          return toResult({
            revision: snap.revision,
            capabilities: snap.capabilities.filter((i) => i.enabled).map(({ connectionId, id, name, kind, modelId, formats, supportsEdit, isDefault, allowTaskGeneration, maxOutputs, status, imageProfile, defaults, routing }) => ({
              id, name, kind, modelId, formats, supportsEdit, isDefault, allowTaskGeneration, maxOutputs, status, imageProfile, defaults, routing,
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
          ...BASE_PARAMS, format: optEnum(["png", "jpeg", "webp", "gif", "svg", "mp4"] as const), aspect_ratio: optStr(), quality: optStr(),
          parameters: optStr("Optional JSON object matching capability imageProfile (size, quality, background, complexity, outputCompression, frameCount, frameDurationMs, thinkingLevel, grounding, svgModel, svgReasoning, custom)."),
          intent: optEnum(["generate", "edit", "animate", "vector"] as const), preference: optEnum(["balanced", "speed", "quality", "cost"] as const),
        }),
        execute: genExec("image"),
      }),
      defineTool({
        name: "kulo_generate_video", deferred: true, replay: "safe",
        description: "Create or resume a durable video job via the configured Flow Chrome subscription connection (never silently switches to paid APIs). Claim completion only after real assets are returned. 关键词：生成视频 AI视频 制作短片 动画视频",
        parameters: toolObj({ ...BASE_PARAMS, format: optEnum(["mp4"] as const) }),
        execute: genExec("video"),
      }),
      defineTool({
        name: "kulo_media_job", deferred: true, replay: "safe",
        description: "List, inspect, resume, or stop media jobs in the current conversation/ticket (`resume` retrieves/verifies the original job without re-billing). 关键词：查询生图进度 视频任务状态 恢复停止媒体作业",
        parameters: toolObj({ action: strEnum(["list", "get", "resume", "stop"] as const), job_id: optStr() }),
        execute: async (args, api) => {
          const source = await options.scope(api);
          if (args.action === "list") return toResult((await options.get().list()).filter((j) => canAccess(j, source)));
          if (!args.job_id) throw new MediaJobError(400, "media_job_required", "请指定媒体作业ID。");
          const job = await options.get().get(args.job_id);
          if (!canAccess(job, source)) throw new MediaJobError(403, "media_job_forbidden", "不能操作其他会话或工单的媒体作业。");
          return toResult(args.action === "get" ? job : args.action === "resume" ? await options.get().resume(job.id, source) : await options.get().stop(job.id));
        },
      }),
    ],
  });
}
