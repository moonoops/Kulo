import type { ChatAttachment } from "@kulo/protocol";

// An in-message document has no upload identity or Hub URL. It must never be
// handed to the desktop bridge or to the attachment fetcher.
export interface InlineMarkdown {
  id?: never;
  kind: "file";
  mimeType: "text/markdown";
  name: string;
  size: number;
  text: string;
  sourceFirst: boolean;
}

export type PreviewFile = ChatAttachment | InlineMarkdown;
const markdownName = /\.(?:md|markdown)$/i;
const heading = /^ {0,3}#[ \t]+(.+?)\s*$/;

export function markdownMode(language?: string, fileName?: string) {
  if (fileName && markdownName.test(fileName)) return "preview";
  switch (language?.trim().toLowerCase()) {
    case "markdown-document": return "preview";
    case "md": case "markdown": return "source";
    default: return undefined;
  }
}

export function inlineMarkdown(text: string, mode: "preview" | "source", fileName?: string): InlineMarkdown {
  const first = text.replace(/^(?:[ \t]*\r?\n)+/, "").split("\n", 1)[0]!;
  const title = fileName?.split(/[\\/]/).at(-1) || (mode === "preview" && heading.exec(first)?.[1]) || "Markdown";
  const stem = title.replace(markdownName, "").replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/^\.+|[. ]+$/g, "").trim();
  const name = (Array.from(stem).slice(0, 60).join("") || "Markdown") + ".md";
  return { kind: "file", name, mimeType: "text/markdown", size: new TextEncoder().encode(text).length, text, sourceFirst: mode === "source" };
}

// Historical replies have no explicit delivery marker. Only promote a complete
// titled document with two populated sections. Headings inside examples do not count.
export function isStandaloneMarkdown(text: string): boolean {
  if (text.length < 200) return false;
  let titled = false, populated = 0, pending = false, body = 0;
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!titled) {
      if (!heading.test(line)) return false;
      titled = true;
      continue;
    }
    if (fence) {
      if (trimmed.startsWith(fence) && /^ {0,3}(`+|~+)[ \t]*$/.test(line)) fence = "";
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening) {
      if (opening[2]?.trim().toLowerCase() === "markdown-document") return false;
      fence = opening[1]!;
      continue;
    }
    if (heading.test(line)) return false;
    if (/^ {0,3}##[ \t]+\S/.test(line)) { pending = true; continue; }
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) continue;
    if (pending) { populated++; pending = false; }
    body += trimmed.length;
  }
  return !fence && populated >= 2 && body >= 200;
}
