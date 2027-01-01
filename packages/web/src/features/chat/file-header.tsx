import { Button, Popover, Tooltip } from "@heroui/react";
import { isHtmlArtifact } from "@kulo/protocol";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { KuloIcon } from "../../kulo-icon";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { useKeyedAction } from "../../lib/async-hooks";
import { desktopFileBridge, downloadBlob, downloadFileAsset, openFileInDefaultApp, openHtmlInBrowser, readFileAsset } from "./file-actions";
import type { PreviewFile } from "./markdown-document";
import { FileIcon } from "./file-icon";
import "./file-header.css";

export const formatAssetSize = (b?: number) =>
  b === undefined || !Number.isFinite(b) || b < 0 ? "" : b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;

export function FileName({ name }: { name: string }) {
  // Keep the extension visible when the stem runs out of space.
  const suffix = /(?:\.tar)?\.[\p{L}\p{N}]{1,12}$/iu.exec(name);
  return (
    <bdi className="kulo-file-name kulo-item-title" title={name}>
      <span className="kulo-chat-truncate">{suffix?.index ? name.slice(0, suffix.index) : name}</span>
      {suffix && suffix.index > 0 && <span className="kulo-file-extension">{suffix[0]}</span>}
    </bdi>
  );
}

type PreviewControls = {
  markdown?: { source: boolean; toggle: () => void; text?: string; truncated?: boolean };
  dark?: boolean; onPaperChange?: () => void;
  zoom?: number; onZoom?: (next: number) => void;
};

