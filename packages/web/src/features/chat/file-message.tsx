import { isHtmlArtifact, type ChatAttachment } from "@kulo/protocol";
import { Button, Card, Dropdown, Label, Modal } from "@heroui/react";
import { createPortal } from "react-dom";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { KuloMarkdown } from "../../kulo-markdown";
import { useAbortableResource } from "../../lib/async-hooks";
import { formatAssetSize, type PreviewableImage } from "./asset-preview";
import { CodeBlock } from "./code-block";
import {
  desktopFileBridge, downloadFileAsset, filePreviewKind, isOversizedOfficeFile, openFileInDefaultApp,
  openHtmlInBrowser, prepareHtmlPreview, readFileAsset, readTextPreview, type FilePreviewKind,
} from "./file-actions";
import { ModalFooterComposer, usePreviewCommandContext, type ModalFooterComposerTarget } from "./modal-footer-composer";
import { PreviewFeedback } from "./office-preview-shell";
import "./file-message.css";

export { isPreviewableFile } from "./file-actions";

const LAZY: Partial<Record<FilePreviewKind, ComponentType<{ asset: ChatAttachment; onPreviewImage?: (i: PreviewableImage) => void }>>> = {
  pdf: lazy(() => import("./pdf-preview")),
  xlsx: lazy(() => import("./xlsx-preview")),
  pptx: lazy(() => import("./pptx-preview")),
  docx: lazy(() => import("./docx-preview")),
};

function TextPreview({ asset, markdown }: { asset: ChatAttachment; markdown: boolean }) {
  const { data, error, reload } = useAbortableResource(
    async (sig) => readTextPreview(await readFileAsset(asset.id, sig), sig),
    [asset.id],
    { keepPreviousOnReload: false, fallbackError: tr("预览加载失败", "Failed to load preview") },
  );
  if (error) return <PreviewFeedback error={error} onRetry={() => void reload()} />;
  if (!data) return <PreviewFeedback />;
  return (
    <div className="kulo-artifact-text bg-surface p-4">
      {markdown ? <KuloMarkdown text={data.text} /> : <pre className="m-0 whitespace-pre-wrap break-words text-sm">{data.text || tr("空文件", "Empty file")}</pre>}
      {data.truncated && <p className="kulo-item-description">{tr("仅预览前 256 KB，下载或用默认应用查看完整内容。", "Previewing the first 256 KB. Download or open the original for the complete file.")}</p>}
    </div>
  );
}

function movePreview(node: HTMLElement | null, target: HTMLElement | null): void {
  if (!node || !target || node.parentElement === target) return;
  const p = target as HTMLElement & { moveBefore?: (n: Node, before: Node | null) => void };
  if (node.isConnected && target.isConnected && p.moveBefore) p.moveBefore(node, null);
  else target.appendChild(node);
}

