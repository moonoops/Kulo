import { inferModelPurpose } from "@kulo/protocol";
import { parseHTML, type HTMLElement } from "linkedom";
import { compact } from "./core/validation.js";
import type { RawDiscoveredModel } from "./provider-discovery.js";

const DOCS_ORIGIN = "https://docs.cloud.google.com";
const MODEL_BASE = `${DOCS_ORIGIN}/gemini/platform/models`;
export const VERTEX_PUBLIC_CATALOG_URL = `${MODEL_BASE}/model-versions?hl=en`;
const GOOGLE_MODELS_URL = `${MODEL_BASE}/google-models?hl=en`;
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MONTHS = "January February March April May June July August September October November December".split(" ");
const DATE_RE = new RegExp(`\\b(${MONTHS.join("|")})\\s+(?:(\\d{1,2}),\\s+)?(\\d{4})\\b`);

class VertexPreviewFormatError extends Error {}
type DocumentFetcher = (url: URL, signal: AbortSignal) => Promise<Response>;
function docErr(msg: string): never { throw new Error(`Google 官方${msg}`); }
function previewFormatErr(msg: string): never { throw new VertexPreviewFormatError(`Google 官方${msg}`); }
const text = (node: { textContent: string | null } | null | undefined) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
const modelId = (v: string) => { const id = v.trim().replace(/[\s*†‡]+$/, ""); return /^gemini-[a-z0-9][a-z0-9._-]{0,126}$/.test(id) ? id : undefined; };
const belongsToDir = (id: string) => !/(?:^|-)(?:embedding|omni)(?:-|$)/.test(id);
const discoveredModel = (id: string, extra: Omit<RawDiscoveredModel, "id" | "purpose"> = {}): RawDiscoveredModel => {
  const purpose = inferModelPurpose({ id });
  return { id, ...(purpose !== "chat" ? { purpose } : {}), ...extra };
};
const utcDay = (now: Date) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

function documentDate(value: string, edge: "start" | "end" = "start"): number | undefined {
  const m = value.match(DATE_RE);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1]!); const year = Number(m[3]);
  if (m[2] === undefined) return edge === "end" ? Date.UTC(year, month + 1, 0) : Date.UTC(year, month, 1);
  const day = Number(m[2]);
  const utc = Date.UTC(year, month, day);
  const d = new Date(utc);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month && d.getUTCDate() === day ? utc : undefined;
}

function article(html: string, onMissing: (msg: string) => never = docErr) {
  const root = parseHTML(html).document.querySelector(".devsite-article-body");
  if (!root) onMissing("模型文档结构已变化，无法读取模型目录。");
  for (const node of root.querySelectorAll("script,style,nav")) node.remove();
  return root;
}

export function parseVertexModelLifecycle(html: string, now = new Date()): { models: RawDiscoveredModel[]; retiredIds: Set<string> } {
  const root = article(html);
  if (!root.querySelector("#retired-models")) docErr("模型生命周期文档缺少退休模型分区。");
  const today = utcDay(now);
  const models = new Map<string, RawDiscoveredModel>();
  const retiredIds = new Set<string>();
  let retired = false; let catalogTables = 0;
  for (const el of root.querySelectorAll("h2,h3,h4,table")) {
    if (el.id === "retired-models") retired = true;
    if (el.localName !== "table") continue;
    const rows = [...el.querySelectorAll("tr")];
    const h = [...(rows[0]?.querySelectorAll("th") ?? [])].map((c) => text(c).toLowerCase());
    if (h[0] !== "model id" || h[1] !== "release date" || h[2] !== "retirement date") continue;
    if (!retired) catalogTables++;
    for (const row of rows.slice(1)) {
      const cells = [...row.querySelectorAll("td")];
      if (cells.length < 3) docErr("模型生命周期表格包含不完整记录。");
      const ids = [...cells[0]!.querySelectorAll("code")].map((c) => modelId(text(c))).filter((id): id is string => Boolean(id));
      if (!ids.length) continue;
      const retirement = text(cells[2]);
      const retDate = documentDate(retirement, "end");
      if (retired || (retDate !== undefined && retDate <= today && !/or later|no sooner than/i.test(retirement))) {
        ids.forEach((id) => retiredIds.add(id));
        continue;
      }
      const release = documentDate(text(cells[1]), "start");
      if (release === undefined) docErr("模型生命周期表格包含无法读取的发布日期。");
      if (release > today) continue;
      if (retirement && retDate === undefined && !/^no retirement date announced$/i.test(retirement)) docErr("模型生命周期表格包含无法读取的退休日期。");
      for (const id of ids) if (belongsToDir(id)) models.set(id, discoveredModel(id));
    }
  }
  if (!catalogTables || !models.size) docErr("模型生命周期文档未返回可读取的 Gemini 目录。");
  for (const id of retiredIds) models.delete(id);
  return { models: [...models.values()], retiredIds };
}

