import { inferModelPurpose } from "@kulo/protocol";
import { parseHTML, type HTMLElement } from "linkedom";
import { compact } from "./core/validation.js";
import type { RawDiscoveredModel } from "./provider-discovery.js";

const DOCS_ORIGIN = "https://docs.cloud.google.com";
const MODEL_BASE = `${DOCS_ORIGIN}/gemini-enterprise-agent-platform/models`;
const VERTEX_PUBLIC_CATALOG_URL = `${MODEL_BASE}/model-versions?hl=en`;
const GOOGLE_MODELS_URL = `${MODEL_BASE}/google-models?hl=en`;
const GEMINI_DETAIL_PATH = /^\/gemini-enterprise-agent-platform\/models\/gemini\/[a-z0-9-]+$/;
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
const MONTHS = "January February March April May June July August September October November December".split(" ");
const DATE_RE = new RegExp(`\\b(${MONTHS.join("|")})\\s+(\\d{1,2}),\\s+(\\d{4})\\b`);

type DocumentFetcher = (url: URL, signal: AbortSignal) => Promise<Response>;
function docErr(msg: string): never { throw new Error(`Google 官方${msg}`); }
const text = (node: { textContent: string | null } | null | undefined) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
const modelId = (v: string) => { const id = v.trim().replace(/[\s*†‡]+$/, ""); return /^gemini-[a-z0-9][a-z0-9._-]{0,126}$/.test(id) ? id : undefined; };
const belongsToDir = (id: string) => !/(?:^|-)(?:embedding|omni)(?:-|$)/.test(id);
const discoveredModel = (id: string, extra: Omit<RawDiscoveredModel, "id" | "purpose"> = {}): RawDiscoveredModel => {
  const purpose = inferModelPurpose({ id });
  return { id, ...(purpose !== "chat" ? { purpose } : {}), ...extra };
};
const utcDay = (now: Date) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

function documentDate(value: string): number | undefined {
  const m = value.match(DATE_RE);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1]!); const day = Number(m[2]); const year = Number(m[3]);
  const utc = Date.UTC(year, month, day);
  const d = new Date(utc);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month && d.getUTCDate() === day ? utc : undefined;
}

function article(html: string) {
  const root = parseHTML(html).document.querySelector(".devsite-article-body");
  if (!root) docErr("模型文档结构已变化，无法读取模型目录。");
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
      const retDate = documentDate(retirement);
      if (retired || (retDate !== undefined && retDate <= today && !/or later|no sooner than/i.test(retirement))) {
        ids.forEach((id) => retiredIds.add(id));
        continue;
      }
      const release = documentDate(text(cells[1]));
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

export function vertexPreviewDocumentUrls(html: string): URL[] {
  const heading = article(html).querySelector("#preview-gemini-models");
  if (!heading) docErr("模型文档缺少 Preview 模型分区。");
  const urls = new Map<string, URL>();
  for (let el = heading.nextElementSibling; el && !/^h[12]$/.test(el.localName); el = el.nextElementSibling) {
    for (const link of el.querySelectorAll("a[href]")) {
      let url: URL;
      try { url = new URL(link.getAttribute("href")!, GOOGLE_MODELS_URL); } catch { docErr(" Preview 模型文档链接无效。"); }
      if (url.origin !== DOCS_ORIGIN || !GEMINI_DETAIL_PATH.test(url.pathname) || url.username || url.password) continue;
      url.hash = ""; url.search = "?hl=en";
      urls.set(url.href, url);
    }
  }
  if (!urls.size) docErr(" Preview 模型分区没有可读取的模型详情。");
  if (urls.size > 24) docErr(" Preview 模型详情页超过获取上限，未返回不完整目录。");
  return [...urls.values()];
}

export function parseVertexPreviewModels(html: string, now = new Date()): RawDiscoveredModel[] {
  const fields = new Map<string, HTMLElement>();
  for (const row of article(html).querySelectorAll("table tr")) {
    const label = text([...row.querySelectorAll("th")].at(-1)).toLowerCase();
    const cell = row.querySelector("td");
    if (label && cell) fields.set(label, cell);
  }
  const ids = new Set([...(fields.get("model id")?.querySelectorAll("code") ?? [])].map((c) => modelId(text(c))).filter((id): id is string => Boolean(id)));
  const versions = fields.get("versions");
  if (!ids.size || !versions) docErr(" Preview 模型详情缺少 Model ID 或 Versions。");
  const today = utcDay(now);
  const future = new Set<string>();
  let versionCount = 0;
  for (const code of versions.querySelectorAll("code")) {
    const id = modelId(text(code));
    if (!id) continue;
    versionCount++;
    const item = code.closest("li");
    const meta = `${text(item)} ${item?.nextElementSibling?.localName === "ul" ? text(item.nextElementSibling) : ""}`;
    const release = documentDate(meta.match(/Release date:\s*(.*)/i)?.[1] ?? "");
    if (release === undefined) docErr(" Preview 模型详情缺少可读取的版本发布日期。");
    if (release > today) future.add(id); else ids.add(id);
  }
  if (!versionCount) docErr(" Preview 模型详情缺少可读取的版本 ID。");
  const numField = (field: string) => {
    const n = Number(text(fields.get(field)).match(/^([\d,]+)(?:\s|$)/)?.[1]?.replace(/,/g, "") ?? "");
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  const extra = compact({ contextWindow: numField("context window"), maxTokens: numField("maximum output tokens") });
  return [...ids].filter((id) => !future.has(id) && belongsToDir(id)).map((id) => discoveredModel(id, extra));
}

async function readDocument(url: URL, fetchPage: DocumentFetcher, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const res = await fetchPage(url, signal);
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
  return Buffer.concat(chunks).toString("utf8");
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
    const parsed = parseVertexModelLifecycle(lifecycle, now);
    const urls = vertexPreviewDocumentUrls(overview);
    const models = new Map(parsed.models.map((m) => [m.id, m]));
    for (let i = 0; i < urls.length; i += 3) {
      const details = await Promise.all(urls.slice(i, i + 3).map(async (u) => parseVertexPreviewModels(await readDocument(u, fetchPage, signal), now)));
      for (const m of details.flat()) if (!parsed.retiredIds.has(m.id)) models.set(m.id, m);
    }
    if (!models.size || models.size > 2_000) docErr("模型目录为空或超过获取上限。");
    return [...models.values()];
  } finally { controller.abort(); }
}
