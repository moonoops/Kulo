import { translate as tr, useI18n } from "../../kulo-i18n";
import { Button, Modal } from "@heroui/react";
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { HighlighterCore, LanguageRegistration, ThemedToken } from "shiki/core";
import { KuloIcon } from "../../kulo-icon";
import { useMessageReply } from "./message-actions";
import { useContentResize } from "./use-content-motion";
import "./chat-content.css";

function fencedCodeExcerpt(code: string, language?: string): string {
  const longestRun = (code.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const lang = language?.trim().toLowerCase() ?? "";
  return `${fence}${lang}\n${code}\n${fence}`;
}

function countLines(text: string): number {
  let count = 1;
  let index = -1;
  while ((index = text.indexOf("\n", index + 1)) !== -1) count++;
  return count;
}

type LangLoader = () => Promise<{ default: LanguageRegistration[] }>;

const SHIKI_LANG_LOADERS: Record<string, LangLoader> = {
  javascript: () => import("shiki/langs/javascript.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  less: () => import("shiki/langs/less.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  dart: () => import("shiki/langs/dart.mjs"),
  zig: () => import("shiki/langs/zig.mjs"),
  scala: () => import("shiki/langs/scala.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  r: () => import("shiki/langs/r.mjs"),
  "objective-c": () => import("shiki/langs/objective-c.mjs"),
  perl: () => import("shiki/langs/perl.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  nginx: () => import("shiki/langs/nginx.mjs"),
  make: () => import("shiki/langs/make.mjs"),
  cmake: () => import("shiki/langs/cmake.mjs"),
  hcl: () => import("shiki/langs/hcl.mjs"),
  proto: () => import("shiki/langs/proto.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  mdx: () => import("shiki/langs/mdx.mjs"),
  latex: () => import("shiki/langs/latex.mjs"),
  csv: () => import("shiki/langs/csv.mjs"),
  mermaid: () => import("shiki/langs/mermaid.mjs"),
  regexp: () => import("shiki/langs/regexp.mjs"),
  http: () => import("shiki/langs/http.mjs"),
};

const SHIKI_LANG_ALIASES: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript",
  ts: "typescript", mts: "typescript", cts: "typescript",
  py: "python", rs: "rust", rb: "ruby", kt: "kotlin",
  sh: "bash", shell: "bash", zsh: "bash", shellscript: "bash",
  ps1: "powershell", yml: "yaml", md: "markdown",
  dockerfile: "docker", makefile: "make",
  "c++": "cpp", cc: "cpp", cxx: "cpp", h: "c", hpp: "cpp",
  cs: "csharp", "c#": "csharp", objc: "objective-c",
  tex: "latex", patch: "diff", gql: "graphql",
  protobuf: "proto", regex: "regexp", tf: "hcl", terraform: "hcl",
  svg: "xml", json5: "jsonc", jsonl: "json",
};

const HIGHLIGHT_CACHE_LIMIT = 128;
const highlighted = new Map<string, Promise<ThemedToken[][] | null>>();
let highlighterPromise: Promise<HighlighterCore> | undefined;
const loadedLangs = new Map<string, Promise<void>>();

function resolveShikiLanguage(language: string): string | undefined {
  const canonical = SHIKI_LANG_ALIASES[language] ?? language;
  return Object.hasOwn(SHIKI_LANG_LOADERS, canonical) ? canonical : undefined;
}

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("shiki/themes/github-light.mjs"),
      import("shiki/themes/github-dark.mjs"),
    ]).then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark]) =>
      createHighlighterCore({
        themes: [light.default, dark.default],
        langs: [],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      }),
    );
    highlighterPromise.catch(() => {
      highlighterPromise = undefined;
      loadedLangs.clear();
    });
  }
  return highlighterPromise;
}

function ensureLanguage(highlighter: HighlighterCore, lang: string): Promise<void> {
  const pending = loadedLangs.get(lang);
  if (pending) return pending;
  const loader = SHIKI_LANG_LOADERS[lang]!;
  const loading = loader().then((mod) => highlighter.loadLanguage(mod.default));
  loadedLangs.set(lang, loading);
  loading.catch(() => { loadedLangs.delete(lang); });
  return loading;
}

