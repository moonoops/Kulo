import { BinaryPreviewLimitError, concatBytes, MAX_OFFICE_PREVIEW_BYTES, readBinaryPreview, readBounded, readFileAsset } from "./file-actions";

export const MAX_ENTRY_UNCOMPRESSED_BYTES = 12 << 20;
const LIM = { entries: 1_000, total: 40 << 20, ratio: 100, ratioMin: 10 << 20, xml: 8 << 20, mediaB: 16 << 20, mediaN: 40 };
const MSG = {
  lim: "文档超出预览安全上限，请使用默认应用打开",
  corrupt: "文档格式无效或已损坏，无法预览",
  zip64: "暂不支持 ZIP64 扩展格式，请使用默认应用打开",
  enc: "暂不支持加密或旧版 Office 文档，请使用默认应用打开",
};

type ErrCode = "too_large" | "encrypted_or_legacy" | "invalid_format" | "zip_limit" | "unsafe_xml" | "corrupt_xml" | "unsupported_compression" | "runtime_unavailable" | "network";
type ZipEntry = { path: string; method: 0 | 8; start: number; end: number };
export interface OpcRelationship { id: string; type: string; target: string; external: boolean; resolvedPath?: string }
export interface ResolvedOfficeImage { url: string; mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; size: number; name: string }

export class OfficePreviewError extends Error {
  constructor(readonly code: ErrCode, message: string, readonly retryable = false) {
    super(message);
    this.name = "OfficePreviewError";
  }
}

function ok(cond: unknown, code: ErrCode, msg: string): asserts cond {
  if (!cond) throw new OfficePreviewError(code, msg, false);
}
const hasSig = (b: Uint8Array, off: number, sig: readonly number[]) => b.byteLength >= off + sig.length && sig.every((v, i) => b[off + i] === v);
const cleanSlash = (s: string) => s.replace(/\\/g, "/").replace(/^\/+/, "");
const normPath = (raw: string): string | undefined => {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return undefined;
  const parts = cleanSlash(raw).split("/");
  return parts.some((s) => s === "..") ? undefined : parts.filter((s) => s && s !== ".").join("/") || undefined;
};

export const normalizeOfficeError = (reason: unknown, fallback: string): OfficePreviewError =>
  reason instanceof OfficePreviewError ? reason
    : reason instanceof BinaryPreviewLimitError ? new OfficePreviewError("too_large", reason.message, false)
    : new OfficePreviewError("network", reason instanceof Error && reason.message ? reason.message : fallback, true);

export async function fetchOfficeArchive(assetId: string, sig?: AbortSignal): Promise<OfficeArchive> {
  const bytes = await readBinaryPreview(await readFileAsset(assetId, sig), MAX_OFFICE_PREVIEW_BYTES, sig);
  sig?.throwIfAborted();
  return OfficeArchive.open(bytes);
}

async function inflateRawBounded(comp: Uint8Array, maxEntry: number, rem: number, sig?: AbortSignal): Promise<Uint8Array> {
  ok(typeof DecompressionStream !== "undefined", "runtime_unavailable", "当前运行环境不支持流式解压预览");
  const limit = Math.min(maxEntry, rem);
  ok(limit >= 0, "zip_limit", MSG.lim);
  let off = 0;
  const src = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (off >= comp.byteLength) return ctrl.close();
      ctrl.enqueue(comp.subarray(off, Math.min(off + 65_536, comp.byteLength)));
      off += 65_536;
    },
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const stream = src.pipeThrough(new DecompressionStream("deflate-raw") as unknown as TransformStream<Uint8Array, Uint8Array>);
    const hit = await readBounded(stream.getReader(), sig, (c) => {
      total += c.byteLength;
      if (total > limit || (total > LIM.ratioMin && total > Math.max(comp.byteLength, 1) * LIM.ratio)) return false;
      chunks.push(c);
      return true;
    });
    ok(!hit, "zip_limit", MSG.lim);
  } catch (e) {
    if (sig?.aborted) throw sig.reason ?? new DOMException("Aborted", "AbortError");
    throw e instanceof OfficePreviewError ? e : new OfficePreviewError("invalid_format", MSG.corrupt, false);
  }
  return concatBytes(chunks, total);
}

export class OfficeArchive {
  private totalBytes = 0;
  private constructor(private readonly bytes: Uint8Array, private readonly entries: Map<string, ZipEntry>, private readonly lower: Map<string, ZipEntry>) {}

