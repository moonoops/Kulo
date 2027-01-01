import { createContext, memo, useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import { Link, Tooltip } from "@heroui/react";
import type { WebSource } from "@kulo/protocol";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough/parseOnly";
import remarkGfm from "remark-gfm";
import { AssetImage, FileMessage, safeContentUrl, type PreviewableImage } from "./features/chat/asset-preview";
import { indexMessageSources, remarkSourceCitations, safeSourceUrl, shouldRenderCitationPill, type IndexedWebSource } from "./features/chat/citation-sources";
import { MemorySourceCitation } from "./features/chat/memory-source";
import { inlineMarkdown, markdownMode } from "./features/chat/markdown-document";
import { CodeBlock } from "./features/chat/code-block";
import { streamingProse } from "./features/chat/streaming-prose";
import { translate as tr, useI18n } from "./kulo-i18n";
import "./features/chat/chat-content.css";

export { CodeBlock } from "./features/chat/code-block";

const CitationHighlightContext = createContext<{ highlightedSourceUrl?: string; onHighlightSource?: (url?: string) => void }>({});

export const markdownUrlTransform = (url: string, key: string): string =>
  key === "src" ? safeContentUrl(url) ?? "" : /^mailto:/i.test(url) || url.startsWith("#") ? defaultUrlTransform(url) : safeContentUrl(url) ?? "";

function hastText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const e = node as { type?: string; value?: unknown; children?: unknown[] };
  return e.type === "text" && typeof e.value === "string" ? e.value : Array.isArray(e.children) ? e.children.map(hastText).join("") : "";
}

function SourceCitationLink({ citation, asPill, children }: { citation: IndexedWebSource; asPill: boolean; children: ReactNode }) {
  const { highlightedSourceUrl, onHighlightSource } = useContext(CitationHighlightContext);
  const hover = {
    onHoverChange: (h: boolean) => onHighlightSource?.(h ? citation.url : undefined),
    onFocus: () => onHighlightSource?.(citation.url),
    onBlur: () => onHighlightSource?.(undefined),
  };
  return (
    <Tooltip delay={180} closeDelay={120}>
      {asPill ? (
        <Link href={citation.url} target="_blank" rel="noopener noreferrer" className="kulo-chat-citation" data-highlighted={highlightedSourceUrl === citation.url || undefined} aria-label={tr(`来源 ${citation.index}：${citation.title}（${citation.domain}）`, `Source ${citation.index}: ${citation.title} (${citation.domain})`)} {...hover}>
          <span className="kulo-chat-citation-label">{citation.siteLabel}</span>
          {citation.showIndex && <span className="kulo-chat-citation-index">{citation.index}</span>}
        </Link>
      ) : <Link href={citation.url} target="_blank" rel="noopener noreferrer" className="kulo-chat-prose-link" {...hover}>{children}</Link>}
      <Tooltip.Content placement="top" className="kulo-chat-citation-tooltip">
        <span className="kulo-chat-citation-tooltip-domain">[{citation.index}] {citation.domain}</span>
        <span className="kulo-chat-citation-tooltip-title">{citation.title}</span>
        {citation.snippet && <span className="kulo-chat-citation-tooltip-snippet">{citation.snippet}</span>}
      </Tooltip.Content>
    </Tooltip>
  );
}

const REF_OR_FOOTNOTE_RE = /^\s*\[[^\]]+\]:|\[\^/m;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const LIST_LINE_RE = /^[ \t]*(?:[-+*]|\d+[.)])(?:[ \t]|$)/;
const LIST_OR_INDENT_RE = /^(?:[ \t]+|[-+*](?:[ \t]|$)|\d+(?:[.)](?:[ \t]|$)|$))/;

export function splitStreamingMarkdownBlocks(text: string): string[] | null {
  if ((!text.includes("\n\n") && !text.includes("\r\n\r\n")) || REF_OR_FOOTNOTE_RE.test(text)) return null;
  const lines = text.split("\n");
  const blocks: string[] = [];
  let blockStart = 0;
  let hasContent = false;
  let isList = false;
  let splitAt = -1;
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, "");
    if (fenceChar) {
      const close = FENCE_CLOSE_RE.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (/^[ \t]*$/.test(line)) {
      if (hasContent && splitAt < 0) splitAt = i;
      continue;
    }
    if (splitAt >= 0) {
      if (!(/^[ \t]+/.test(line) || (isList && LIST_OR_INDENT_RE.test(line)))) {
        blocks.push(lines.slice(blockStart, splitAt).join("\n"));
        blockStart = i;
        hasContent = false;
        isList = false;
      }
      splitAt = -1;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open && (open[1]![0] === "~" || !(open[2] ?? "").includes("`"))) {
      fenceChar = open[1]![0]!;
      fenceLen = open[1]!.length;
    }
    if (!hasContent) {
      hasContent = true;
      isList = LIST_LINE_RE.test(line);
    } else if (LIST_LINE_RE.test(line)) isList = true;
  }
  if (!blocks.length) return null;
  blocks.push(lines.slice(blockStart).join("\n"));
  return blocks;
}

