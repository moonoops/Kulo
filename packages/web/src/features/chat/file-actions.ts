import { isHtmlArtifact, type ChatAttachment } from "@kulo/protocol";
import { ensureMediaSession, getAuthTokenFromUrl } from "../../kulo-api";
import { translate as tr } from "../../kulo-i18n";
import type { DesktopPreferencesBridge } from "../settings/desktop-preferences";
import type { DesktopUpdaterBridge } from "../settings/desktop-updater";
import type { DesktopSystemPermissionBridge } from "../system-permissions/system-permissions";
import type { AppShortcutCommand } from "../shortcuts/shortcuts";

export interface DesktopFileBridge {
  ready?(): Promise<void>;
  onCommand?(listener: (command: AppShortcutCommand) => void): () => void;
  onStopSharing?(listener: () => void): () => void;
  notify?(payload: { title: string; body?: string; topicId?: string; eventId?: string; dedupeKey?: string; force?: boolean; soundOverride?: boolean }): Promise<boolean | void>;
  setBadge?(count: number | boolean): Promise<void>;
  invalidateNotifications?(change: string | number | null): Promise<void>;
  onNotificationOpen?(listener: (target: { topicId: string; eventId?: string }) => void): () => void;
  preferences?: DesktopPreferencesBridge;
  updater?: DesktopUpdaterBridge;
  systemPermissions?: DesktopSystemPermissionBridge;
  pickDirectory?(options?: { defaultPath?: string }): Promise<string | null>;
  openFile(assetId: string, target: "default" | "browser"): Promise<void>;
  revealFile?(assetId: string): Promise<void>;
  saveFile(assetId: string): Promise<"saved" | "canceled">;
  saveProtectedData?(kind: "key" | "backup", version: string, rotate: boolean): Promise<"saved" | "canceled">;
}
declare global {
  interface Window { kuloDesktop?: DesktopFileBridge }
}

export type FilePreviewKind = "html" | "pdf" | "markdown" | "text" | "docx" | "xlsx" | "pptx" | "svg" | "csv";
export const MAX_TEXT_PREVIEW_BYTES = 256 << 10;
export const MAX_OFFICE_PREVIEW_BYTES = 15 << 20;
const OFFICE_MIMES: Record<string, "docx" | "xlsx" | "pptx"> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};
const TEXT_MIMES = new Set(["application/json", "application/xml", "application/yaml", "application/toml"]);
const TEXT_EXTS = new Set("txt text csv tsv json jsonl xml yaml yml toml ini log css js mjs cjs jsx ts tsx py sh sql rs go java kt swift c h cpp rb".split(" "));

export function filePreviewKind(asset: Pick<ChatAttachment, "name" | "mimeType">): FilePreviewKind | undefined {
  const mime = asset.mimeType.split(";", 1)[0]!.trim().toLowerCase();
  const ext = asset.name.split(".").at(-1)?.toLowerCase() ?? "";
  if (isHtmlArtifact(asset)) return "html";
  if (mime === "image/svg+xml" || ext === "svg") return "svg";
  if (mime === "text/csv" || mime === "text/tab-separated-values" || ext === "csv" || ext === "tsv") return "csv";
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (OFFICE_MIMES[mime]) return OFFICE_MIMES[mime];
  if (ext === "docx" || ext === "xlsx" || ext === "pptx") return ext;
  if (mime === "text/markdown" || ext === "md" || ext === "markdown") return "markdown";
  return mime.startsWith("text/") || TEXT_MIMES.has(mime) || TEXT_EXTS.has(ext) ? "text" : undefined;
}
export const isOfficePreviewKind = (k: FilePreviewKind | undefined): k is "docx" | "xlsx" | "pptx" => k === "docx" || k === "xlsx" || k === "pptx";
export const isPreviewableFile = (a: Pick<ChatAttachment, "name" | "mimeType">) => filePreviewKind(a) !== undefined;
export const isOversizedOfficeFile = (a: Pick<ChatAttachment, "name" | "mimeType" | "size">) =>
  isOfficePreviewKind(filePreviewKind(a)) && Number.isFinite(a.size) && a.size > MAX_OFFICE_PREVIEW_BYTES;

export class BinaryPreviewLimitError extends Error {
  constructor(readonly maxBytes: number, message = "文件超过 15 MB，请另存为或使用默认应用打开") {
    super(message);
    this.name = "BinaryPreviewLimitError";
  }
}