function highlight(code: string, language: string): Promise<ThemedToken[][] | null> {
  const resolved = resolveShikiLanguage(language);
  if (!resolved || code.length > 100_000) return Promise.resolve(null);
  const key = `${resolved}\u0000${code}`;
  const cached = highlighted.get(key);
  if (cached) {
    highlighted.delete(key);
    highlighted.set(key, cached);
    return cached;
  }
  const result = (async () => {
    const highlighter = await getHighlighter();
    await ensureLanguage(highlighter, resolved);
    const output = highlighter.codeToTokens(code, {
      lang: resolved,
      themes: { light: "github-light", dark: "github-dark" },
    });
    return output.tokens;
  })();
  highlighted.set(key, result);
  if (highlighted.size > HIGHLIGHT_CACHE_LIMIT) highlighted.delete(highlighted.keys().next().value!);
  result.catch(() => { highlighted.delete(key); });
  return result;
}

const extensions: Record<string, string> = {
  javascript: "js", typescript: "ts", python: "py", shell: "sh", bash: "sh", jsx: "jsx", tsx: "tsx",
  json: "json", css: "css", html: "html", markdown: "md", yaml: "yml", rust: "rs", go: "go", java: "java",
};

export function codeFileName(language?: string, fileName?: string): string {
  if (fileName) return fileName.replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 180) || "code.txt";
  return `code.${extensions[language ?? ""] ?? (/^[a-z0-9]{1,8}$/i.test(language ?? "") ? language : "txt")}`;
}

function CodeText({ code, tokens }: { code: string; tokens: ThemedToken[][] | null }) {
  useI18n();
  if (!tokens) return <code>{code}</code>;
  return <code>{tokens.map((line, lineIndex) => <span className="kulo-chat-code-line" key={lineIndex}>
    {line.map((token, index) => <span key={index} className="kulo-chat-code-token" style={{
      "--code-token-light": token.color ?? token.htmlStyle?.color,
      "--code-token-dark": token.htmlStyle?.["--shiki-dark"] ?? token.color,
      fontStyle: token.fontStyle && (token.fontStyle & 1) ? "italic" : undefined,
      fontWeight: token.fontStyle && (token.fontStyle & 2) ? "bold" : undefined,
      textDecoration: token.fontStyle && (token.fontStyle & 4) ? "underline" : undefined,
    } as CSSProperties}>{token.content}</span>)}
    {lineIndex < tokens.length - 1 ? "\n" : null}
  </span>)}</code>;
}

