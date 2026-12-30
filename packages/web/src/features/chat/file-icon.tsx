import { useId } from "react";
import type { ChatAttachment } from "@kulo/protocol";
import { filePreviewKind } from "./file-actions";

type IconFile = Pick<ChatAttachment, "name" | "kind"> & Partial<Pick<ChatAttachment, "mimeType">>;

const styles = {
  pdf: ["#ed4c49", <path d="M6.5 26v-7h2a2.1 2.1 0 0 1 0 4.2h-2M13.9 19v7h1.7c4 0 4-7 0-7zM21.3 26v-7h4.4m-4.4 3.4h3.5" strokeWidth="1.9" />],
  document: ["#3980e6", <path d="M8 15h16m-16 4.5h16M8 24h16M8 28.5h10" />],
  spreadsheet: ["#1ba372", <><rect x="8" y="14.5" width="16" height="14" rx="1.5" /><path d="M8 19.4h16M8 24h16m-10-9.5v14" strokeWidth="1.5" /></>],
  presentation: ["#ef7736", <path d="M15 14a7.4 7.4 0 1 0 7.4 7.4H15ZM18 12.5a6 6 0 0 1 6 6h-6Z" fill="white" stroke="none" />],
  archive: ["#cb8933", <><path d="M14 3h2m0 3h2m-4 3h2m0 3h2m-4 3h2m0 3h2" strokeLinecap="square" /><rect x="12.7" y="21.4" width="6.6" height="7.5" rx="1.6" /></>],
  code: ["#198da0", <path d="m11.5 17-5 4.8 5 4.7m9-9.5 5 4.8-5 4.7m-2.7-11.4-3.6 13.3" />],
  markdown: ["#617ba7", <path d="M7 26v-9l4.5 5.5L16 17v9m6.4-9v9m-3-3 3 3 3-3" />],
  image: ["#358ebe", <><rect x="7" y="14" width="18" height="14" rx="2" /><path d="m7 25 5-5 4.5 4.5 3-3 5.5 5.4" /><circle cx="20" cy="18.5" r="1.5" fill="white" stroke="none" /></>],
  video: ["#8861dc", <path d="M11 15.5Q11 13 13.2 14.3L24 21Q25.6 22 24 23L13.2 29Q11 30.3 11 27.7Z" stroke="none" fill="white" />],
  audio: ["#d65789", <path d="M8 20v4m4-8v12m4-15v17m4-13v10m4-7v4" strokeWidth="2.4" />],
  text: ["#637b92", <path d="M9 18v-3h14v3m-7-2v12m-4 0h8" />],
  file: ["#838997", <path d="M9 22h.5m6.25 0h.5m6.25 0h.5" strokeWidth="3" />],
} as const;

type FileType = keyof typeof styles;
const extensions: [FileType, RegExp][] = [
  ["pdf", /\.pdf$/i],
  ["document", /\.(docx?|docm|dotx?|odt|rtf|pages|wps)$/i],
  ["spreadsheet", /\.(xlsx?|xlsm|xlsb|ods|csv|tsv|numbers|et)$/i],
  ["presentation", /\.(pptx?|pptm|ppsx?|odp|key|dps)$/i],
  ["archive", /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|jar)$/i],
  ["markdown", /\.(md|mdx|markdown)$/i],
  ["image", /\.(png|jpe?g|webp|heic|heif|gif|avif|svg|bmp|tiff?|ico|psd|raw)$/i],
  ["video", /\.(mov|m4v|mp4|webm|mkv|avi|wmv|flv|ogv|mpe?g)$/i],
  ["audio", /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|aiff|wma)$/i],
  ["code", /\.(html?|css|scss|[cm]?[jt]sx?|jsonl?|xml|ya?ml|toml|ini|py|sh|sql|rs|go|java|kt|swift|c|h|cpp|rb|php|vue)$/i],
  ["text", /\.(txt|text|log)$/i],
];

// History only carries name and kind. Keep its icons consistent with drafts and message cards.
export function fileIconType({ kind, name, mimeType }: IconFile): FileType {
  if (kind === "audio" || kind === "video" || kind === "image") return kind;
  const match = extensions.find(([, pattern]) => pattern.test(name));
  if (match) return match[0];
  if (mimeType) {
    const preview = filePreviewKind({ name, mimeType });
    if (preview) return ({
      docx: "document", xlsx: "spreadsheet", pptx: "presentation",
      html: "code", pdf: "pdf", svg: "image", csv: "spreadsheet", markdown: "markdown", text: "text",
    } as const)[preview];
  }
  return "file";
}

const page = "M2 5Q2 1 6 1H19L30 12V31Q30 35 26 35H6Q2 35 2 31Z";

export function FileIcon({ file, size }: { file: IconFile; size: number }) {
  const highlight = useId();
  const type = fileIconType(file);
  const [color, symbol] = styles[type];
  return (
    <svg viewBox="0 0 32 36" style={{ width: size, height: size, margin: 0 }} className="shrink-0" aria-hidden="true" data-file-type={type}>
      <defs>
        <linearGradient id={highlight} x1="0" x2="0" y1="0" y2="1">
          <stop stopColor="white" stopOpacity=".19" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={page} fill={color} />
      <path d={page} fill={`url(#${highlight})`} />
      <path fill="white" opacity=".54" d="M19 1v7q0 4 4 4h7z" />
      <g fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{symbol}</g>
    </svg>
  );
}