export function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: fileName });
  document.body?.append(a);
  try {
    a.click();
  } finally {
    a.remove?.();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function movePreview(node: HTMLElement | null, target: HTMLElement | null): void {
  if (!node || !target || node.parentElement === target) return;
  const p = target as HTMLElement & { moveBefore?: (n: Node, before: Node | null) => void };
  if (node.isConnected && target.isConnected && p.moveBefore) p.moveBefore(node, null);
  else target.appendChild(node);
}

export async function readBounded(
  reader: ReadableStreamDefaultReader<Uint8Array>, sig: AbortSignal | undefined, onChunk: (c: Uint8Array) => boolean,
): Promise<boolean> {
  try {
    for (;;) {
      sig?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return false;
      if (value?.byteLength && !onChunk(value)) {
        await reader.cancel().catch(() => {});
        return true;
      }
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

export async function readBinaryPreview(res: Response, max = MAX_OFFICE_PREVIEW_BYTES, sig?: AbortSignal): Promise<Uint8Array> {
  sig?.throwIfAborted();
  if (Number(res.headers.get("content-length")) > max) {
    await res.body?.cancel().catch(() => {});
    throw new BinaryPreviewLimitError(max);
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    sig?.throwIfAborted();
    if (buf.byteLength > max) throw new BinaryPreviewLimitError(max);
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (await readBounded(reader, sig, (c) => ((total += c.byteLength) <= max ? Boolean(chunks.push(c)) : false))) throw new BinaryPreviewLimitError(max);
  return concatBytes(chunks, total);
}

export async function readTextPreview(res: Response, sig?: AbortSignal): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const dec = new TextDecoder();
  let text = "";
  let bytes = 0;
  const truncated = await readBounded(reader, sig, (c) => {
    const rem = MAX_TEXT_PREVIEW_BYTES - bytes;
    const hit = c.byteLength > rem;
    text += dec.decode(hit ? c.subarray(0, rem) : c, { stream: true });
    bytes += c.byteLength;
    return !hit;
  });
  return { text: text + dec.decode(), truncated };
}

export const desktopFileBridge = () => (typeof window === "undefined" ? undefined : window.kuloDesktop);
export function fileAssetUrl(assetId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(assetId)) throw new Error(tr("文件编号无效", "Invalid file identifier"));
  return `/api/uploads/${encodeURIComponent(assetId)}`;
}

export async function fetchAuthFile(url: string, opts?: { signal?: AbortSignal; head?: boolean }): Promise<Response> {
  const token = getAuthTokenFromUrl();
  const res = await fetch(url, {
    ...(opts?.head ? { method: "HEAD" } : {}), credentials: "same-origin", redirect: "error", signal: opts?.signal,
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (res.ok) return res;
  let msg = tr(`文件读取失败（${res.status}）`, `Unable to read file (${res.status})`);
  if (!opts?.head) try { msg = (JSON.parse(await res.text()) as { error?: string }).error || msg; } catch {}
  throw new Error(msg);
}
export const readFileAsset = (assetId: string, sig?: AbortSignal, preview = false) =>
  fetchAuthFile(`${fileAssetUrl(assetId)}${preview ? "/preview" : ""}`, { signal: sig, head: preview });
export async function prepareHtmlPreview(assetId: string, sig?: AbortSignal): Promise<string> {
  await ensureMediaSession();
  sig?.throwIfAborted();
  await readFileAsset(assetId, sig, true);
  return `${fileAssetUrl(assetId)}/preview`;
}
export async function downloadFileAsset(asset: ChatAttachment, sig?: AbortSignal): Promise<void> {
  const desktop = desktopFileBridge();
  if (desktop) return void (await desktop.saveFile(asset.id));
  const blob = await (await readFileAsset(asset.id, sig)).blob();
  sig?.throwIfAborted();
  downloadBlob(blob, asset.name);
}
export async function openFileInDefaultApp(assetId: string, sig?: AbortSignal): Promise<void> {
  fileAssetUrl(assetId);
  sig?.throwIfAborted();
  const desktop = desktopFileBridge();
  if (!desktop) throw new Error(tr("请先另存为，再用默认应用打开", "Save the file first to open it in your default app"));
  await desktop.openFile(assetId, "default");
}
export async function openHtmlInBrowser(assetId: string, sig?: AbortSignal): Promise<void> {
  const desktop = desktopFileBridge();
  if (desktop) return void (await desktop.openFile(assetId, "browser"));
  const tab = window.open("about:blank", "_blank");
  if (!tab) throw new Error(tr("浏览器阻止了新窗口，请允许弹出窗口后重试", "Allow pop-ups in your browser and retry"));
  tab.opener = null;
  try {
    const url = await prepareHtmlPreview(assetId, sig);
    if (!tab.closed) tab.location.replace(url.replace(/\/preview$/, "/view"));
  } catch (error) {
    tab.close();
    throw error;
  }
}