export function FileMessage({
  asset, defaultExpanded = true, compact = false, onPreviewImage,
  topicId, conversationId, connected, getUnavailableReason, onSendToTopic,
}: {
  asset: ChatAttachment; defaultExpanded?: boolean; compact?: boolean;
  onPreviewImage?: (image: PreviewableImage) => void;
  topicId?: string; conversationId?: number; connected?: boolean;
  getUnavailableReason?: (target: ModalFooterComposerTarget) => string | undefined;
  onSendToTopic?: (target: ModalFooterComposerTarget, text: string) => Promise<void> | void;
}) {
  useI18n();
  const ctx = usePreviewCommandContext();
  const [effTopicId, effConvId, effConnected] = [topicId ?? ctx?.topicId, conversationId ?? ctx?.conversationId, connected ?? ctx?.connected ?? true];
  const [effGetUnavailable, effOnSend] = [getUnavailableReason ?? ctx?.getUnavailableReason, onSendToTopic ?? ctx?.onSendToTopic];
  const [html, kind, oversized, desktop] = [isHtmlArtifact(asset), filePreviewKind(asset), isOversizedOfficeFile(asset), desktopFileBridge()];
  const previewable = kind !== undefined && !oversized;
  const [ui, setUi] = useState(() => ({ expanded: defaultExpanded, large: false, composing: false, source: false, reading: false, near: false, target: null as ModalFooterComposerTarget | null }));
  const [iframe, setIframe] = useState({ key: 0, loaded: false });
  const [action, setAction] = useState<{ pending?: "open" | "browser" | "download"; error: string }>({ error: "" });
  const [inlineStage, setInlineStage] = useState<HTMLDivElement | null>(null);
  const [largeStage, setLargeStage] = useState<HTMLDivElement | null>(null);
  const [mount] = useState(() => (typeof document === "undefined" ? null : document.createElement("div")));
  const refs = useRef<{ action?: AbortController; expand: HTMLButtonElement | null; compact: HTMLButtonElement | null; source: HTMLButtonElement | null; root: HTMLDivElement | null; opened: boolean; touched: boolean }>({ expand: null, compact: null, source: null, root: null, opened: false, touched: false });
  const isCompact = compact && !ui.expanded;
  if ((ui.expanded || ui.large) && ui.near) refs.current.opened = true;

  const lbl = (zh: string, en: string) => tr(`${zh}：${asset.name}`, `${en}: ${asset.name}`);
  const touch = (patch: Partial<typeof ui> | ((u: typeof ui) => Partial<typeof ui>)) => {
    refs.current.touched = true;
    setUi((u) => ({ ...u, near: true, ...(typeof patch === "function" ? patch(u) : patch) }));
  };
  const htmlRes = useAbortableResource(
    async (sig) => {
      setIframe((s) => ({ ...s, loaded: false }));
      return prepareHtmlPreview(asset.id, sig);
    },
    [asset.id],
    { enabled: html && refs.current.opened, keepPreviousOnReload: false, fallbackError: tr("预览加载失败", "Failed to load preview") },
  );
  const sourceRes = useAbortableResource(
    async (sig) => (await readFileAsset(asset.id, sig)).text(),
    [asset.id],
    { enabled: ui.source, fallbackError: tr("源码读取失败", "Unable to read source") },
  );

  useEffect(() => () => refs.current.action?.abort(), []);
  useEffect(() => {
    if (defaultExpanded && !refs.current.touched && !refs.current.opened) setUi((u) => ({ ...u, expanded: true }));
  }, [defaultExpanded]);
  useEffect(() => {
    if (!previewable || ui.near || !ui.expanded || !refs.current.root) return;
    if (typeof IntersectionObserver === "undefined") return setUi((u) => ({ ...u, near: true }));
    const obs = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting)) return;
      setUi((u) => ({ ...u, near: true }));
      obs.disconnect();
    }, { rootMargin: "400px" });
    obs.observe(refs.current.root);
    return () => obs.disconnect();
  }, [previewable, ui.near, ui.expanded]);
  useEffect(() => {
    const reveal = (e: Event) => {
      if ((e as CustomEvent<{ assetId?: string }>).detail?.assetId === asset.id) touch({ expanded: true });
    };
    window.addEventListener("kulo:reveal-file", reveal);
    return () => window.removeEventListener("kulo:reveal-file", reveal);
  }, [asset.id]);
  useLayoutEffect(() => {
    if (mount) {
      mount.className = "kulo-artifact-live-preview scrollbar";
      mount.dataset.kind = kind;
      mount.dataset.reading = ui.reading ? "expanded" : "preview";
    }
    movePreview(mount, ui.large ? largeStage : inlineStage);
  }, [mount, ui.large, inlineStage, largeStage, kind, ui.reading]);

  const openLarge = (expandInline: boolean) => touch({
    ...(expandInline ? { expanded: true } : {}), large: true, composing: false,
    target: effTopicId && effOnSend ? { targetKind: "file", topicId: effTopicId, ...(effConvId !== undefined ? { conversationId: effConvId } : {}), fileLabel: asset.name } : null,
  });
  const closeLarge = () => {
    movePreview(mount, inlineStage);
    setUi((u) => ({ ...u, large: false, composing: false, target: null }));
    requestAnimationFrame(() => (isCompact ? refs.current.compact : refs.current.expand)?.focus({ preventScroll: true }));
  };
  const run = async (op: "open" | "browser" | "download") => {
    if (refs.current.action) return;
    const ctrl = new AbortController();
    refs.current.action = ctrl;
    setAction({ pending: op, error: "" });
    try {
      if (op === "download") await downloadFileAsset(asset, ctrl.signal);
      else if (op === "browser" || (!desktop && html)) await openHtmlInBrowser(asset.id, ctrl.signal);
      else await openFileInDefaultApp(asset.id, ctrl.signal);
    } catch (e) {
      if (!ctrl.signal.aborted) setAction({ error: e instanceof Error ? e.message : tr("文件操作失败，请重试", "File action failed. Please retry") });
    } finally {
      if (!ctrl.signal.aborted) {
        setAction((a) => ({ ...a, pending: undefined }));
        refs.current.action = undefined;
      }
    }
  };

  const ext = html ? "HTML" : (asset.name.includes(".") ? asset.name.split(".").at(-1)?.toUpperCase() : undefined);
  const icon = <KuloIcon name={html ? "code" : "document"} size={20} />;
  const thumb = <span className="grid size-10 flex-none place-items-center rounded-[10px] border border-[var(--kulo-card-edge)] bg-surface-tertiary text-muted" aria-hidden="true">{icon}</span>;
  const detail = (
    <span className="flex min-w-20 flex-1 flex-col">
      <span className="kulo-item-title kulo-chat-truncate" title={asset.name}>{asset.name}</span>
      <span className="kulo-item-description">{[ext, formatAssetSize(asset.size)].filter(Boolean).join(" · ")}</span>
    </span>
  );
  const busy = Boolean(action.pending);
  const openBtn = (html || desktop) && (
    <Button size="sm" variant="secondary" isDisabled={busy} isPending={action.pending === "open"} aria-label={desktop ? lbl("在默认应用打开", "Open in default app") : lbl("在浏览器打开", "Open in browser")} onPress={() => void run("open")}>
      {desktop ? tr("默认应用打开", "Open in default app") : tr("浏览器打开", "Open in browser")}
    </Button>
  );
  const dlBtn = (
    <Button size="sm" variant="secondary" isDisabled={busy} isPending={action.pending === "download"} aria-label={lbl("下载文件", "Download file")} onPress={() => void run("download")}>
      {tr("下载", "Download")}
    </Button>
  );
  const errEl = action.error && <p className="kulo-artifact-error m-0 break-words px-4 py-2 text-sm text-danger" role="alert">{action.error}</p>;
  const menuItems = [
    isCompact && desktop && { id: "open", label: tr("默认应用打开", "Open in default app"), disabled: busy },
    { id: "download", label: tr("下载文件", "Download file"), disabled: busy },
    html && { id: "source", label: tr("查看源码", "View source"), disabled: false },
    html && (desktop || isCompact) && { id: "browser", label: tr("在浏览器打开", "Open in browser"), disabled: busy },
    { id: "collapse", label: ui.expanded ? tr("收起预览", "Collapse preview") : tr("展开预览", "Show preview"), disabled: false },
  ].filter((i): i is { id: string; label: string; disabled: boolean } => Boolean(i));
  const menu = previewable && (
    <Dropdown>
      <Button ref={(el) => { refs.current.source = el; }} size="sm" variant="ghost" isIconOnly aria-label={lbl("文件选项", "File options")}><KuloIcon name="more" size={16} /></Button>
      <Dropdown.Popover>
        <Dropdown.Menu aria-label={tr("文件选项", "File options")} onAction={(k) => (k === "source" ? setUi((u) => ({ ...u, source: true })) : k === "collapse" ? touch((u) => ({ expanded: !u.expanded })) : void run(k as "open" | "browser" | "download"))}>
          {menuItems.map((i) => <Dropdown.Item key={i.id} id={i.id} isDisabled={i.disabled} textValue={i.label}><Label>{i.label}</Label></Dropdown.Item>)}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
  const LazyPreview = kind ? LAZY[kind] : undefined;
  const modal = (o: { open: boolean; size: "cover" | "lg"; closeLabel: string; onClose: () => void; body: ReactNode; footer?: ReactNode; lockEsc?: boolean; cls?: [string, string] }) => (
    <Modal.Backdrop isOpen={o.open} isKeyboardDismissDisabled={o.lockEsc} onOpenChange={(next) => { if (!next) o.onClose(); }}>
      <Modal.Container size={o.size} scroll="inside">
        <Modal.Dialog className={o.cls?.[0]}>
          <Modal.Header><Modal.Heading>{asset.name}</Modal.Heading><Modal.CloseTrigger aria-label={o.closeLabel} /></Modal.Header>
          <Modal.Body className={o.cls?.[1]}>{o.body}</Modal.Body>
          {o.footer}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );

  return (
    <>
      <Card ref={(el) => { refs.current.root = el; }} variant="secondary" className="kulo-chat-artifact" data-asset-id={asset.id} data-kind={kind ?? "file"} data-compact={isCompact || undefined}>
        {isCompact ? (
          <div className="kulo-artifact-compact-row flex min-w-0 flex-wrap items-center gap-2 p-2">
            {previewable
              ? <Button ref={(el) => { refs.current.compact = el; }} variant="ghost" className="kulo-artifact-compact-trigger flex h-auto min-w-0 flex-1 items-center justify-start gap-3 p-1 text-start" aria-label={lbl("预览文件", "Preview file")} onPress={() => openLarge(false)}>{thumb}{detail}</Button>
              : <div className="flex min-w-[140px] flex-1 items-center gap-3 p-1">{thumb}{detail}</div>}
            <div className="kulo-artifact-actions flex flex-wrap items-center gap-2">{previewable ? menu : <>{openBtn}{dlBtn}</>}</div>
          </div>
        ) : (
          <Card.Header className="kulo-artifact-header flex min-w-0 flex-wrap items-center gap-2 px-4 py-3">
            {icon}{detail}
            <div className="kulo-artifact-actions flex flex-wrap items-center gap-2">
              {previewable && <Button ref={(el) => { refs.current.expand = el; }} size="sm" variant="ghost" aria-label={lbl("放大预览", "Expand preview")} onPress={() => openLarge(true)}>{tr("放大", "Expand")}</Button>}
              {openBtn}{(!previewable || (!desktop && !html)) && dlBtn}{menu}
            </div>
          </Card.Header>
        )}
        {!ui.large && errEl}
        {previewable && <div className="kulo-artifact-inline-stage" ref={setInlineStage} hidden={!ui.expanded || ui.large} />}
        {previewable && !ui.large && !isCompact && (
          <Card.Footer className="kulo-artifact-collapsed justify-center border-t border-separator px-4 py-2">
            {ui.expanded ? (
              <Button variant="ghost" size="sm" aria-expanded={ui.reading} aria-label={ui.reading ? lbl("收起阅读", "Collapse reading") : lbl("展开阅读", "Expand reading")} onPress={() => touch((u) => ({ reading: !u.reading }))}>
                <KuloIcon name={ui.reading ? "minimize" : "chevron-down"} size={16} />
                {ui.reading ? tr("收起阅读", "Collapse reading") : tr("展开阅读", "Expand reading")}
              </Button>
            ) : (
              <Button variant="ghost" size="sm" aria-label={lbl("展开预览", "Show preview")} onPress={() => touch({ expanded: true })}>{tr("展开预览", "Show preview")}</Button>
            )}
          </Card.Footer>
        )}
        {!previewable && (!isCompact || oversized) && (
          <p className="kulo-artifact-unsupported kulo-item-description m-0 px-4 pb-3">
            {oversized ? tr("文件超过 15 MB，请下载或使用默认应用打开", "File exceeds 15 MB. Download or open in default app.") : tr("此文件暂不支持内嵌预览", "Inline preview is unavailable for this file")}
          </p>
        )}
      </Card>
      {mount && previewable && createPortal(
        !refs.current.opened ? <PreviewFeedback />
          : LazyPreview ? <Suspense fallback={<PreviewFeedback />}><LazyPreview key={asset.id} asset={asset} onPreviewImage={onPreviewImage} /></Suspense>
          : kind !== "html" ? <TextPreview key={asset.id} asset={asset} markdown={kind === "markdown"} />
          : htmlRes.error ? (
            <PreviewFeedback error={htmlRes.error} onRetry={() => {
              setIframe((s) => ({ ...s, key: s.key + 1 }));
              void htmlRes.reload();
            }} />
          ) : (
            <>
              {!iframe.loaded && <PreviewFeedback />}
              {htmlRes.data && (
                <iframe
                  key={iframe.key} className="kulo-artifact-frame" title={lbl("预览", "Preview")}
                  sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" src={htmlRes.data}
                  onLoad={() => setIframe((s) => ({ ...s, loaded: true }))} onError={() => htmlRes.setError(tr("预览加载失败", "Failed to load preview"))}
                />
              )}
            </>
          ),
        mount,
      )}
      {modal({
        open: ui.large, size: "cover", closeLabel: tr("关闭文件预览", "Close file preview"), onClose: closeLarge,
        lockEsc: ui.composing, cls: ["flex h-full min-h-0 flex-col", "flex min-h-0 flex-1"],
        body: <div className="kulo-artifact-large-stage" ref={setLargeStage} />,
        footer: (
          <Modal.Footer className="flex flex-wrap items-end justify-between gap-2">
            {ui.target && effOnSend && <ModalFooterComposer target={ui.target} connected={effConnected} unavailableReason={effGetUnavailable?.(ui.target)} onExpandChange={(c) => setUi((u) => ({ ...u, composing: c }))} onSendToTopic={effOnSend} />}
            {errEl}
            <div className="kulo-artifact-actions ms-auto flex flex-wrap items-center gap-2">{openBtn}{dlBtn}</div>
          </Modal.Footer>
        ),
      })}
      {modal({
        open: ui.source, size: "lg", closeLabel: tr("关闭源码", "Close source"),
        onClose: () => {
          setUi((u) => ({ ...u, source: false }));
          requestAnimationFrame(() => refs.current.source?.focus({ preventScroll: true }));
        },
        body: sourceRes.error ? <PreviewFeedback error={sourceRes.error} onRetry={() => void sourceRes.reload()} />
          : sourceRes.data === null ? <PreviewFeedback loadingText={tr("正在读取源码", "Loading source")} />
          : <CodeBlock code={sourceRes.data} language="html" fileName={asset.name} />,
      })}
    </>
  );
}