  static open(bytes: Uint8Array): OfficeArchive {
    ok(!hasSig(bytes, 0, [0xd0, 0xcf, 0x11, 0xe0]), "encrypted_or_legacy", MSG.enc);
    ok(bytes.byteLength >= 22 && (hasSig(bytes, 0, [0x50, 0x4b, 0x03, 0x04]) || hasSig(bytes, 0, [0x50, 0x4b, 0x05, 0x06])), "invalid_format", MSG.corrupt);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = (o: number) => dv.getUint16(o, true);
    const u32 = (o: number) => dv.getUint32(o, true);
    let eocd = -1;
    for (let o = bytes.byteLength - 22; o >= Math.max(0, bytes.byteLength - 65_557); o--) {
      if (u32(o) === 0x06054b50 && o + 22 + u16(o + 20) === bytes.byteLength) {
        eocd = o;
        break;
      }
    }
    ok(eocd >= 0, "invalid_format", MSG.corrupt);
    const [disk, cdDisk, diskCount, total, cdSize, cdOff] = [u16(eocd + 4), u16(eocd + 6), u16(eocd + 8), u16(eocd + 10), u32(eocd + 12), u32(eocd + 16)];
    ok(total !== 0xffff && diskCount !== 0xffff && cdSize !== 0xffffffff && cdOff !== 0xffffffff, "zip_limit", MSG.zip64);
    ok(disk === 0 && cdDisk === 0 && diskCount === total && cdOff + cdSize <= eocd, "invalid_format", MSG.corrupt);
    ok(total <= LIM.entries, "zip_limit", MSG.lim);
    const dec = new TextDecoder("utf-8", { fatal: false });
    const entries = new Map<string, ZipEntry>();
    const lower = new Map<string, ZipEntry>();
    const spans: [number, number][] = [];
    let cur = cdOff;
    const cdEnd = cdOff + cdSize;
    for (let i = 0; i < total; i++) {
      ok(cur + 46 <= cdEnd && u32(cur) === 0x02014b50, "invalid_format", MSG.corrupt);
      const [fl, m, cSz, uSz, nLen, lOff] = [u16(cur + 8), u16(cur + 10), u32(cur + 20), u32(cur + 24), u16(cur + 28), u32(cur + 42)];
      ok((fl & 1) === 0 && m !== 99, "encrypted_or_legacy", MSG.enc);
      ok(cSz !== 0xffffffff && uSz !== 0xffffffff && lOff !== 0xffffffff, "zip_limit", MSG.zip64);
      ok(m === 0 || m === 8, "unsupported_compression", "文档使用了不支持的压缩方式，请使用默认应用打开");
      const next = cur + 46 + nLen + u16(cur + 30) + u16(cur + 32);
      ok(next <= cdEnd, "invalid_format", MSG.corrupt);
      const rawName = dec.decode(bytes.subarray(cur + 46, cur + 46 + nLen));
      cur = next;
      if (rawName.endsWith("/") && cSz === 0) continue;
      const path = normPath(rawName);
      ok(path && !entries.has(path) && lOff + 30 <= cdOff && u32(lOff) === 0x04034b50, "invalid_format", MSG.corrupt);
      const start = lOff + 30 + u16(lOff + 26) + u16(lOff + 28);
      const end = start + cSz;
      ok(start >= lOff + 30 && end <= cdOff, "invalid_format", MSG.corrupt);
      const meta: ZipEntry = { path, method: m, start, end };
      entries.set(path, meta);
      if (!lower.has(path.toLowerCase())) lower.set(path.toLowerCase(), meta);
      spans.push([lOff, end]);
    }
    spans.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) ok(spans[i - 1]![1] <= spans[i]![0], "zip_limit", MSG.lim);
    return new OfficeArchive(bytes, entries, lower);
  }

  private resolve(p: string) {
    const clean = normPath(p);
    return clean ? (this.entries.get(clean) ?? this.lower.get(clean.toLowerCase())) : undefined;
  }
  has = (p: string) => this.resolve(p) !== undefined;
  async readBytes(p: string, maxEntry = MAX_ENTRY_UNCOMPRESSED_BYTES, sig?: AbortSignal): Promise<Uint8Array | undefined> {
    sig?.throwIfAborted();
    const e = this.resolve(p);
    if (!e) return undefined;
    const rem = LIM.total - this.totalBytes;
    const raw = this.bytes.subarray(e.start, e.end);
    if (e.method === 0) ok(raw.byteLength <= maxEntry && raw.byteLength <= rem, "zip_limit", MSG.lim);
    const out = e.method === 0 ? raw : await inflateRawBounded(raw, maxEntry, rem, sig);
    this.totalBytes += out.byteLength;
    return out;
  }
  async readXml(p: string, dp?: DOMParser, sig?: AbortSignal): Promise<Document | undefined> {
    const b = await this.readBytes(p, LIM.xml, sig);
    return b ? parseOfficeXml(b, dp) : undefined;
  }
  readXmlOptional(p: string, dp?: DOMParser, sig?: AbortSignal): Promise<Document | undefined> {
    return this.readXml(p, dp, sig).catch(() => undefined);
  }
  async requireXml(p: string, msg: string, dp?: DOMParser, sig?: AbortSignal): Promise<Document> {
    const doc = await this.readXml(p, dp, sig);
    ok(doc, "invalid_format", msg);
    return doc;
  }
}

