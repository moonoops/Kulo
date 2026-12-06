import { memo, useEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { Button, Modal } from "@heroui/react";
import type { HighlighterCore, LanguageRegistration, ThemedToken } from "shiki/core";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { downloadBlob } from "./inline-diagram-export";
import { useMessageReply } from "./message-actions";
import { useContentResize } from "./use-content-motion";
import "./chat-content.css";

function fencedCodeExcerpt(code: string, lang?: string): string {
  const n = (code.match(/`+/g) ?? []).reduce((m, r) => Math.max(m, r.length), 0);
  const f = "`".repeat(Math.max(3, n + 1));
  return `${f}${lang?.trim().toLowerCase() ?? ""}\n${code}\n${f}`;
}

type LangLoader = () => Promise<{ default: LanguageRegistration[] }>;
const SHIKI_LANGS: Record<string, LangLoader> = {
  javascript: () => import("shiki/langs/javascript.mjs"), typescript: () => import("shiki/langs/typescript.mjs"), jsx: () => import("shiki/langs/jsx.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"), html: () => import("shiki/langs/html.mjs"), css: () => import("shiki/langs/css.mjs"),
  scss: () => import("shiki/langs/scss.mjs"), less: () => import("shiki/langs/less.mjs"), json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"), graphql: () => import("shiki/langs/graphql.mjs"), vue: () => import("shiki/langs/vue.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"), xml: () => import("shiki/langs/xml.mjs"), python: () => import("shiki/langs/python.mjs"),
  rust: () => import("shiki/langs/rust.mjs"), go: () => import("shiki/langs/go.mjs"), java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"), swift: () => import("shiki/langs/swift.mjs"), c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"), csharp: () => import("shiki/langs/csharp.mjs"), ruby: () => import("shiki/langs/ruby.mjs"),
  php: () => import("shiki/langs/php.mjs"), dart: () => import("shiki/langs/dart.mjs"), zig: () => import("shiki/langs/zig.mjs"),
  scala: () => import("shiki/langs/scala.mjs"), lua: () => import("shiki/langs/lua.mjs"), r: () => import("shiki/langs/r.mjs"),
  "objective-c": () => import("shiki/langs/objective-c.mjs"), perl: () => import("shiki/langs/perl.mjs"), bash: () => import("shiki/langs/bash.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"), docker: () => import("shiki/langs/docker.mjs"), yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"), ini: () => import("shiki/langs/ini.mjs"), sql: () => import("shiki/langs/sql.mjs"),
  nginx: () => import("shiki/langs/nginx.mjs"), make: () => import("shiki/langs/make.mjs"), cmake: () => import("shiki/langs/cmake.mjs"),
  hcl: () => import("shiki/langs/hcl.mjs"), proto: () => import("shiki/langs/proto.mjs"), diff: () => import("shiki/langs/diff.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"), mdx: () => import("shiki/langs/mdx.mjs"), latex: () => import("shiki/langs/latex.mjs"),
  csv: () => import("shiki/langs/csv.mjs"), mermaid: () => import("shiki/langs/mermaid.mjs"), regexp: () => import("shiki/langs/regexp.mjs"),
  http: () => import("shiki/langs/http.mjs"),
};
const SHIKI_ALIASES: Record<string, string> = Object.fromEntries(
  "js,mjs,cjs:javascript ts,mts,cts:typescript py:python rs:rust rb:ruby kt:kotlin sh,shell,zsh,shellscript:bash ps1:powershell yml:yaml md:markdown dockerfile:docker makefile:make c++,cc,cxx,hpp:cpp h:c cs,c#:csharp objc:objective-c tex:latex patch:diff gql:graphql protobuf:proto regex:regexp tf,terraform:hcl svg:xml json5:jsonc jsonl:json"
    .split(" ").flatMap((g) => g.split(":")[0]!.split(",").map((k) => [k, g.split(":")[1]!])),
);
const EXTS: Record<string, string> = { javascript: "js", typescript: "ts", python: "py", shell: "sh", bash: "sh", markdown: "md", yaml: "yml", rust: "rs" };

const cache = new Map<string, Promise<ThemedToken[][] | null>>();
const loaded = new Map<string, Promise<void>>();
let hlPromise: Promise<HighlighterCore> | undefined;

function getHighlighter(): Promise<HighlighterCore> {
  if (!hlPromise) {
    hlPromise = Promise.all([
      import("shiki/core"), import("shiki/engine/javascript"), import("shiki/themes/github-light.mjs"), import("shiki/themes/github-dark.mjs"),
    ]).then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark]) =>
      createHighlighterCore({ themes: [light.default, dark.default], langs: [], engine: createJavaScriptRegexEngine({ forgiving: true }) }),
    );
    hlPromise.catch(() => {
      hlPromise = undefined;
      loaded.clear();
    });
  }
  return hlPromise;
}

