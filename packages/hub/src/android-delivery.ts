import { createHash } from "node:crypto";
import fs from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import type {
  AndroidAction, AndroidResult, ChatAttachment, MediaJobSource, StagedWorkspaceDiffSummary, TicketRecord, WebSource, WorkerReportRecord,
} from "@kulo/protocol";
import { cloneJson } from "./core/json-store.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import type { KuloDurableState } from "./state.js";
import type { KuloUploadStore } from "./uploads.js";

interface AndroidToolScope {
  ticketId: string; conversationId: number; runEpoch: number; deviceIds: readonly string[]; readOnly: boolean; assertActive(): Promise<void>;
}
interface StagedAndroidAssetSummary { id: string; name: string; mimeType: string }
interface AndroidResolvedAssets { images: ImageContent[]; stagedAssets: StagedAndroidAssetSummary[] }

const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface ResolveAndroidToolAssetsDeps {
  uploads: KuloUploadStore;
  snapshotState: () => Promise<Readonly<KuloDurableState> | undefined>;
  stageWorkerArtifact: (
    asset: ChatAttachment,
    source: { conversationId: number; topicId: string; ticketId: string; runEpoch: number; envId: string },
    callId: string,
  ) => Promise<void>;
}

export async function resolveAndroidToolAssets(
  deps: ResolveAndroidToolAssetsDeps,
  scope: AndroidToolScope & { deviceId: string; supportsImages: boolean; stageForUser?: boolean },
  result: AndroidResult,
): Promise<AndroidResolvedAssets> {
  const images: ImageContent[] = [], stagedAssets: StagedAndroidAssetSummary[] = [];
  if (!isRecord(result.data)) return { images, stagedAssets };
  const data = result.data;
  const assets = [...(data.attachment ? [data.attachment] : []), ...(Array.isArray(data.attachments) ? data.attachments : [])];
  if (assets.length > 8) throw new Error("手机返回的资源数量过多。");
  await scope.assertActive();
  const ticket = (await deps.snapshotState())?.tickets[scope.ticketId];
  if (!ticket || ticket.runEpoch !== scope.runEpoch) throw new Error("手机资源所属任务已失效。");
  for (const a of assets) {
    if (!isRecord(a) || typeof a.id !== "string") throw new Error("手机资源引用无效。");
    const loaded = deps.uploads.getUpload(a.id);
    if (!loaded || loaded.record.ownerId !== scope.deviceId) throw new Error("手机资源不属于本次操作的目标设备。");
    for (const cid of new Set([scope.conversationId, ticket.workerConversationId])) {
      deps.uploads.bindAttachments([a.id], `conversation:${cid}`, loaded.record.ownerId);
    }
    deps.uploads.bindAttachments([a.id], `ticket:${ticket.id}`, loaded.record.ownerId);
    if (scope.stageForUser === true || data.ephemeralObservation !== true) {
      const att = deps.uploads.toChatAttachment(loaded.record);
      await deps.stageWorkerArtifact(att, {
        conversationId: scope.conversationId, topicId: ticket.originTopicId ?? "root",
        ticketId: ticket.id, runEpoch: ticket.runEpoch, envId: scope.deviceId,
      }, `android-result:${a.id}`);
      if (scope.stageForUser === true) stagedAssets.push({ id: att.id, name: att.name, mimeType: att.mimeType });
    }
    if (loaded.record.kind === "image" && scope.supportsImages) {
      if (!ALLOWED_MIMES.has(loaded.record.mimeType)) throw new Error("手机图片格式不受支持。");
      images.push({ type: "image", mimeType: loaded.record.mimeType, data: fs.readFileSync(loaded.filePath).toString("base64") });
    }
  }
  await scope.assertActive();
  return { images, stagedAssets };
}

export interface ResolveAndroidInputDeps {
  uploads: KuloUploadStore;
  mediaSource: (conversationId: number) => Promise<MediaJobSource>;
  validateMediaInput: (assetId: string, src: MediaJobSource) => Promise<void>;
}

