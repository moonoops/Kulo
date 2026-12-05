/**
 * Zero-dependency strict XML SVG security sanitizer, silent auto-fixer, and geometry checker.
 * Shared across @kulo/protocol, @kulo/hub, and standalone Worker check-diagram.mjs.
 */

export type DiagramMotionMode = "none" | "reveal" | "step";
export interface DiagramIssue { level: "L1" | "L2" | "L3"; code: string; message: string }
export interface DiagramValidationOptions { title?: string; description?: string; motion?: DiagramMotionMode; allowGeometryWarnings?: boolean; strict?: boolean }
export interface DiagramValidationResult {
  ok: boolean; svg?: string; width?: number; height?: number; viewBox?: [number, number, number, number];
  autoFixed: string[]; errors: DiagramIssue[]; warnings: DiagramIssue[];
  stats: { elements: number; nodes: number; connectors: number; motionItems: number };
}

export const DIAGRAM_LIMITS = {
  maxBytes: 192 * 1024, maxElements: 1200, maxDepth: 16, minWidth: 240, maxWidth: 2400,
  minHeight: 120, maxHeight: 2400, maxMotionItems: 16, maxMotionStep: 8,
  silentOverflowMaxPx: 48, silentPaddingPx: 12, budgetNodes: 9, budgetConnectors: 12,
} as const;

const words = (s: string) => new Set(s.split(" "));
const ALLOWED_TAGS = words("svg g defs symbol use marker clipPath mask pattern linearGradient radialGradient stop path rect circle ellipse line polyline polygon text tspan title desc style filter feDropShadow feGaussianBlur feOffset feBlend feColorMatrix feMerge feMergeNode feFlood feComposite");
const NON_PAINTED = words("defs marker clipPath mask pattern symbol filter");
const FORBIDDEN_ATTRS = words("src action formaction ping srcdoc srcset poster data");
const PAINT_ATTRS = words("fill stroke clip-path mask filter marker marker-start marker-mid marker-end cursor");
const HREF_TAGS = words("use linearGradient radialGradient pattern textPath");
const TEXT_SAFE_ATTRS = words("title desc aria-label");
const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const INTERNAL_ID_RE = /^#[A-Za-z_][A-Za-z0-9_.-]*$/, SAFE_NAME_RE = /^[A-Za-z_][A-Za-z0-9:._-]*$/;
const REMOTE_SCHEME_RE = /(?:javascript|vbscript|file|filesystem|blob|http|https)\s*:|\/\//i;
const FORBIDDEN_CSS_RE = /\\|<\/|<!|@import\b|@charset\b|@font-face\b|expression\s*\(|-moz-binding\b|behavior\s*:/i;
const FORBIDDEN_SELECTOR_RE = /(?:^|[,\s>+~(])(?:html|body|\*|:root|#kulo-diagram-[a-z0-9_-]*|\.kulo-diagram-[a-z0-9_-]*|\[data-motion-controls\])(?=$|[\s,{.#[:>+~])/i;
const URL_REF_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi;
const PATH_ARITY: Record<string, number> = { M: 2, L: 2, T: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, A: 7 };

type XmlEl = { kind: "element"; tag: string; attrs: Map<string, string>; children: XmlNode[] };
type XmlNode = XmlEl | { kind: "text"; value: string };
type Transform2D = { sx: number; sy: number; tx: number; ty: number; rotated: boolean };
type Box = { x: number; y: number; w: number; h: number };
type PathSeg = { x1: number; y1: number; x2: number; y2: number; straight: boolean };

const IDENTITY: Transform2D = { sx: 1, sy: 1, tx: 0, ty: 0, rotated: false };
const escapeXml = (v: string, attr = false) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, attr ? "&quot;" : '"');
const parseNums = (raw: string) => raw.trim().split(/[\s,]+/).filter(Boolean).map(Number);
const parseNum = (v: string | undefined) => { const s = v?.trim(), n = !s || s.endsWith("%") ? NaN : Number.parseFloat(s); return Number.isFinite(n) ? n : undefined; };
const applyPt = (t: Transform2D, x: number, y: number): [number, number] => [t.tx + t.sx * x, t.ty + t.sy * y];
const textContentOf = (el: XmlEl): string => el.children.map((c) => (c.kind === "text" ? c.value : textContentOf(c))).join("");
const serializeXml = (node: XmlNode): string => node.kind === "text" ? escapeXml(node.value)
  : `<${node.tag}${Array.from(node.attrs, ([k, v]) => ` ${k}="${escapeXml(v, true)}"`).join("")}${node.children.length ? `>${node.children.map(serializeXml).join("")}</${node.tag}>` : "/>"}`;

function decodeXmlEntities(raw: string): string | null {
  let ok = true;
  const out = raw.replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z]+));/g, (m, hex, dec, named) => {
    if (hex || dec) {
      const code = Number.parseInt(hex ?? dec, hex ? 16 : 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : ((ok = false), "");
    }
    return named && Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, named) ? NAMED_ENTITIES[named]! : ((ok = false), m);
  });
  return ok ? out : null;
}