function highlight(code: string, language: string): Promise<ThemedToken[][] | null> {
  const lang = SHIKI_ALIASES[language] ?? language;
  if (!Object.hasOwn(SHIKI_LANGS, lang) || code.length > 100_000) return Promise.resolve(null);
  const key = `${lang}\u0000${code}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const res = (async () => {
    const h = await getHighlighter();
    let loading = loaded.get(lang);
    if (!loading) {
      loading = SHIKI_LANGS[lang]!().then((mod) => h.loadLanguage(mod.default));
      loaded.set(lang, loading);
      loading.catch(() => loaded.delete(lang));
    }
    await loading;
    return h.codeToTokens(code, { lang, themes: { light: "github-light", dark: "github-dark" } }).tokens;
  })();
  cache.set(key, res);
  if (cache.size > 128) cache.delete(cache.keys().next().value!);
  res.catch(() => cache.delete(key));
  return res;
}

export function codeFileName(language?: string, fileName?: string): string {
  if (fileName) return fileName.replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 180) || "code.txt";
  return `code.${EXTS[language ?? ""] ?? (/^[a-z0-9]{1,8}$/i.test(language ?? "") ? language : "txt")}`;
}

const CodeText = ({ code, tokens }: { code: string; tokens: ThemedToken[][] | null }) => !tokens ? <code>{code}</code> : (
  <code>
    {tokens.map((line, li) => (
      <span className="kulo-chat-code-line" key={li}>
        {line.map((t, ti) => (
          <span key={ti} className="kulo-chat-code-token" style={{
            "--code-token-light": t.color ?? t.htmlStyle?.color, "--code-token-dark": t.htmlStyle?.["--shiki-dark"] ?? t.color,
            fontStyle: t.fontStyle && (t.fontStyle & 1) ? "italic" : undefined,
            fontWeight: t.fontStyle && (t.fontStyle & 2) ? "bold" : undefined,
            textDecoration: t.fontStyle && (t.fontStyle & 4) ? "underline" : undefined,
          } as CSSProperties}>{t.content}</span>
        ))}
        {li < tokens.length - 1 ? "\n" : null}
      </span>
    ))}
  </code>
);

const GhostBtn = (p: ComponentProps<typeof Button>) => <Button size="sm" variant="ghost" {...p} />;

export const CodeBlock = memo(function CodeBlock({ code, language, fileName }: { code: string; language?: string; fileName?: string }) {
  useI18n();
  const quote = useMessageReply();
  const [st, setSt] = useState<{ tokens: ThemedToken[][] | null; failed: boolean; attempt: number; copy: "idle" | "copied" | "failed"; wrap: boolean; expanded: boolean; open: boolean }>(
    { tokens: null, failed: false, attempt: 0, copy: "idle", wrap: false, expanded: false, open: false },
  );
  const patch = (p: Partial<typeof st>) => setSt((c) => ({ ...c, ...p }));
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pre = useRef<HTMLPreElement>(null);
  const fullPre = useRef<HTMLPreElement>(null);
  const prepareResize = useContentResize(pre, `${st.wrap}:${st.expanded}`);
  const lang = language?.trim().toLowerCase() ?? "";
  const lines = useMemo(() => code.split("\n").length, [code]);
  const long = lines > 18;

  useEffect(() => {
    let alive = true;
    patch({ tokens: null, failed: false });
    const t = setTimeout(() => void highlight(code, lang).then(
      (tokens) => { if (alive) patch({ tokens }); },
      () => { if (alive) patch({ failed: true }); },
    ), 180);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [code, lang, st.attempt]);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(code);
      patch({ copy: "copied" });
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => patch({ copy: "idle" }), 1800);
    } catch {
      patch({ copy: "failed" });
      const el = st.open ? fullPre.current : pre.current;
      if (!el) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      el.focus();
    }
  };
  const toggle = (f: "wrap" | "expanded") => {
    prepareResize();
    setSt((c) => ({ ...c, [f]: !c[f] }));
  };
  const setOpen = (open: boolean) => setSt((c) => ({ ...c, open, copy: !open && c.copy === "failed" ? "idle" : c.copy }));
  const src = <CodeText code={code} tokens={st.tokens} />;
  const copyFail = st.copy === "failed" && <span role="status" className="kulo-chat-meta">{tr("复制失败，代码已选中，可手动复制", "Copy failed. The code is selected for manual copying.")}</span>;

  return (
    <section className="kulo-chat-code" aria-label={fileName ? tr(`代码：${fileName}`, `Code: ${fileName}`) : tr(`${lang || "纯文本"}代码`, `${lang || "Plain text"} code`)}>
      <div className="kulo-chat-code-toolbar">
        <span className="kulo-chat-code-language kulo-chat-truncate">{fileName ?? (lang || tr("纯文本", "Plain text"))}</span>
        <div className="kulo-chat-actions">
          <GhostBtn aria-label={st.wrap ? tr("关闭代码自动折行", "Disable code wrapping") : tr("开启代码自动折行", "Enable code wrapping")} aria-pressed={st.wrap} onPress={() => toggle("wrap")}>{tr("折行", "Wrap")}</GhostBtn>
          <GhostBtn onPress={() => patch({ open: true })}>{tr("放大", "Expand")}</GhostBtn>
          <GhostBtn onPress={() => void copy()}><KuloIcon name={st.copy === "copied" ? "check" : "copy"} size={14} />{st.copy === "copied" ? tr("已复制", "Copied") : tr("复制", "Copy")}</GhostBtn>
          {quote && <GhostBtn aria-label={tr("引用此代码块", "Quote code block")} onPress={() => quote(fencedCodeExcerpt(code, lang))}>{tr("引用", "Quote")}</GhostBtn>}
          <GhostBtn onPress={() => downloadBlob(new Blob([code], { type: "text/plain;charset=utf-8" }), codeFileName(lang, fileName))}>{tr("下载", "Download")}</GhostBtn>
        </div>
      </div>
      <div className="kulo-chat-code-body" data-collapsed={(long && !st.expanded) || undefined}>
        <pre ref={pre} tabIndex={0} className="kulo-chat-code-pre" data-wrap={st.wrap || undefined} data-collapsed={(long && !st.expanded) || undefined}>{src}</pre>
      </div>
      {(long || st.copy === "failed" || st.failed) && (
        <div className="kulo-chat-code-footer">
          {long && <GhostBtn onPress={() => toggle("expanded")} aria-expanded={st.expanded}>{st.expanded ? tr("收起", "Collapse") : tr(`展开 ${lines} 行`, `Show ${lines} lines`)}</GhostBtn>}
          {copyFail}
          {st.failed && <GhostBtn onPress={() => setSt((c) => ({ ...c, attempt: c.attempt + 1 }))}>{tr("重试高亮", "Retry highlighting")}</GhostBtn>}
        </div>
      )}
      <Modal.Backdrop isOpen={st.open} onOpenChange={setOpen}>
        <Modal.Container size="lg" className="kulo-chat-code-modal">
          <Modal.Dialog className="kulo-chat-code-dialog" aria-label={tr("完整代码", "Full code")}>
            <Modal.Header><Modal.Heading>{fileName ?? (lang || tr("代码", "Code"))}</Modal.Heading><Modal.CloseTrigger aria-label={tr("关闭完整代码", "Close full code")} /></Modal.Header>
            <Modal.Body><pre ref={fullPre} tabIndex={0} className="kulo-chat-code-pre kulo-chat-code-pre-full" data-wrap={st.wrap || undefined}>{src}</pre></Modal.Body>
            <Modal.Footer>
              {copyFail}
              <Button variant="secondary" size="sm" onPress={() => void copy()}>{st.copy === "copied" ? tr("已复制", "Copied") : tr("复制代码", "Copy code")}</Button>
              <Button variant="primary" size="sm" onPress={() => setOpen(false)}>{tr("完成", "Done")}</Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </section>
  );
});