function isGeminiDetailPath(pathname: string, baseUrl: URL): boolean {
  const baseDir = baseUrl.pathname.replace(/\/+$/, "").replace(/\/[^/]*$/, "");
  const prefix = `${baseDir}/gemini/`;
  return pathname.startsWith(prefix) && /^[a-z0-9-]+$/.test(pathname.slice(prefix.length));
}

export function vertexPreviewDocumentUrls(html: string, baseUrl: URL = new URL(GOOGLE_MODELS_URL)): URL[] {
  const heading = article(html, previewFormatErr).querySelector("#preview-gemini-models");
  if (!heading) previewFormatErr("模型文档缺少 Preview 模型分区。");
  const urls = new Map<string, URL>();
  for (let el = heading.nextElementSibling; el && !/^h[12]$/.test(el.localName); el = el.nextElementSibling) {
    for (const link of el.querySelectorAll("a[href]")) {
      let url: URL;
      try { url = new URL(link.getAttribute("href")!, baseUrl); } catch { docErr(" Preview 模型文档链接无效。"); }
      if (url.origin !== DOCS_ORIGIN || !isGeminiDetailPath(url.pathname, baseUrl) || url.username || url.password) continue;
      url.hash = ""; url.search = "?hl=en";
      urls.set(url.href, url);
    }
  }
  if (!urls.size) previewFormatErr(" Preview 模型分区没有可读取的模型详情。");
  if (urls.size > 24) docErr(" Preview 模型详情页超过获取上限，未返回不完整目录。");
  return [...urls.values()];
}

function versionField(item: HTMLElement | null, label: string): string {
  if (!item) return "";
  const sub = [
    ...item.querySelectorAll("li"),
    ...(item.nextElementSibling?.localName === "ul" ? item.nextElementSibling.querySelectorAll("li") : []),
  ].map((li) => text(li));
  const exact = new RegExp(`^${label}(?:\\s*[*†‡])?:\\s*(.*)$`, "i");
  for (const line of sub) {
    const m = line.match(exact);
    if (m) return m[1]!;
  }
  if (sub.length) return "";
  const inline = new RegExp(`\\b${label}(?:\\s*[*†‡])?:\\s*(.+?)(?=\\s+(?:Launch stage|Release date|Deprecation date|Retirement date)\\b|[;•|]|$)`, "i");
  return text(item).match(inline)?.[1] ?? "";
}