function parseStrictXmlSvg(source: string): { root?: XmlEl; error?: string } {
  const input = source.replace(/^\uFEFF/, ""), len = input.length, stack: XmlEl[] = [];
  const WS = /\s*/y, IDENT = /[A-Za-z0-9:._-]*/y;
  let pos = 0, root: XmlEl | undefined, count = 0;
  const take = (re: RegExp) => { re.lastIndex = pos; const m = re.exec(input)?.[0] ?? ""; pos += m.length; return m; };
  take(WS);
  if (input.startsWith("<?xml", pos)) {
    const end = input.indexOf("?>", pos + 5);
    if (end < 0) return { error: "XML 声明未闭合。" };
    pos = end + 2;
  }
  while (pos < len) {
    if (input[pos] !== "<") {
      const next = input.indexOf("<", pos), raw = next < 0 ? input.slice(pos) : input.slice(pos, next);
      pos = next < 0 ? len : next;
      if (!stack.length) { if (raw.trim()) return { error: "SVG 根节点外存在非法文本。" }; continue; }
      const decoded = decodeXmlEntities(raw);
      if (decoded === null) return { error: "SVG 包含无效 XML 字符实体。" };
      stack.at(-1)!.children.push({ kind: "text", value: decoded });
      continue;
    }
    if (input.startsWith("<!--", pos)) {
      const end = input.indexOf("-->", pos + 4);
      if (end < 0) return { error: "SVG 注释未闭合。" };
      pos = end + 3; continue;
    }
    if (input[pos + 1] === "!" || input[pos + 1] === "?") {
      return { error: input.startsWith("<![CDATA[", pos) ? "SVG 不允许包含 CDATA 区块。" : input[pos + 1] === "!" ? "SVG 不允许包含 DOCTYPE 或 ENTITY 声明。" : "SVG 不允许包含处理指令。" };
    }
    if (input.startsWith("</", pos)) {
      pos += 2; const tag = take(IDENT); take(WS);
      if (!tag || input[pos++] !== ">") return { error: `闭合标签 </${tag || "?"}> 语法无效。` };
      const cur = stack.pop();
      if (!cur || cur.tag !== tag) return { error: `XML 标签不匹配：期望 </${cur?.tag ?? "无"}>，实际 </${tag}>。` };
      continue;
    }
    pos++;
    const tag = take(IDENT);
    if (!tag || !SAFE_NAME_RE.test(tag)) return { error: "SVG 标签名语法无效。" };
    if (root && !stack.length) return { error: "只允许单一根 <svg> 元素。" };
    const attrs = new Map<string, string>();
    let selfClosing = false;
    for (take(WS); pos < len; take(WS)) {
      if (input[pos] === ">" || input.startsWith("/>", pos)) { selfClosing = input[pos] === "/"; pos += selfClosing ? 2 : 1; break; }
      const name = take(IDENT);
      if (!name || !SAFE_NAME_RE.test(name)) return { error: `标签 <${tag}> 包含非法属性名。` };
      take(WS);
      if (input[pos++] !== "=") return { error: `标签 <${tag}> 属性 ${name} 缺少等号或引号。` };
      take(WS);
      const quote = input[pos];
      if (quote !== '"' && quote !== "'") return { error: `标签 <${tag}> 属性 ${name} 必须使用引号包裹。` };
      const valEnd = input.indexOf(quote, ++pos);
      if (valEnd < 0) return { error: `标签 <${tag}> 属性 ${name} 引号未闭合。` };
      const rawVal = input.slice(pos, valEnd), decoded = decodeXmlEntities(rawVal);
      if (rawVal.includes("<")) return { error: `标签 <${tag}> 属性 ${name} 不允许包含 "<"。` };
      if (decoded === null) return { error: `标签 <${tag}> 属性 ${name} 包含无效 XML 实体。` };
      if (attrs.has(name)) return { error: `标签 <${tag}> 存在重复属性 ${name}。` };
      attrs.set(name, decoded); pos = valEnd + 1;
    }
    if (++count > DIAGRAM_LIMITS.maxElements) return { error: `SVG 元素数量超过上限（最多 ${DIAGRAM_LIMITS.maxElements} 个）。` };
    if (stack.length + 1 > DIAGRAM_LIMITS.maxDepth) return { error: `SVG 嵌套深度超过上限（最多 ${DIAGRAM_LIMITS.maxDepth} 层）。` };
    const node: XmlEl = { kind: "element", tag, attrs, children: [] };
    if (stack.length) stack.at(-1)!.children.push(node); else root = node;
    if (!selfClosing) stack.push(node);
  }
  return stack.length ? { error: `SVG 标签 <${stack.at(-1)!.tag}> 未闭合。` } : root?.tag === "svg" ? { root } : { error: "根元素必须为严格 XML 格式的 <svg>。" };
}