export function parseOfficeXml(bytes: Uint8Array, dp?: DOMParser): Document {
  ok(bytes.byteLength <= LIM.xml, "zip_limit", MSG.lim);
  const raw = new TextDecoder("utf-8").decode(bytes);
  const xml = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  ok(!/<!(?:DOCTYPE|ENTITY)\b/i.test(xml), "unsafe_xml", "文档包含不受支持的 XML 声明，已拒绝预览");
  const trimmed = xml.trim();
  ok(trimmed.startsWith("<") && trimmed.endsWith(">"), "corrupt_xml", MSG.corrupt);
  const parser = dp ?? (typeof globalThis.DOMParser === "function" ? new globalThis.DOMParser() : undefined);
  ok(parser, "runtime_unavailable", "当前运行环境不支持 XML 解析");
  const doc = parser.parseFromString(xml, "application/xml");
  ok(doc?.documentElement && doc.getElementsByTagName("parsererror").length === 0, "corrupt_xml", MSG.corrupt);
  return doc;
}

const stripNs = (raw: string) => raw.slice(raw.indexOf(":") + 1);
export const xmlLocalName = (n: { localName?: string | null; nodeName?: string | null }) => stripNs(n.localName || n.nodeName || "");
const findAttr = (el: Element, local: string, nsOnly: boolean) =>
  Array.from(el.attributes ?? []).find((a) => (!nsOnly || a.name.includes(":")) && stripNs(a.name) === local)?.value;
export const xmlAttr = (el: Element | undefined, local: string) => (el ? el.getAttribute(local) ?? findAttr(el, local, false) : undefined);
export const xRel = (el: Element | undefined, local: "id" | "embed" | "link" = "id") => (el ? findAttr(el, local, true) ?? xmlAttr(el, local) : undefined);
export const isXmlTrue = (v?: string) => v === "1" || v?.toLowerCase() === "true";

export function xmlEffectiveChildren(parent: Element | undefined, filter?: string): Element[] {
  const out: Element[] = [];
  const visit = (box?: Element) => {
    for (const node of Array.from(box?.childNodes ?? [])) {
      if (node.nodeType !== 1) continue;
      const el = node as Element;
      const name = xmlLocalName(el);
      if (name === "AlternateContent") {
        const kids = Array.from(el.childNodes).filter((b): b is Element => b.nodeType === 1);
        const before = out.length;
        visit(kids.find((b) => xmlLocalName(b) === "Choice"));
        if (out.length === before) visit(kids.find((b) => xmlLocalName(b) === "Fallback"));
      } else if (!filter || name === filter) out.push(el);
    }
  };
  visit(parent);
  return out;
}
export const xChild = (p: Element | undefined, name: string) => xmlEffectiveChildren(p, name)[0];
export const xPath = (r: Element | undefined, ...names: string[]) => names.reduce<Element | undefined>((c, n) => xChild(c, n), r);
export const xKidsAt = (r: Element | undefined, ...names: string[]) => xmlEffectiveChildren(xPath(r, ...names.slice(0, -1)), names.at(-1));
export const xAttrAt = (r: Element | undefined, attr: string, ...names: string[]) => xmlAttr(xPath(r, ...names), attr);
export function xDesc(root: Element | undefined, local: string, skip?: ReadonlySet<string>): Element[] {
  const out: Element[] = [];
  const walk = (el?: Element) => {
    for (const c of xmlEffectiveChildren(el)) {
      const name = xmlLocalName(c);
      if (skip?.has(name)) continue;
      if (name === local) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}
export const xText = (el: Element | undefined, tag = "t", skip?: ReadonlySet<string>) => xDesc(el, tag, skip).map((n) => n.textContent ?? "").join("");
export const relPath = (rels: Map<string, OpcRelationship>, el: Element | undefined, attr: "id" | "embed" = "id") => rels.get(xRel(el, attr) ?? "")?.resolvedPath;
export const clampInt = (raw: string | undefined, fb: number, min: number, max?: number) => {
  const n = raw !== undefined ? Number(raw) : NaN;
  return !Number.isInteger(n) || n < min ? fb : max !== undefined ? Math.min(n, max) : n;
};

export function resolveOpcTarget(src: string, rawTarget: string, mode?: string): string | undefined {
  const t = rawTarget.trim();
  if (mode?.trim().toLowerCase() === "external" || !t || /[\x00-\x1f\x7f]/.test(t) || /^[a-z][a-z\d+.-]*:/i.test(t) || t.startsWith("//")) return undefined;
  const base = t.split("#", 1)[0]!.split("?", 1)[0]!;
  if (!base) return undefined;
  let dec = base;
  try {
    dec = decodeURIComponent(base);
  } catch {
    // malformed percent
  }
  const uni = dec.replace(/\\/g, "/");
  const cleanSrc = cleanSlash(src);
  const slash = cleanSrc.lastIndexOf("/");
  const stack = !uni.startsWith("/") && slash > 0 ? cleanSrc.slice(0, slash).split("/").filter((s) => s && s !== ".") : [];
  for (const seg of uni.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!stack.length) return undefined;
      stack.pop();
    } else stack.push(seg);
  }
  return stack.join("/") || undefined;
}

