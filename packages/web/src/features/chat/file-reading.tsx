import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import { translate as tr } from "../../kulo-i18n";
import { useAbortableResource } from "../../lib/async-hooks";
import { prepareHtmlPreview, readFileAsset, type FilePreviewKind } from "./file-actions";
import { PreviewFeedback } from "./office-preview-shell";

export function useFileReading(mount: HTMLElement | null, kind: FilePreviewKind | undefined, inline: boolean) {
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const [htmlHeight, setHtmlHeight] = useState<number>();
  const flowing = kind === "html" || kind === "markdown" || kind === "text" || kind === "docx";
  useLayoutEffect(() => {
    if (!mount || !inline || !flowing) return;
    const measure = () => {
      const child = mount.firstElementChild;
      const height = kind === "html" ? htmlHeight : child?.getBoundingClientRect().height;
      if (!child || !height || child.hasAttribute("data-paged") || child.classList.contains("kulo-artifact-feedback")) {
        setOverflow(false);
        return;
      }
      const limit = Math.min(window.innerHeight * .6, 560);
      mount.style.setProperty("--kulo-reading-limit", limit + "px");
      mount.style.setProperty("--kulo-reading-height", Math.ceil(height) + "px");
      setOverflow(height > limit + 1);
    };
    const sizes = new ResizeObserver(measure);
    const bind = () => {
      sizes.disconnect();
      if (mount.firstElementChild) sizes.observe(mount.firstElementChild);
      measure();
    };
    const children = new MutationObserver(bind);
    children.observe(mount, { childList: true });
    window.addEventListener("resize", measure);
    bind();
    return () => {
      window.removeEventListener("resize", measure);
      children.disconnect();
      sizes.disconnect();
    };
  }, [mount, inline, flowing, kind, htmlHeight]);
  return { expanded: expanded && overflow, overflow, toggle: () => setExpanded((v) => !v), setHtmlHeight };
}

// Untrusted sandbox messages can adjust only this frame's bounded height.
export function previewDocumentHeight(event: MessageEvent, frame: HTMLIFrameElement | null) {
  if (!frame?.contentWindow || event.source !== frame.contentWindow || event.origin !== "null") return;
  const data = event.data;
  if (data?.type !== "kulo:artifact-height" || !Number.isSafeInteger(data.height) || data.height < 0) return;
  return Math.max(40, Math.min(4096, data.height));
}

export function HtmlPreview({ asset, dark, zoom, onHeight }: {
  asset: ChatAttachment; dark: boolean; zoom: number; onHeight: (height: number) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  const res = useAbortableResource((signal) => prepareHtmlPreview(asset.id, signal), [asset.id],
    { keepPreviousOnReload: false, fallbackError: tr("预览加载失败", "Failed to load preview") });
  useLayoutEffect(() => {
    const receive = (event: MessageEvent) => {
      const height = previewDocumentHeight(event, frame.current);
      if (height !== undefined) onHeight(height);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [onHeight]);
  const update = () => frame.current?.contentWindow?.postMessage({ type: "kulo:artifact-view", dark, zoom }, "*");
  useEffect(() => { if (loaded) update(); }, [dark, zoom, loaded]);
  if (res.error) return <PreviewFeedback error={res.error} onRetry={() => { setLoaded(false); void res.reload(); }} />;
  return (
    <>
      {res.data && <iframe
        ref={frame} className="kulo-artifact-frame" title={tr(`预览：${asset.name}`, `Preview: ${asset.name}`)}
        sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" src={res.data}
        onLoad={() => setLoaded(true)} onError={() => res.setError(tr("预览加载失败", "Failed to load preview"))}
      />}
      {!loaded && <PreviewFeedback />}
    </>
  );
}

// SVG remains an image resource. Never inject its markup into the conversation.
export function SvgPreview({ asset }: { asset: ChatAttachment }) {
  const [src, setSrc] = useState<string>();
  const { data, error, setError, reload } = useAbortableResource(
    async signal => (await readFileAsset(asset.id, signal)).blob(), [asset.id],
    { keepPreviousOnReload: false, fallbackError: tr("图片无法显示", "Image unavailable") },
  );
  useEffect(() => {
    if (!data) return;
    const url = URL.createObjectURL(data.slice(0, data.size, "image/svg+xml"));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [data]);
  if (error) return <PreviewFeedback error={error} onRetry={() => { setSrc(undefined); void reload(); }} />;
  if (!src) return <PreviewFeedback />;
  return <img className="kulo-artifact-svg" src={src} alt={asset.name} draggable={false}
    onError={() => setError(tr("图片无法显示", "Image unavailable"))} />;
}