const BASE_PLUGINS = [remarkGfm, remarkCjkFriendly, remarkCjkFriendlyGfmStrikethrough];
const MemoChunk = memo(({ text, remarkPlugins, components }: {
  text: string; remarkPlugins: ComponentProps<typeof Markdown>["remarkPlugins"]; components: Components;
}) => <Markdown skipHtml remarkPlugins={remarkPlugins} urlTransform={markdownUrlTransform} components={components}>{text}</Markdown>);

export const KuloMarkdown = memo(function KuloMarkdown({ text, sources, highlightedSourceUrl, onHighlightSource, onPreviewImage, documentBlocks = false, streaming = false, animateStream = false }: {
  text: string; documentBlocks?: boolean; sources?: readonly WebSource[]; highlightedSourceUrl?: string;
  onHighlightSource?: (url?: string) => void; onPreviewImage?: (image: PreviewableImage) => void; streaming?: boolean; animateStream?: boolean;
}) {
  const { language } = useI18n();
  const sourceMap = useMemo(() => new Map(indexMessageSources(sources).map((i) => [i.url, i] as const)), [sources]);
  const highlightCtx = useMemo(() => ({ highlightedSourceUrl, onHighlightSource }), [highlightedSourceUrl, onHighlightSource]);
  const remarkPlugins = useMemo(() => (sourceMap.size ? [...BASE_PLUGINS, remarkSourceCitations(sourceMap)] : BASE_PLUGINS), [sourceMap]);
  const components: Components = useMemo(() => ({
    ...(animateStream && streamingProse),
    pre: ({ node, children }) => {
      const code = node?.children.find((c) => c.type === "element" && c.tagName === "code");
      if (!code || code.type !== "element") return <pre>{children}</pre>;
      const lang = (Array.isArray(code.properties.className) ? code.properties.className : []).map(String).find((n) => n.startsWith("language-"))?.slice(9);
      const value = code.children.map((c) => (c.type === "text" ? c.value : "")).join("").replace(/\n$/, "");
      const mode = documentBlocks && markdownMode(lang);
      return mode ? <FileMessage asset={inlineMarkdown(value, mode)} markdownOptions={{ sources, onHighlightSource, onPreviewImage }} />
        : <CodeBlock code={value} language={lang} />;
    },
    code: ({ children }) => <code className="kulo-chat-inline-code">{children}</code>,
    a: ({ href, children, node, ...rest }) => {
      if (!href) return <span>{children}</span>;
      const source = /^#kulo-source-([0-9a-f]{40})$/.exec(href)?.[1];
      if (source) return <MemorySourceCitation key={source} source={source} />;
      if (href.startsWith("#kulo-source-")) return <span>{children}</span>;
      const normalized = safeSourceUrl(href);
      const citation = normalized ? sourceMap.get(normalized) : undefined;
      if (citation) {
        const props = (node?.properties ?? {}) as Record<string, unknown>;
        const kind = String((rest as Record<string, unknown>)["data-kulo-citation"] ?? props.dataKuloCitation ?? props["data-kulo-citation"] ?? "") || undefined;
        return <SourceCitationLink citation={citation} asPill={shouldRenderCitationPill({ source: citation, linkText: hastText(node), citationKind: kind })}>{children}</SourceCitationLink>;
      }
      return <Link href={href} target={href.startsWith("#") ? undefined : "_blank"} rel="noopener noreferrer" className="kulo-chat-prose-link">{children}</Link>;
    },
    img: ({ src, alt }) => (typeof src === "string" && src ? <AssetImage image={{ src, name: alt || tr("图片", "Image") }} onPreviewImage={onPreviewImage} /> : <span className="kulo-chat-meta">{alt || tr("图片无法显示", "Image unavailable")}</span>),
    table: ({ children }) => <div className="kulo-chat-table-scroll" tabIndex={0} role="region" aria-label={tr("表格", "Table")}><table className="kulo-chat-table">{children}</table></div>,
    blockquote: ({ children, node }) => {
      const content = node?.children.flatMap((c) => (c.type === "element" ? c.children : [c])).map((c) => (c.type === "text" ? c.value : "")).join("") ?? "";
      return <blockquote className={/🧠/.test(content) ? "kulo-chat-memory-callout" : undefined}>{children}</blockquote>;
    },
    input: ({ checked }) => <span className="kulo-chat-task-mark" role="img" aria-label={checked ? tr("已完成", "Complete") : tr("未完成", "Incomplete")}>{checked ? "☑" : "☐"}</span>,
  }), [onPreviewImage, language, sourceMap, animateStream, documentBlocks, sources, onHighlightSource]);

  const blocks = useMemo(() => (streaming ? (splitStreamingMarkdownBlocks(text) ?? [text]) : null), [streaming, text]);
  if (!text) return null;
  return (
    <CitationHighlightContext.Provider value={highlightCtx}>
      <div className="kulo-chat-markdown">
        {blocks
          ? blocks.map((block, i) => <MemoChunk key={i} text={block} remarkPlugins={remarkPlugins} components={components} />)
          : <Markdown skipHtml remarkPlugins={remarkPlugins} urlTransform={markdownUrlTransform} components={components}>{text}</Markdown>}
      </div>
    </CitationHighlightContext.Provider>
  );
});
