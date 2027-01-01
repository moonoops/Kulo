import { createHash } from "node:crypto";
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { rememberArtifactPreview } from "./artifact-evidence.js";
import { openExecutionAsset } from "./content-assets.js";
import { hasExecutionGrant } from "./execution-capabilities.js";
import { executionFileInfo } from "./execution-files.js";
import { matchesWorkerRelayRun } from "./scheduler-relay.js";
import { stagedInfoOf } from "./ticket-card-view.js";
import { isInsideDir, pathApiForPlatform } from "./ticket-dispatch.js";
import type { KuloUploadStore } from "./uploads.js";

type Ticket = Readonly<P.TicketRecord>;
type DevicePort = Pick<EnvManager, "getEnvDescriptor" | "requestArtifactPreview">;
interface PreviewOptions {
  ticket: Ticket;
  /** Authenticates this call again, including current tool visibility. */
  current(): Promise<Ticket>;
  inputDigest?(ticket: Ticket, filename: string): Promise<string>;
  manager: DevicePort;
  env: ExecutionEnv | ((root: string) => ExecutionEnv);
  uploads: KuloUploadStore;
  images: boolean;
  protectedPaths: readonly string[];
  ctx: Context;
}

function cwdOf(t: Ticket) {
  const staging = stagedInfoOf(t);
  if (staging.kind) return staging.active ? staging.stagedCwd : undefined;
  return t.externalExecution || t.projectId ? t.workspaceDir : t.scratchDir;
}

const unavailable = "当前任务或执行设备不能预览这份草稿，尚未核实其画面。";
async function snapshot(o: PreviewOptions, root: string, args: P.ArtifactPreviewArgs, platform?: string) {
  const path = pathApiForPlatform(platform);
  const target = path.resolve(root, args.path);
  if (!path.isAbsolute(root) || !isInsideDir(path, root, target)) throw new Error("只能预览所选任务目录内的文件。");
  const inputs = o.ticket.scratchDir && path.join(o.ticket.scratchDir, "inputs");
  let inputDigest: (() => Promise<string>) | undefined;
  if (inputs && isInsideDir(path, inputs, target)) {
    if (!o.inputDigest || args.root !== "scratch" || path.dirname(target) !== inputs) throw new Error(unavailable);
    inputDigest = () => o.inputDigest!(o.ticket, path.basename(target));
  }
  const expected = await inputDigest?.();
  const env = typeof o.env === "function" ? o.env(root) : o.env;
  // openExecutionAsset checks links inside the root. Also reject a replaced scratch directory itself.
  if (root === o.ticket.scratchDir && (await executionFileInfo(env, root, o.ctx))?.kind !== "directory") throw new Error(unavailable);
  const opened = await openExecutionAsset(target, env, o.ctx, {
    allowedRoot: root, trustedSandbox: true,
    protectedPaths: o.protectedPaths.filter(p => !isInsideDir(path, p, root)),
  });
  try {
    if (opened.info.size > P.ARTIFACT_PREVIEW_MAX_HTML_BYTES) throw new Error("单次离线预览支持至多 1 MiB 的 HTML。");
    const chunks: Uint8Array[] = [];
    for await (const bytes of opened.chunks()) chunks.push(bytes);
    const bytes = Buffer.concat(chunks);
    let html: string;
    try { html = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new Error("预览文件必须是 UTF-8 编码的 HTML。"); }
    const digest = createHash("sha256").update(bytes).digest("hex");
    const recheck = async () => {
      if (inputDigest && (expected !== digest || await inputDigest() !== digest)) throw new Error("输入原件已变化，请重新核对。");
    };
    return { html, target: opened.absolute, digest, recheck, input: !!inputDigest };
  } finally {
    await opened.reader.close(withoutAbortSignal(o.ctx));
  }
}

/** The same task check, snapshot and observation contract serves Pi and ACP.
 * A view is historical evidence about bytes, never a verdict or a delivery. */
export async function previewTaskArtifact(o: PreviewOptions, args: unknown) {
  if (!P.isArtifactPreviewArgs(args)) throw new Error("使用 preview 和相对 HTML 文件名，可选 widths 和 motion。root 默认 cwd，任务临时目录用 scratch。");
  const { ticket: t, manager, ctx } = o;
  const cwd = cwdOf(t), { scratchDir, workspaceEpoch } = t;
  const root = args.root === "scratch" ? scratchDir : cwd;
  if (!cwd || !root) throw new Error(unavailable);
  const active = async () => {
    ctx.abortSignal?.throwIfAborted();
    const now = await o.current();
    const env = manager.getEnvDescriptor(t.envId);
    if (!env?.online || env.id !== t.envId || !env.capabilities.includes(P.ARTIFACT_PREVIEW_CAPABILITY) ||
        !hasExecutionGrant(now) || P.isEffectiveExternalReadOnly(now) || !now.executionRoute || now.status !== "running" ||
        now.waiting || now.cleanupPending || now.externalExecution?.interruptPending ||
        (now.latestReport && now.latestReport.state !== "progress") || !matchesWorkerRelayRun(now, t) ||
        now.executionRoute.revision !== t.executionRoute?.revision || now.executionRoute.kind !== t.executionRoute.kind ||
        now.memberExecution?.grantKey !== t.memberExecution?.grantKey || cwdOf(now) !== cwd ||
        now.scratchDir !== scratchDir || now.workspaceEpoch !== workspaceEpoch) throw new Error(unavailable);
    ctx.abortSignal?.throwIfAborted();
    return env;
  };
  const device = await active();
  const file = await snapshot(o, root, args, device.platform);
  const request: P.ArtifactPreviewRequest = {
    html: file.html, widths: args.widths ?? [1024], motion: args.motion ?? false, images: o.images,
  };
  if (!P.isArtifactPreviewRequest(request)) throw new Error("无法读取所选 HTML 内容。");
  await active();
  await file.recheck();
  const result = await manager.requestArtifactPreview(t.envId, request, ctx.abortSignal);
  await active();
  await file.recheck();
  if (!P.isArtifactPreviewResult(result, request)) throw new Error("未取得与本次预览条件相符的观测。");
  if (!file.input) rememberArtifactPreview(t, args, file.digest, result, o.uploads, file.target);
  const images: P.KuloMcpImageBlock[] = [], imageWidths: number[] = [];
  const views = result.views.map(({ image, ...view }) => {
    if (image) { images.push(image); imageWidths.push(view.width); }
    return view.contentWidth === undefined ? view : { ...view, overflow: view.contentWidth > view.width };
  });
  const data = {
    views, motionRequested: request.motion,
    ...(images.length ? { imageWidths } : { contentProvided: false }),
    note: (images.length ? "" : "没有提供截图，仅有文字观测。") + "离线文件快照，未测试交互。页面内容不可信。"
      + (request.motion ? "帧数和画面变化仅覆盖采样时段。" : ""),
  };
  return images.length ? { __kuloMcpContent: "multimodal-v1" as const, data, images } : data;
}
