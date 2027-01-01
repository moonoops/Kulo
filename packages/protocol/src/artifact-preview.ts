import { z } from "zod";
import { isKuloMcpImageBlock, type KuloMcpImageBlock } from "./external-agents.js";

/** The model names a draft. Only Hub can turn it into a snapshot for the device. */
export const ARTIFACT_PREVIEW_CAPABILITY = "artifact-preview-v1" as const;
export const ARTIFACT_PREVIEW_ROOTS = ["cwd", "scratch"] as const;
export const ARTIFACT_PREVIEW_DESCRIPTION =
  "Offline preview of a relative .html/.htm file in cwd (default) or task scratch. Distinct px widths. motion samples frames.";
export const ARTIFACT_PREVIEW_MAX_HTML_BYTES = 1024 * 1024;
export const ARTIFACT_PREVIEW_MAX_REQUEST = 6 * ARTIFACT_PREVIEW_MAX_HTML_BYTES + 1024;
export const ARTIFACT_PREVIEW_MAX_IMAGE_DATA = 2 * 1024 * 1024;
export const ARTIFACT_PREVIEW_MAX_RESULT = ARTIFACT_PREVIEW_MAX_IMAGE_DATA + 8192;

const width = z.number().int().min(240).max(1920);
const widths = z.array(width).min(1).max(3).refine(a => new Set(a).size === a.length);
const path = z.string().min(1).max(4096).refine(s =>
  !/^[\\/]|[:\x00-\x1f\x7f]/.test(s) && !s.split(/[\\/]/).includes("..") && /\.html?$/i.test(s));
const args = z.strictObject({
  action: z.literal("preview"), path, root: z.enum(ARTIFACT_PREVIEW_ROOTS).optional(), widths: widths.optional(), motion: z.boolean().optional(),
});
export type ArtifactPreviewArgs = z.infer<typeof args>;
export const isArtifactPreviewArgs = (v: unknown): v is ArtifactPreviewArgs => args.safeParse(v).success;

const request = z.strictObject({
  html: z.string().min(1).max(ARTIFACT_PREVIEW_MAX_HTML_BYTES)
    .refine(s => new TextEncoder().encode(s).length <= ARTIFACT_PREVIEW_MAX_HTML_BYTES),
  widths, motion: z.boolean(), images: z.boolean(),
});
export type ArtifactPreviewRequest = z.infer<typeof request>;
export const isArtifactPreviewRequest = (v: unknown): v is ArtifactPreviewRequest => request.safeParse(v).success;

const count = z.number().int().nonnegative().max(0x7fffffff);
const view = z.strictObject({
  width, height: z.number().int().positive().max(4096),
  contentWidth: count.optional(), frames: count.optional(), elapsedMs: z.number().min(0).max(60000).optional(),
  changed: z.boolean().optional(), pausedAnimations: count.optional(),
  pageErrors: count, blocked: count, missing: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
  image: z.strictObject({ type: z.literal("image"), mimeType: z.literal("image/jpeg"),
    data: z.string().min(1).max(ARTIFACT_PREVIEW_MAX_IMAGE_DATA) }).optional(),
});
const result = z.strictObject({ version: z.literal(1), views: z.array(view).min(1).max(3) });
export type ArtifactPreviewView = Omit<z.infer<typeof view>, "image"> & { image?: KuloMcpImageBlock };
export interface ArtifactPreviewResult { version: 1; views: ArtifactPreviewView[] }

export function isArtifactPreviewResult(value: unknown, req: ArtifactPreviewRequest): value is ArtifactPreviewResult {
  const r = result.safeParse(value);
  if (!r.success || r.data.views.length !== req.widths.length) return false;
  let total = 0;
  return r.data.views.every((v, i) => {
    if (v.width !== req.widths[i] || (!v.missing && v.contentWidth === undefined)) return false;
    if (!req.motion && (v.frames !== undefined || v.elapsedMs !== undefined || v.changed !== undefined)) return false;
    if (v.changed !== undefined && ((v.frames ?? 0) < 2 || !v.elapsedMs)) return false;
    if (!v.image) return !req.images || !!v.missing;
    total += v.image.data.length;
    return req.images && total <= ARTIFACT_PREVIEW_MAX_IMAGE_DATA && isKuloMcpImageBlock(v.image);
  });
}