export function parseVertexPreviewModels(html: string, now = new Date()): RawDiscoveredModel[] {
  const fields = new Map<string, HTMLElement>();
  for (const row of article(html, previewFormatErr).querySelectorAll("table tr")) {
    const label = text([...row.querySelectorAll("th")].at(-1)).toLowerCase();
    const cell = row.querySelector("td");
    if (label && cell) fields.set(label, cell);
  }
  const ids = new Set([...(fields.get("model id")?.querySelectorAll("code") ?? [])].map((c) => modelId(text(c))).filter((id): id is string => Boolean(id)));
  const versions = fields.get("versions");
  if (!ids.size || !versions) previewFormatErr(" Preview 模型详情缺少 Model ID 或 Versions。");
  const today = utcDay(now);
  const excluded = new Set<string>();
  let versionCount = 0;
  for (const code of versions.querySelectorAll("code")) {
    const id = modelId(text(code));
    if (!id) continue;
    versionCount++;
    const item = code.closest("li");
    const release = documentDate(versionField(item, "Release date"), "start");
    if (release === undefined) previewFormatErr(" Preview 模型详情缺少可读取的版本发布日期。");
    const retirement = versionField(item, "Retirement date");
    const retDate = documentDate(retirement, "end");
    const retired = retDate !== undefined && retDate <= today && !/or later|no sooner than/i.test(retirement);
    if (release > today || retired) excluded.add(id); else ids.add(id);
  }
  if (!versionCount) previewFormatErr(" Preview 模型详情缺少可读取的版本 ID。");
  const numField = (field: string) => {
    const n = Number(text(fields.get(field)).match(/^([\d,]+)(?:\s|$)/)?.[1]?.replace(/,/g, "") ?? "");
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  const extra = compact({ contextWindow: numField("context window"), maxTokens: numField("maximum output tokens") });
  return [...ids].filter((id) => !excluded.has(id) && belongsToDir(id)).map((id) => discoveredModel(id, extra));
}

async function readDocument(initialUrl: URL, fetchPage: DocumentFetcher, signal: AbortSignal): Promise<{ html: string; finalUrl: URL }> {
  let current = initialUrl;
  const visited = new Set<string>([current.href]);
  let res!: Response;
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted();
    res = await fetchPage(current, signal);
    if (!REDIRECT_STATUSES.has(res.status)) break;
    void res.body?.cancel().catch(() => undefined);
    if (hop >= MAX_REDIRECTS) docErr("模型文档重定向次数过多，已停止请求。");
    const location = res.headers.get("location")?.trim();
    if (!location) docErr(`模型文档重定向缺少目标地址 (HTTP ${res.status})。`);
    let next: URL;
    try { next = new URL(location, current); } catch { docErr("模型文档重定向地址无效。"); }
    if (next.origin !== DOCS_ORIGIN || next.username || next.password) {
      docErr(`模型文档发生跨来源重定向 (HTTP ${res.status})，已停止请求。`);
    }
    next.hash = "";
    next.searchParams.set("hl", "en");
    if (visited.has(next.href)) docErr("模型文档发生循环重定向，已停止请求。");
    visited.add(next.href);
    current = next;
  }
  if (!res.ok) throw new Error(`获取 Google 官方模型文档失败 (HTTP ${res.status})。`);
  if (!/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(res.headers.get("content-type") ?? "")) docErr("模型文档未返回 HTML 页面。");
  if (Number(res.headers.get("content-length")) > MAX_DOCUMENT_BYTES) docErr("模型文档超过大小限制。");
  if (!res.body) docErr("模型文档内容为空。");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = []; let bytes = 0;
  const onAbort = () => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > MAX_DOCUMENT_BYTES) { await reader.cancel().catch(() => undefined); docErr("模型文档超过大小限制。"); }
      chunks.push(value);
    }
    signal.throwIfAborted();
  } finally { signal.removeEventListener("abort", onAbort); reader.releaseLock(); }
  return { html: Buffer.concat(chunks).toString("utf8"), finalUrl: current };
}

export async function fetchVertexPublicModels(fetchPage: DocumentFetcher, callerSignal: AbortSignal): Promise<RawDiscoveredModel[]> {
  const controller = new AbortController();
  const signal = AbortSignal.any([callerSignal, controller.signal]);
  try {
    const [lifecycle, overview] = await Promise.all([
      readDocument(new URL(VERTEX_PUBLIC_CATALOG_URL), fetchPage, signal),
      readDocument(new URL(GOOGLE_MODELS_URL), fetchPage, signal),
    ]);
    const now = new Date();
    const parsed = parseVertexModelLifecycle(lifecycle.html, now);
    let urls: URL[] = [];
    try {
      urls = vertexPreviewDocumentUrls(overview.html, overview.finalUrl);
    } catch (err) {
      if (!(err instanceof VertexPreviewFormatError)) throw err;
    }
    const models = new Map(parsed.models.map((m) => [m.id, m]));
    for (let i = 0; i < urls.length; i += 3) {
      const details = await Promise.all(urls.slice(i, i + 3).map(async (u) => {
        const doc = await readDocument(u, fetchPage, signal);
        try {
          return parseVertexPreviewModels(doc.html, now);
        } catch (err) {
          if (err instanceof VertexPreviewFormatError) return [];
          throw err;
        }
      }));
      for (const m of details.flat()) if (!parsed.retiredIds.has(m.id)) models.set(m.id, m);
    }
    if (!models.size || models.size > 2_000) docErr("模型目录为空或超过获取上限。");
    return [...models.values()];
  } finally { controller.abort(); }
}