/** Validates and resolves authorized audio attachment references for Android audio transcription. */
export async function resolveValidatedAndroidInput(
  deps: ResolveAndroidInputDeps,
  scope: { ticketId?: string; conversationId: number; runEpoch?: number; deviceId: string; assertActive(): Promise<void> },
  action: AndroidAction,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (action !== "audio_transcribe" || (args.audioRef === undefined && args.filePath === undefined)) return args;
  if (args.captureId !== undefined) throw new Error("文件转写和实时录音引用不能同时提供。");
  const ids = new Set<string>();
  const addRef = (v: unknown) => {
    if (typeof v !== "string") throw new Error("音频附件引用无效。");
    const id = v.startsWith("kulo-asset:") ? v.slice(11) : v.startsWith("/api/uploads/") ? v.slice(13) : v;
    if (!/^att_[a-z0-9_]{6,48}$/.test(id)) throw new Error("只能使用当前任务的Hub音频附件，不能访问文件路径或外部URL。");
    ids.add(id);
  };
  const ref = asRecord(args.audioRef);
  for (const item of [ref, asRecord(ref?.asset)]) {
    if (!item) continue;
    ["id", "resourceId", "attachmentId", "uri", "url"].filter((k) => item[k] !== undefined).forEach((k) => addRef(item[k]));
  }
  if (args.filePath !== undefined) addRef(args.filePath);
  if (ids.size !== 1) throw new Error("需要一个明确且一致的音频附件引用。");
  const id = [...ids][0]!;
  await scope.assertActive();
  const src = await deps.mediaSource(scope.conversationId);
  if (scope.ticketId !== undefined && (src.ticketId !== scope.ticketId || src.runEpoch !== scope.runEpoch)) {
    throw new Error("音频附件所属任务已失效。");
  }
  await deps.validateMediaInput(id, src);
  const loaded = deps.uploads.getUpload(id);
  if (!loaded || loaded.record.kind !== "audio") throw new Error("只能转写当前任务有权访问的音频附件。");
  const rec = loaded.record, uri = `/api/uploads/${id}`;
  const sha256 = rec.sha256 ?? createHash("sha256").update(deps.uploads.readUploadBytes(loaded)).digest("hex");
  const { filePath: _p, audioRef: _r, ...rest } = args;
  await scope.assertActive();
  return { ...rest, audioRef: { id, resourceId: id, uri, url: uri, name: rec.name, mimeType: rec.mimeType, bytes: rec.size, size: rec.size, kind: rec.kind, sha256 } };
}

export interface InlineClaimEvaluation {
  canClaimInline: boolean; inlineTools: string[]; inlineResult?: TicketRecord["inlineResult"];
}

export function evaluateInlineClaim(input: {
  ticket: Readonly<TicketRecord>; report: Readonly<WorkerReportRecord>;
  stagedDiff?: StagedWorkspaceDiffSummary; workerArtifacts?: readonly ChatAttachment[]; sources: WebSource[];
}): InlineClaimEvaluation {
  const { ticket, report, stagedDiff, workerArtifacts, sources } = input;
  const smallDiff = !stagedDiff || (!stagedDiff.conflictFiles.length && !stagedDiff.sensitivePaths?.length && stagedDiff.unifiedPreview.length <= 6_000);
  const seen = new Set<string>(), combined = [...(report.attachments ?? []), ...(workerArtifacts ?? [])].filter((a) => !seen.has(a.id) && (seen.add(a.id), true));
  const inlineImgs = combined.length > 0 && ticket.executionDomain === "android" && !stagedDiff && combined.length <= 2 && combined.every((a) => a.kind === "image");
  if (report.state !== "ready" || !smallDiff || report.overflowAsset || report.readOnlyViolation || (combined.length > 0 && !inlineImgs)) {
    return { canClaimInline: false, inlineTools: [] };
  }
  return {
    canClaimInline: true,
    inlineTools: [
      ...(stagedDiff ? ["kulo_inspect_staged_diff", "kulo_apply_staged_changes"] : []),
      ...(ticket.boardId ? ["kulo_task_board"] : []),
      ...(inlineImgs ? ["kulo_publish_asset", "kulo_inspect_asset"] : []),
    ],
    inlineResult: compact({
      state: report.state, summary: report.summary, deliverable: report.deliverable ?? null,
      sources: sources.length ? sources : undefined, stagedDiff: stagedDiff ? cloneJson(stagedDiff) : undefined,
      stagedAssets: inlineImgs ? combined.map(({ id, name, mimeType }) => ({ id, name, mimeType })) : undefined,
    }),
  };
}