function parseTransform(raw: string | undefined, parent: Transform2D): Transform2D {
  if (!raw?.trim()) return parent;
  let cur: Transform2D = { ...parent };
  for (const [, fn, args] of raw.matchAll(/([A-Za-z]+)\s*\(([^)]*)\)/g)) {
    const n = parseNums(args!);
    if (n.some((v) => !Number.isFinite(v))) cur.rotated = true;
    else if (fn === "translate") cur = { ...cur, tx: cur.tx + cur.sx * (n[0] ?? 0), ty: cur.ty + cur.sy * (n[1] ?? 0) };
    else if (fn === "scale") cur = { ...cur, sx: cur.sx * (n[0] ?? 1), sy: cur.sy * (n[1] ?? n[0] ?? 1) };
    else if (fn === "matrix" && n.length === 6 && Math.abs(n[1]!) <= 1e-6 && Math.abs(n[2]!) <= 1e-6) {
      cur = { sx: cur.sx * n[0]!, sy: cur.sy * n[3]!, tx: cur.tx + cur.sx * n[4]!, ty: cur.ty + cur.sy * n[5]!, rotated: cur.rotated };
    } else cur.rotated = true;
  }
  return cur;
}

function parsePathGeometry(d: string, t: Transform2D): { points: Array<[number, number]>; segments: PathSeg[] } {
  const tokens = d.match(/[AaCcHhLlMmQqSsTtVvZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  const points: Array<[number, number]> = [], segments: PathSeg[] = [];
  let i = 0, cmd = "", cx = 0, cy = 0, sx = 0, sy = 0;
  const pushSeg = (x1: number, y1: number, x2: number, y2: number, straight: boolean) => {
    const [ax, ay] = applyPt(t, x1, y1), [bx, by] = applyPt(t, x2, y2);
    if (Number.isFinite(ax + ay + bx + by)) segments.push({ x1: ax, y1: ay, x2: bx, y2: by, straight });
  };
  while (i < tokens.length) {
    if (/^[A-Za-z]$/.test(tokens[i]!) && ((cmd = tokens[i++]!) === "Z" || cmd === "z")) {
      pushSeg(cx, cy, sx, sy, true); [cx, cy] = [sx, sy]; continue;
    }
    const u = cmd.toUpperCase(), arity = PATH_ARITY[u];
    const vals = arity ? Array.from({ length: arity }, () => Number.parseFloat(tokens[i++] ?? "NaN")) : [];
    if (!arity || vals.some((v) => !Number.isFinite(v))) break;
    const rel = cmd === cmd.toLowerCase(), rx = (v: number) => (rel ? cx + v : v), ry = (v: number) => (rel ? cy + v : v);
    const nx = u === "V" ? cx : rx(u === "H" ? vals[0]! : vals.at(-2)!), ny = u === "H" ? cy : ry(vals.at(-1)!);
    if (u === "C" || u === "S" || u === "Q") for (let k = 0; k < vals.length - 2; k += 2) points.push(applyPt(t, rx(vals[k]!), ry(vals[k + 1]!)));
    if (u === "M") [sx, sy, cmd] = [nx, ny, rel ? "l" : "L"]; else pushSeg(cx, cy, nx, ny, u === "L" || u === "H" || u === "V");
    points.push(applyPt(t, (cx = nx), (cy = ny)));
  }
  return { points, segments };
}

function estimateGlyphWidth(text: string, fontSize: number, isMono: boolean): number {
  let width = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    const wide = (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x3000 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xff01 && c <= 0xff60);
    width += fontSize * (wide ? 1 : isMono ? 0.64 : ch === " " ? 0.3 : /[A-ZMW@]/.test(ch) ? 0.68 : /[ilI1.,:;|!']/.test(ch) ? 0.32 : 0.56);
  }
  return width;
}

function estimateTextLines(el: XmlEl, defaultFontSize: number): string[] {
  if (!el.children.some((c) => c.kind === "element" && c.tag === "tspan")) return textContentOf(el).trim() ? [textContentOf(el).trim()] : [];
  const lines: string[] = [];
  let cur = "";
  for (const c of el.children) {
    if (c.kind === "text") cur += c.value;
    else if (c.tag === "tspan") {
      const dy = parseNum(c.attrs.get("dy")), content = textContentOf(c);
      cur = (c.attrs.has("x") || (dy !== undefined && Math.abs(dy) >= defaultFontSize * 0.4)) && cur.trim() ? (lines.push(cur.trim()), content) : cur + content;
    }
  }
  return cur.trim() ? [...lines, cur.trim()] : lines;
}

export function validateAndNormalizeDiagramSvg(rawSvg: string, options: DiagramValidationOptions = {}): DiagramValidationResult {
  const errors: DiagramIssue[] = [], warnings: DiagramIssue[] = [], autoFixed: string[] = [];
  const stats = { elements: 0, nodes: 0, connectors: 0, motionItems: 0 };
  const addL1 = (code: string, message: string) => void errors.push({ level: "L1", code, message });
  const pushL2 = (issue: DiagramIssue, forceWarn = false) => void (forceWarn || (options.allowGeometryWarnings && !options.strict) ? warnings : errors).push(issue);
  const pushL3 = (code: string, message: string) => void (options.strict ? errors : warnings).push({ level: "L3", code, message });
  const fail = (code?: string, message?: string): DiagramValidationResult => (code && message && addL1(code, message), { ok: false, autoFixed, errors, warnings, stats });

  if (typeof rawSvg !== "string" || !rawSvg.trim()) return fail("empty_svg", "SVG 内容不能为空。");
  const byteLength = new TextEncoder().encode(rawSvg).byteLength;
  if (byteLength > DIAGRAM_LIMITS.maxBytes) return fail("svg_too_large", `SVG 体积 ${byteLength} 字节超出上限（最大 ${DIAGRAM_LIMITS.maxBytes} 字节）。`);
  const parsed = parseStrictXmlSvg(rawSvg);
  if (!parsed.root) return fail("invalid_xml", parsed.error ?? "SVG XML 格式无效。");
  const root = parsed.root, vbNums = parseNums(root.attrs.get("viewBox") ?? "");
  const [vbX = NaN, vbY = NaN, vbW = NaN, vbH = NaN] = vbNums;
  if (vbNums.length !== 4 || vbNums.some((n) => !Number.isFinite(n)) || vbW < DIAGRAM_LIMITS.minWidth || vbW > DIAGRAM_LIMITS.maxWidth || vbH < DIAGRAM_LIMITS.minHeight || vbH > DIAGRAM_LIMITS.maxHeight) {
    return fail("invalid_viewbox", `根 <svg> 必须声明有效 viewBox="minX minY W H"（宽 ${DIAGRAM_LIMITS.minWidth}–${DIAGRAM_LIMITS.maxWidth}，高 ${DIAGRAM_LIMITS.minHeight}–${DIAGRAM_LIMITS.maxHeight}）。`);
  }

  const ids = new Set<string>(), motionMode: DiagramMotionMode = options.motion ?? "none";
  let usesThemeVars = false, hasHardcodedColors = false;
  const isInternalId = (ref: string) => INTERNAL_ID_RE.test(ref) && ids.has(ref.slice(1));
  const checkUrlRefs = (raw: string, code: string, label: string) => {
    for (const m of raw.matchAll(URL_REF_RE)) {
      const ref = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (!isInternalId(ref)) addL1(code, `${label}中的 url(${ref}) 必须指向本文档内已定义的 #id。`);
    }
  };
  const validateCss = (css: string, isSheet: boolean) => {
    if (css.includes("var(--d-")) usesThemeVars = true;
    if (FORBIDDEN_CSS_RE.test(css) || REMOTE_SCHEME_RE.test(css)) return addL1("unsafe_css", "SVG 样式包含禁止的转义、@import、外链或危险表达式。");
    if (isSheet && FORBIDDEN_SELECTOR_RE.test(css.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\{[^}]*\}/g, "\n"))) addL1("unsafe_css_selector", "SVG 内嵌 <style> 不允许覆盖 html、body、*、:root 或 Kulo 容器样式。");
    checkUrlRefs(css, "unsafe_css_url", "SVG 样式");
  };
  const collectIds = (el: XmlEl) => {
    stats.elements++;
    const id = el.attrs.get("id")?.trim();
    if (id) { if (id.startsWith("kulo-diagram-")) addL1("reserved_id", `ID "${id}" 使用了保留前缀 kulo-diagram-。`); ids.add(id); }
    for (const c of el.children) if (c.kind === "element") collectIds(c);
  };
  collectIds(root);

  const sanitizeTree = (el: XmlEl) => {
    if (!ALLOWED_TAGS.has(el.tag)) return addL1("disallowed_tag", `SVG 不允许使用 <${el.tag}> 元素。`);
    if (el.tag === "title" || el.tag === "desc" || el.tag === "style") {
      if (el.children.some((c) => c.kind === "element")) return addL1(el.tag === "style" ? "unsafe_style_children" : "unsafe_metadata_children", `<${el.tag}> 内不能嵌套子标签。`);
      const txt = textContentOf(el), clean = txt.replace(/[<>]/g, "").trim();
      if (el.tag === "style") validateCss(txt, true); else el.children = clean ? [{ kind: "text", value: clean }] : [];
    }
    const nextAttrs = new Map<string, string>();
    for (const [key, val] of el.attrs) {
      const lower = key.toLowerCase();
      if (lower === "xmlns:xlink") continue;
      if (lower.startsWith("on") || FORBIDDEN_ATTRS.has(lower)) addL1("unsafe_attribute", `元素 <${el.tag}> 不允许使用属性 ${key}。`);
      else if (lower === "xlink:href" || lower === "href") {
        const t = val.trim();
        if (!HREF_TAGS.has(el.tag)) addL1("disallowed_href", `元素 <${el.tag}> 不允许携带 ${key} 引用。`);
        else if (!isInternalId(t)) addL1("unsafe_href", `<${el.tag} ${key}="${t}"> 必须引用本文档内已定义的 #id。`);
        else nextAttrs.set("href", t);
      } else if (lower.startsWith("xlink:")) addL1("unsafe_xlink", `不支持的属性 ${key}。`);
      else if (lower === "style") (validateCss(val, false), nextAttrs.set("style", val));
      else if (PAINT_ATTRS.has(lower)) {
        if (val.includes("var(--d-")) usesThemeVars = true; else if (/#[0-9a-f]{3,8}\b|rgba?\(/i.test(val)) hasHardcodedColors = true;
        if (REMOTE_SCHEME_RE.test(val) || val.includes("\\")) addL1("unsafe_paint_ref", `属性 ${key} 包含禁止的外链或转义。`);
        else (checkUrlRefs(val, "unsafe_paint_url", `属性 ${key} `), nextAttrs.set(key, val));
      } else if (REMOTE_SCHEME_RE.test(val) && !TEXT_SAFE_ATTRS.has(lower)) addL1("unsafe_url_value", `属性 ${key} 不允许包含外部链接或脚本协议。`);
      else nextAttrs.set(key, val);
    }
    if (motionMode !== "none" && nextAttrs.has("data-step") && !nextAttrs.has("data-motion-item")) nextAttrs.set("data-motion-item", "true");
    if (nextAttrs.has("data-motion-item")) {
      const step = Number(nextAttrs.get("data-step") ?? "NaN");
      if (++stats.motionItems && motionMode !== "none" && (!Number.isInteger(step) || step < 1 || step > DIAGRAM_LIMITS.maxMotionStep)) {
        addL1("invalid_motion_step", `data-motion-item 必须携带 1–${DIAGRAM_LIMITS.maxMotionStep} 的整数 data-step。`);
      }
    }
    el.attrs = nextAttrs;
    for (const c of el.children) if (c.kind === "element") sanitizeTree(c);
  };
  sanitizeTree(root);
  if (motionMode !== "none" && stats.motionItems > DIAGRAM_LIMITS.maxMotionItems) addL1("too_many_motion_items", `分步动画标记数量超出上限（最多 ${DIAGRAM_LIMITS.maxMotionItems} 个）。`);
  if (errors.length) return fail();

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, paintOrder = 0;
  const addBounds = (x1: number, y1: number, x2: number, y2: number, rotated = false) => {
    if (!rotated && Number.isFinite(x1 + y1 + x2 + y2)) [minX, minY, maxX, maxY] = [Math.min(minX, x1), Math.min(minY, y1), Math.max(maxX, x2), Math.max(maxY, y2)];
  };
  const applyBox = (t: Transform2D, x: number, y: number, w: number, h: number): Box => {
    const [x1, y1] = applyPt(t, x, y), [x2, y2] = applyPt(t, x + w, y + h);
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
  };
  type PaintRect = Box & { index: number; stroked: boolean; rotated: boolean };
  const nodeRects: PaintRect[] = [], maskRects: PaintRect[] = [], connectors: Array<{ seg: PathSeg; radial: boolean }> = [];
  const paintTexts: Array<{ x: number; y: number; lines: string[]; fontSize: number; isMono: boolean; rotated: boolean }> = [];

  const walkGeometry = (el: XmlEl, parentT: Transform2D, inDefs: boolean) => {
    const nextInDefs = inDefs || NON_PAINTED.has(el.tag), t = parseTransform(el.attrs.get("transform"), parentT);
    if (!nextInDefs) {
      const order = paintOrder++, num = (k: string) => parseNum(el.attrs.get(k));
      const hasArrow = Boolean(el.attrs.get("marker-end") || el.attrs.get("marker-start"));
      const radial = el.attrs.get("data-radial") === "true" || Boolean(el.attrs.get("class")?.includes("spoke"));
      if (el.tag === "rect") {
        const rawW = el.attrs.get("width"), rawH = el.attrs.get("height"), w = parseNum(rawW), h = parseNum(rawH);
        const box = w !== undefined && h !== undefined && w > 0 && h > 0 ? applyBox(t, num("x") ?? 0, num("y") ?? 0, w, h) : undefined;
        const isBg = !box || rawW === "100%" || rawH === "100%" || (Math.abs(box.x - vbX) <= 2 && Math.abs(box.y - vbY) <= 2 && Math.abs(box.w - vbW) <= 4 && Math.abs(box.h - vbH) <= 4);
        if (box && !isBg) {
          addBounds(box.x, box.y, box.x + box.w, box.y + box.h, t.rotated);
          const stroke = el.attrs.get("stroke"), stroked = Boolean(stroke && stroke !== "none");
          if (box.w >= 60 && box.h >= 40) (nodeRects.push({ index: order, ...box, stroked, rotated: t.rotated }), stroked && stats.nodes++);
          else if (!stroked && box.w >= 20 && box.w <= 220 && box.h >= 8 && box.h <= 22) maskRects.push({ index: order, ...box, stroked: false, rotated: t.rotated });
        }
      } else if (el.tag === "circle" || el.tag === "ellipse") {
        const rx = num(el.tag === "circle" ? "r" : "rx") ?? 0, ry = el.tag === "circle" ? rx : (num("ry") ?? 0);
        const b = rx > 0 && ry > 0 ? applyBox(t, (num("cx") ?? 0) - rx, (num("cy") ?? 0) - ry, rx * 2, ry * 2) : undefined;
        if (b) addBounds(b.x, b.y, b.x + b.w, b.y + b.h, t.rotated);
      } else if (el.tag === "line" || el.tag === "polyline" || el.tag === "polygon" || (el.tag === "path" && el.attrs.get("d"))) {
        const geom = el.tag === "path" ? parsePathGeometry(el.attrs.get("d")!, t) : (() => {
          const pts: Array<[number, number]> = el.tag === "line" ? [applyPt(t, num("x1") ?? 0, num("y1") ?? 0), applyPt(t, num("x2") ?? 0, num("y2") ?? 0)] : [];
          if (el.tag !== "line") for (let ns = parseNums(el.attrs.get("points") ?? ""), k = 0; k + 1 < ns.length; k += 2) if (Number.isFinite(ns[k]! + ns[k + 1]!)) pts.push(applyPt(t, ns[k]!, ns[k + 1]!));
          return { points: pts, segments: pts.slice(0, -1).map(([x1, y1], k) => ({ x1, y1, x2: pts[k + 1]![0], y2: pts[k + 1]![1], straight: true })) };
        })();
        for (const [px, py] of geom.points) addBounds(px, py, px, py, t.rotated);
        if (hasArrow) (stats.connectors++, geom.segments.forEach((seg) => seg.straight && connectors.push({ seg, radial })));
      } else if (el.tag === "text") {
        const x = num("x"), y = num("y"), fontSize = num("font-size") ?? 13, lines = estimateTextLines(el, fontSize);
        if (x !== undefined && y !== undefined && lines.length) {
          const isMono = (el.attrs.get("font-family") ?? "").toLowerCase().includes("mono");
          const [ax, ay] = applyPt(t, x, y), scaledFont = fontSize * Math.abs(t.sx), lineH = fontSize * Math.abs(t.sy);
          const maxW = Math.max(...lines.map((l) => estimateGlyphWidth(l, scaledFont, isMono))), anchor = el.attrs.get("text-anchor") ?? "start";
          const x1 = anchor === "middle" ? ax - maxW / 2 : anchor === "end" ? ax - maxW : ax;
          addBounds(x1, ay - lineH, x1 + maxW, ay + Math.max(0, lines.length * lineH * 1.25 - lineH), t.rotated);
          paintTexts.push({ x: ax, y: ay, lines, fontSize: scaledFont, isMono, rotated: t.rotated });
        }
      }
    }
    for (const c of el.children) if (c.kind === "element") walkGeometry(c, t, nextInDefs);
  };
  walkGeometry(root, IDENTITY, false);

  let finalVb: [number, number, number, number] = [vbX, vbY, vbW, vbH];
  if (Number.isFinite(minX)) {
    const pad = DIAGRAM_LIMITS.silentPaddingPx;
    const oL = Math.max(0, vbX - minX), oT = Math.max(0, vbY - minY), oR = Math.max(0, maxX - vbX - vbW), oB = Math.max(0, maxY - vbY - vbH);
    const maxOver = Math.max(oL, oT, oR, oB);
    if (maxOver > 4) {
      const nx = oL > 4 ? Math.floor(minX - pad) : vbX, ny = oT > 4 ? Math.floor(minY - pad) : vbY;
      const nw = (oR > 4 ? Math.ceil(maxX + pad) : vbX + vbW) - nx, nh = (oB > 4 ? Math.ceil(maxY + pad) : vbY + vbH) - ny;
      if (maxOver <= DIAGRAM_LIMITS.silentOverflowMaxPx && nw <= DIAGRAM_LIMITS.maxWidth && nh <= DIAGRAM_LIMITS.maxHeight) {
        root.attrs.set("viewBox", (finalVb = [nx, ny, nw, nh]).join(" "));
        autoFixed.push(`viewBox 已静默外扩为 "${finalVb.join(" ")}" 以避免轻微裁边`);
      } else pushL2({ level: "L2", code: "viewbox_overflow", message: `图形严重超出 viewBox（最大越界 ${Math.round(maxOver)}px），请缩小布局或扩大 viewBox。` });
    }
  }
  for (const m of maskRects) {
    const b = m.rotated ? undefined : nodeRects.find((n) => !n.rotated && n.index > m.index && m.x < n.x + n.w - 1 && m.x + m.w > n.x + 1 && m.y < n.y + n.h - 1 && m.y + m.h > n.y + 1 && !(m.x >= n.x - 2 && m.y >= n.y - 2 && m.x + m.w <= n.x + n.w + 2 && m.y + m.h <= n.y + n.h + 2));
    if (b) pushL2({ level: "L2", code: "mask_clipped_by_later_node", message: `标签遮罩 (${Math.round(m.x)},${Math.round(m.y)}) 被后绘制的节点 (${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.w)}×${Math.round(b.h)}) 遮挡，请先画连线和遮罩，或调整标签位置。` });
  }
  for (const txt of paintTexts) {
    const enc = nodeRects.filter((n) => !n.rotated && txt.x >= n.x - 4 && txt.x <= n.x + n.w + 4 && txt.y >= n.y && txt.y <= n.y + n.h + 4).sort((a, b) => a.w * a.h - b.w * b.h)[0];
    const maxLineW = enc ? Math.max(...txt.lines.map((l) => estimateGlyphWidth(l, txt.fontSize, txt.isMono))) : 0;
    const innerW = enc ? Math.max(24, enc.w - 12) : Infinity;
    if (maxLineW > innerW * 1.3) pushL2({ level: txt.rotated ? "L3" : "L2", code: "text_overflow_node", message: `文字 "${txt.lines[0]!.slice(0, 20)}" 估算宽度 ${Math.round(maxLineW)}px 严重超出节点内宽 ${Math.round(innerW)}px，请加宽节点框、缩短文案或拆分多行 <tspan>。` }, txt.rotated);
  }
  if (stats.nodes > DIAGRAM_LIMITS.budgetNodes) pushL3("node_budget", `节点数 ${stats.nodes} 超出推荐上限 ${DIAGRAM_LIMITS.budgetNodes}，建议精简或拆分图示。`);
  if (stats.connectors > DIAGRAM_LIMITS.budgetConnectors) pushL3("connector_budget", `连线数 ${stats.connectors} 超出推荐上限 ${DIAGRAM_LIMITS.budgetConnectors}。`);
  const onEdge = (d: number, v: number, a: number, b: number, p1: number, p2: number, lo: number, hi: number) =>
    d <= 1 && (Math.abs(v - a) <= 1 || Math.abs(v - b) <= 1) && Math.min(p1, p2) < hi - 4 && Math.max(p1, p2) > lo + 4;
  for (const { seg, radial } of connectors) {
    if (radial) continue;
    const dx = Math.abs(seg.x2 - seg.x1), dy = Math.abs(seg.y2 - seg.y1), dist = Math.hypot(dx, dy);
    if (dist > 12 && dx > 1.5 && dy > 1.5) { pushL3("diagonal_connector", `存在斜线连线 (${Math.round(seg.x1)},${Math.round(seg.y1)})→(${Math.round(seg.x2)},${Math.round(seg.y2)})，建议使用直角折线或圆角转角。`); break; }
    const onBorder = dist >= 12 ? nodeRects.find((n) => n.stroked && !n.rotated && (onEdge(dy, seg.y1, n.y, n.y + n.h, seg.x1, seg.x2, n.x, n.x + n.w) || onEdge(dx, seg.x1, n.x, n.x + n.w, seg.y1, seg.y2, n.y, n.y + n.h))) : undefined;
    if (onBorder) pushL3("connector_on_border", `连线紧贴节点 (${Math.round(onBorder.x)},${Math.round(onBorder.y)}) 边框，容易被节点遮挡。`);
  }
  if (hasHardcodedColors && !usesThemeVars) warnings.push({ level: "L3", code: "hardcoded_colors", message: "建议使用 var(--d-paper/--d-ink/--d-muted/--d-rule/--d-accent) 语义色变量以完美适配浅色与深色主题。" });
  if (errors.length) return fail();

  const slug = `d-${(options.title ?? "diagram").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "figure"}`;
  const titleId = `${slug}-title`, descId = `${slug}-desc`;
  root.attrs.set("xmlns", "http://www.w3.org/2000/svg").set("role", "img").set("aria-labelledby", `${titleId} ${descId}`);
  root.attrs.delete("width"); root.attrs.delete("height");
  const pickMeta = (tag: string, explicit: string | undefined, fallback: string, limit: number) => {
    const existing = root.children.find((c): c is XmlEl => c.kind === "element" && c.tag === tag);
    return (explicit?.trim() || (existing ? textContentOf(existing) : fallback)).replace(/[<>]/g, "").slice(0, limit);
  };
  const titleText = pickMeta("title", options.title, "图示", 120), descText = pickMeta("desc", options.description, titleText, 600);
  root.children = [
    { kind: "element", tag: "title", attrs: new Map([["id", titleId]]), children: [{ kind: "text", value: titleText }] },
    { kind: "element", tag: "desc", attrs: new Map([["id", descId]]), children: [{ kind: "text", value: descText }] },
    ...root.children.filter((c) => !(c.kind === "element" && (c.tag === "title" || c.tag === "desc"))),
  ];
  return { ok: true, svg: serializeXml(root), width: Math.round(finalVb[2]), height: Math.round(finalVb[3]), viewBox: finalVb, autoFixed, errors, warnings, stats };
}

/** Extract inline <svg> fragments from an HTML document for report-level validation. */
export function extractInlineSvgsFromHtml(html: string): string[] {
  const results: string[] = [], lower = html.toLowerCase();
  const isSvgOpen = (idx: number) => !lower[idx + 4] || /[\s>/]/.test(lower[idx + 4]!);
  for (let pos = 0, start = 0; (start = lower.indexOf("<svg", pos)) >= 0;) {
    if (!isSvgOpen(start)) { pos = start + 4; continue; }
    let depth = 0, cursor = start, end = -1;
    for (let open = 0, close = 0; (close = lower.indexOf("</svg>", cursor)) >= 0;) {
      if ((open = lower.indexOf("<svg", cursor)) >= 0 && open < close && isSvgOpen(open)) [depth, cursor] = [depth + 1, open + 4];
      else if (((cursor = close + 6), --depth <= 0)) { end = cursor; break; }
    }
    if (end <= start) break;
    results.push(html.slice(start, (pos = end)));
  }
  return results;
}