function ZoomMenu({ name, zoom, onZoom, paper, extras }: {
  name: string; zoom: number; onZoom: (value: number) => void; paper?: ReactNode; extras?: ReactNode;
}) {
  const label = extras ? tr(`更多文件操作：${name}`, `More file actions: ${name}`) : tr(`缩放：${name}`, `Zoom: ${name}`);
  return (
    <Popover>
      <Button size="sm" variant="ghost" isIconOnly aria-label={label}>
        <KuloIcon name={extras ? "more" : "zoom-in"} size={18} />
      </Button>
      <Popover.Content placement="bottom end">
        <Popover.Dialog aria-label={label} className="flex flex-col items-center gap-1">
          <div className="flex items-center gap-1">
            <Button size="sm" variant="ghost" isIconOnly aria-label={tr("缩小", "Zoom out")} isDisabled={zoom <= 0.5} onPress={() => onZoom(zoom - 0.25)}>−</Button>
            <Button size="sm" variant="ghost" aria-label={tr("恢复原始比例", "Reset zoom")} className="tabular-nums" onPress={() => onZoom(1)}>{Math.round(zoom * 100)}%</Button>
            <Button size="sm" variant="ghost" isIconOnly aria-label={tr("放大", "Zoom in")} isDisabled={zoom >= 3} onPress={() => onZoom(zoom + 0.25)}>+</Button>
            {paper}
          </div>
          {extras && <div className="flex flex-wrap items-center gap-1">{extras}</div>}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

export function FileActions({ asset, markdown, dark, onPaperChange, zoom, onZoom, saveOnly, narrow }: PreviewControls & { asset: PreviewFile; saveOnly?: boolean; narrow?: boolean }) {
  useI18n();
  const desktop = asset.id === undefined ? undefined : desktopFileBridge();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const ctrl = useRef<AbortController | null>(null);
  const { busy, error, run } = useKeyedAction(tr("文件操作失败，请重试", "File action failed. Please retry"));
  useEffect(() => () => ctrl.current?.abort(), [asset.id]);
  const act = (op: "save" | "open" | "reveal") => void run(op, async () => {
    const { signal } = ctrl.current = new AbortController();
    if (asset.id === undefined) {
      if (op === "save") downloadBlob(new Blob([asset.text], { type: "text/markdown;charset=utf-8" }), asset.name);
      return;
    }
    if (op === "save") await downloadFileAsset(asset, signal);
    else if (op === "reveal") await desktop?.revealFile?.(asset.id);
    else if (desktop) await openFileInDefaultApp(asset.id, signal);
    else await openHtmlInBrowser(asset.id, signal);
  });
  const label = (action: string) => tr(`${action}：${asset.name}`, `${action}: ${asset.name}`);
  const paper = dark ? tr("切换到浅色底", "Use light background") : tr("切换到深色底", "Use dark background");
  const open = desktop ? tr("在默认应用打开", "Open in default app") : tr("在浏览器打开", "Open in browser");
  const reveal = tr("在 Finder 中显示", "Show in Finder");
  const save = tr("另存为", "Save as");
  const mode = markdown?.source ? tr("查看预览", "Show preview") : tr("查看原文", "Show source");
  const copy = copied ? tr("已复制", "Copied") : tr("复制原文", "Copy source");
  const copyText = () => void run("copy", async () => {
    if (markdown?.text === undefined) return;
    let text = markdown.text;
    if (markdown.truncated && asset.id !== undefined) {
      const { signal } = ctrl.current = new AbortController();
      text = await (await readFileAsset(asset.id, signal)).text();
      signal.throwIfAborted();
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      throw new Error(markdown.truncated
        ? tr("复制失败，请另存为后查看全文", "Copy failed. Save the file to read the full text.")
        : tr("复制失败，请切换到原文手动复制", "Copy failed. Open the source to copy manually."));
    }
  }, { onSuccess: () => setCopied(true) });
  const paperButton = onPaperChange && (
    <Tooltip delay={400}>
      <Button size="sm" variant="ghost" isIconOnly aria-label={label(paper)} onPress={onPaperChange}>
        <KuloIcon name={dark ? "sun" : "moon"} size={18} />
      </Button>
      <Tooltip.Content>{paper}</Tooltip.Content>
    </Tooltip>
  );
  const folded = narrow && !!markdown && !!onZoom && zoom !== undefined;
  const actions = (
    <>
      {(!narrow || folded) && paperButton}
      {!saveOnly && (desktop || isHtmlArtifact(asset)) && (
        <Tooltip delay={400}>
          <Button size="sm" variant="ghost" isIconOnly aria-label={label(open)} isPending={busy === "open"} isDisabled={!!busy} onPress={() => act("open")}>
            <KuloIcon name="open-file" size={18} />
          </Button>
          <Tooltip.Content>{open}</Tooltip.Content>
        </Tooltip>
      )}
      {!saveOnly && desktop?.revealFile && (
        <Tooltip delay={400}>
          <Button size="sm" variant="ghost" isIconOnly aria-label={label(reveal)} isPending={busy === "reveal"} isDisabled={!!busy} onPress={() => act("reveal")}>
            <KuloIcon name="folder" size={18} />
          </Button>
          <Tooltip.Content>{reveal}</Tooltip.Content>
        </Tooltip>
      )}
      <Tooltip delay={400}>
        <Button size="sm" variant="ghost" isIconOnly={!saveOnly} aria-label={label(save)} isPending={busy === "save"} isDisabled={!!busy} onPress={() => act("save")}>
          <KuloIcon name="save-as" size={18} />{saveOnly && save}
        </Button>
        <Tooltip.Content>{save}</Tooltip.Content>
      </Tooltip>
    </>
  );
  return (
    <>
      <div className="kulo-artifact-actions">
        {markdown && <>
          <Tooltip delay={400}>
            <Button size="sm" variant="ghost" isIconOnly aria-label={label(mode)} onPress={markdown.toggle}>
              <KuloIcon name={markdown.source ? "document" : "code"} size={18} />
            </Button>
            <Tooltip.Content>{mode}</Tooltip.Content>
          </Tooltip>
          <Tooltip delay={400}>
            <Button size="sm" variant="ghost" isIconOnly aria-label={label(copy)} isPending={busy === "copy"} isDisabled={!!busy || markdown.text === undefined} onPress={copyText}>
              <KuloIcon name={copied ? "check" : "copy"} size={18} />
            </Button>
            <Tooltip.Content>{copy}</Tooltip.Content>
          </Tooltip>
        </>}
        {onZoom && zoom !== undefined && (
          <ZoomMenu name={asset.name} zoom={zoom} onZoom={onZoom} paper={narrow && !folded && paperButton} extras={folded && actions} />
        )}
        {!folded && actions}
      </div>
      {error && <p className="kulo-artifact-error m-0 break-words px-3 py-1 text-sm text-danger" role="alert">{error}</p>}
    </>
  );
}

export function FileHeader({ asset, localPreview, onPreview, compact, triggerRef, ...controls }: PreviewControls & {
  asset: PreviewFile; localPreview?: boolean; onPreview?: () => void; compact?: boolean; triggerRef?: Ref<HTMLButtonElement>;
}) {
  useI18n();
  const header = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const hasZoom = controls.onZoom !== undefined;
  const isMarkdown = !!controls.markdown;
  useLayoutEffect(() => {
    const el = header.current;
    if (!el || !hasZoom || (!isMarkdown && !desktopFileBridge()?.revealFile)) return;
    const measure = () => setNarrow(el.clientWidth > 0 && el.clientWidth < (isMarkdown ? 480 : 360));
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [hasZoom, isMarkdown]);
  const title = <><FileIcon file={asset} size={22} /><FileName name={asset.name} /></>;
  const preview = compact ? tr("预览文件", "Preview file") : tr("放大预览", "Expand preview");
  return (
    <div ref={header} className="kulo-artifact-header">
      <div className="kulo-file-identity">
        {onPreview ? (
          <Button ref={triggerRef} variant="ghost" size="sm" className="kulo-file-inspect"
            aria-label={tr(`${preview}：${asset.name}`, `${preview}: ${asset.name}`)} onPress={onPreview}>
            {title}
          </Button>
        ) : title}
        <span className="kulo-item-description kulo-file-size">{formatAssetSize(asset.size)}</span>
      </div>
      {!localPreview && <FileActions asset={asset} narrow={hasZoom && narrow} {...controls} />}
    </div>
  );
}