export const CodeBlock = memo(function CodeBlock({ code, language, fileName }: { code: string; language?: string; fileName?: string }) {
  useI18n();
  const quoteExcerpt = useMessageReply();
  const [tokens, setTokens] = useState<ThemedToken[][] | null>(null);
  const [highlightFailed, setHighlightFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [wrap, setWrap] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pre = useRef<HTMLPreElement>(null);
  const fullPre = useRef<HTMLPreElement>(null);
  const prepareResize = useContentResize(pre, `${wrap}:${expanded}`);
  const normalizedLanguage = language?.trim().toLowerCase() ?? "";
  const lineCount = useMemo(() => countLines(code), [code]);
  const long = lineCount > 18;
  useEffect(() => {
    let alive = true;
    setTokens(null); setHighlightFailed(false);
    // Plain text updates immediately while streamed code waits briefly for a stable boundary.
    const timer = setTimeout(() => {
      highlight(code, normalizedLanguage).then((next) => { if (alive) setTokens(next); }, () => { if (alive) setHighlightFailed(true); });
    }, 180);
    return () => { alive = false; clearTimeout(timer); };
  }, [code, normalizedLanguage, attempt]);
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current); }, []);
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(code);
      setCopyState("copied");
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopyState("idle"), 1800);
    } catch {
      setCopyState("failed");
      const selectedPre = isOpen ? fullPre.current : pre.current;
      if (selectedPre) {
        const range = document.createRange(); range.selectNodeContents(selectedPre);
        const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
        selectedPre.focus();
      }
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = codeFileName(normalizedLanguage, fileName);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const source = <CodeText code={code} tokens={tokens} />;
  const changeOpen = (open: boolean) => { setIsOpen(open); if (!open) setCopyState((state) => state === "failed" ? "idle" : state); };
  return <section className="kulo-chat-code" aria-label={fileName ? tr(`代码：${fileName}`, `Code: ${fileName}`) : tr(`${normalizedLanguage || "纯文本"}代码`, `${normalizedLanguage || "Plain text"} code`)}>
    <div className="kulo-chat-code-toolbar">
      <span className="kulo-chat-code-language kulo-chat-truncate">{fileName ?? (normalizedLanguage || tr("纯文本", "Plain text"))}</span>
      <div className="kulo-chat-actions">
        <Button size="sm" variant="ghost" aria-label={wrap ? tr("关闭代码自动折行", "Disable code wrapping") : tr("开启代码自动折行", "Enable code wrapping")} aria-pressed={wrap} onPress={() => { prepareResize(); setWrap((value) => !value); }}>{tr("折行", "Wrap")}</Button>
        <Button size="sm" variant="ghost" onPress={() => setIsOpen(true)}>{tr("放大", "Expand")}</Button>
        <Button size="sm" variant="ghost" onPress={() => { void copy(); }}><KuloIcon name={copyState === "copied" ? "check" : "copy"} size={14} />{copyState === "copied" ? tr("已复制", "Copied") : tr("复制", "Copy")}</Button>
        {quoteExcerpt && <Button size="sm" variant="ghost" aria-label={tr("引用此代码块", "Quote code block")} onPress={() => quoteExcerpt(fencedCodeExcerpt(code, normalizedLanguage))}>{tr("引用", "Quote")}</Button>}
        <Button size="sm" variant="ghost" onPress={download}>{tr("下载", "Download")}</Button>
      </div>
    </div>
    <div className="kulo-chat-code-body" data-collapsed={long && !expanded || undefined}>
      <pre ref={pre} tabIndex={0} className="kulo-chat-code-pre" data-wrap={wrap || undefined} data-collapsed={long && !expanded || undefined}>{source}</pre>
    </div>
    {(long || copyState === "failed" || highlightFailed) && <div className="kulo-chat-code-footer">
      {long && <Button size="sm" variant="ghost" onPress={() => { prepareResize(); setExpanded((value) => !value); }} aria-expanded={expanded}>{expanded ? tr("收起", "Collapse") : tr(`展开 ${lineCount} 行`, `Show ${lineCount} lines`)}</Button>}
      {copyState === "failed" && <span role="status" className="kulo-chat-meta">{tr("复制失败，代码已选中，可手动复制", "Copy failed. The code is selected for manual copying.")}</span>}
      {highlightFailed && <Button size="sm" variant="ghost" onPress={() => setAttempt((value) => value + 1)}>{tr("重试高亮", "Retry highlighting")}</Button>}
    </div>}
    <Modal.Backdrop isOpen={isOpen} onOpenChange={changeOpen}><Modal.Container size="lg" className="kulo-chat-code-modal"><Modal.Dialog className="kulo-chat-code-dialog" aria-label={tr("完整代码", "Full code")}>
        <Modal.Header><Modal.Heading>{fileName ?? (normalizedLanguage || tr("代码", "Code"))}</Modal.Heading><Modal.CloseTrigger aria-label={tr("关闭完整代码", "Close full code")} /></Modal.Header>
        <Modal.Body><pre ref={fullPre} tabIndex={0} className="kulo-chat-code-pre kulo-chat-code-pre-full" data-wrap={wrap || undefined}>{source}</pre></Modal.Body>
        <Modal.Footer>{copyState === "failed" && <span role="status" className="kulo-chat-meta">{tr("复制失败，代码已选中，可手动复制", "Copy failed. The code is selected for manual copying.")}</span>}<Button variant="secondary" size="sm" onPress={() => { void copy(); }}>{copyState === "copied" ? tr("已复制", "Copied") : tr("复制代码", "Copy code")}</Button><Button variant="primary" size="sm" onPress={() => changeOpen(false)}>{tr("完成", "Done")}</Button></Modal.Footer>
      </Modal.Dialog></Modal.Container></Modal.Backdrop>
  </section>;
});