export function safeOfficeExternalUrl(target: string): string | undefined {
  const t = target.trim();
  if (!t || /[\x00-\x1f\x7f]/.test(t)) return undefined;
  try {
    const u = new URL(t);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

export async function parseRelationships(ar: OfficeArchive, src: string, dp?: DOMParser, sig?: AbortSignal): Promise<Map<string, OpcRelationship>> {
  const clean = cleanSlash(src);
  const slash = clean.lastIndexOf("/");
  const doc = await ar.readXml(!clean ? "_rels/.rels" : slash < 0 ? `_rels/${clean}.rels` : `${clean.slice(0, slash)}/_rels/${clean.slice(slash + 1)}.rels`, dp, sig);
  const map = new Map<string, OpcRelationship>();
  for (const rel of xmlEffectiveChildren(doc?.documentElement, "Relationship")) {
    const id = xmlAttr(rel, "Id");
    const target = xmlAttr(rel, "Target") ?? "";
    const mode = xmlAttr(rel, "TargetMode");
    if (!id || !target) continue;
    const external = mode?.trim().toLowerCase() === "external";
    map.set(id, { id, type: xmlAttr(rel, "Type") ?? "", target, external, resolvedPath: external ? undefined : resolveOpcTarget(src, target, mode) });
  }
  return map;
}

export function detectSafeRasterMime(b: Uint8Array): ResolvedOfficeImage["mime"] | undefined {
  if (hasSig(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (hasSig(b, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (hasSig(b, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || hasSig(b, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  return b.byteLength >= 12 && hasSig(b, 0, [0x52, 0x49, 0x46, 0x46]) && hasSig(b, 8, [0x57, 0x45, 0x42, 0x50]) ? "image/webp" : undefined;
}

export class BlobUrlRegistry {
  private readonly cache = new Map<string, ResolvedOfficeImage>();
  private totalBytes = 0;
  private disposed = false;
  omittedCount = 0;
  private omit(): undefined {
    this.omittedCount++;
    return undefined;
  }
  async resolveImage(ar: OfficeArchive, path: string, sig?: AbortSignal): Promise<ResolvedOfficeImage | undefined> {
    const key = path.toLowerCase();
    const hit = this.cache.get(key);
    if (hit || this.disposed) return hit;
    const rem = LIM.mediaB - this.totalBytes;
    if (this.cache.size >= LIM.mediaN || rem <= 0) return this.omit();
    let bytes: Uint8Array | undefined;
    try {
      bytes = await ar.readBytes(path, Math.min(rem, MAX_ENTRY_UNCOMPRESSED_BYTES), sig);
    } catch (e) {
      if (e instanceof OfficePreviewError && e.code === "zip_limit") return this.omit();
      throw e;
    }
    const mime = bytes ? detectSafeRasterMime(bytes) : undefined;
    if (!bytes || !mime || this.disposed) return undefined;
    if (this.totalBytes + bytes.byteLength > LIM.mediaB) return this.omit();
    const img: ResolvedOfficeImage = {
      url: URL.createObjectURL(new Blob([bytes.slice()], { type: mime })), mime, size: bytes.byteLength, name: path.split("/").at(-1) || "image",
    };
    this.totalBytes += bytes.byteLength;
    this.cache.set(key, img);
    return img;
  }
  dispose(delayMs = 1_000): void {
    if (this.disposed) return;
    this.disposed = true;
    const urls = [...this.cache.values()].map((i) => i.url);
    this.cache.clear();
    if (!urls.length) return;
    const revoke = () => urls.forEach((u) => {
      try {
        URL.revokeObjectURL(u);
      } catch {
        // ignore
      }
    });
    if (delayMs > 0) setTimeout(revoke, delayMs);
    else revoke();
  }
}

export const resolveRelImage = (ar: OfficeArchive, rels: Map<string, OpcRelationship>, reg: BlobUrlRegistry, blip: Element | undefined, sig?: AbortSignal) => {
  const path = relPath(rels, blip, "embed");
  return path ? reg.resolveImage(ar, path, sig) : Promise.resolve(undefined);
};
