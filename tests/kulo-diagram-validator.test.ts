import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  CANONICAL_DIAGRAM_BRIDGE_SCRIPT as BRIDGE,
  CANONICAL_DIAGRAM_BRIDGE_SCRIPT_SHA256 as BRIDGE_SHA,
  DIAGRAM_DEFAULT_DARK_VARS as DARK_VARS,
  HTML_DIAGRAM_BROWSER_CSP, HTML_DIAGRAM_CSP,
  diagramDisplayName, diagramTitleFromName, extractInlineSvgsFromHtml,
  htmlDiagramBrowserDocument, validateAndNormalizeDiagramSvg as validateSvg,
  wrapInlineDiagramDocument, type ChatAttachment,
} from "@kulo/protocol";
import { buildStandaloneDiagramCheckerSource } from "../packages/hub/scripts/sync-diagram-checker.mjs";
import { inspectAssetContent } from "../packages/hub/src/asset-inspection.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { createHubFixture, textTurn, toolTurn, type ScriptedFn } from "./helpers/hub-harness.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

const { parseHTML } = createRequire(new URL("../packages/hub/package.json", import.meta.url))(
  "linkedom",
) as { parseHTML: (h: string) => { document: Document } };
const SVG = [
  '<svg viewBox="0 0 640 240"><defs>',
  '<marker id="a" viewBox="0 0 8 6" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">',
  '<polygon points="0 0,8 3,0 6" fill="var(--d-muted)"/></marker>',
  '<linearGradient id="g" x1="0" y1="0" x2="1" y2="0">',
  '<stop offset="0%" stop-color="var(--d-accent-tint)"/></linearGradient>',
  '<clipPath id="c"><rect x="40" y="80" width="140" height="56" rx="6"/></clipPath></defs>',
  '<path d="M 180 108 L 280 108 Q 288 108 288 116 L 288 140 L 420 140"',
  ' fill="none" stroke="var(--d-muted)" marker-end="url(#a)"/>',
  '<rect x="200" y="88" width="60" height="16" rx="2" fill="var(--d-paper)"/>',
  '<text x="230" y="100" text-anchor="middle" font-size="11">请求</text>',
  '<g transform="translate(40,80)">',
  '<rect x="0" y="0" width="140" height="56" rx="6" fill="url(#g)" stroke="var(--d-accent)"/>',
  '<text x="70" y="24" text-anchor="middle" font-size="13">',
  '<tspan x="70" dy="0">订单创建</tspan><tspan x="70" dy="18">Web</tspan></text></g>',
  '<rect x="420" y="112" width="160" height="56" rx="6" fill="var(--d-paper)" stroke="var(--d-ink)"/>',
  '<text x="500" y="144" text-anchor="middle" font-size="13">支付确认</text></svg>',
].join("");

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) =>
    path.basename(String(f)) === ".env" ? false : ex(f),
  );
});
afterEach(() => vi.restoreAllMocks());

const diagHub = (respond: ScriptedFn, http = false) =>
  createHubFixture({ prefix: "kulo-diag-", provider: "diagram-test", enableLocalEnv: true, http, respond });

describe("diagram validator, CSP pinning, and standalone script parity", () => {
  it("pins bridge SHA-256 CSP, wraps docs, and normalizes titles", () => {
    const sha = createHash("sha256").update(BRIDGE, "utf8").digest("base64");
    expect(BRIDGE_SHA).toBe(sha);
    expect(HTML_DIAGRAM_CSP).toContain(`script-src 'sha256-${sha}'`);
    expect(HTML_DIAGRAM_CSP).toContain("sandbox allow-scripts");
    expect(HTML_DIAGRAM_CSP).not.toMatch(/allow-forms|allow-same-origin|script-src[^;]*unsafe-inline/);
    expect(HTML_DIAGRAM_BROWSER_CSP).toContain(`script-src 'sha256-${sha}'`);
    expect(HTML_DIAGRAM_BROWSER_CSP).toContain("frame-src about:");

    const wrapped = wrapInlineDiagramDocument({ title: "订单流程", svg: SVG, motion: "none" });
    expect(wrapped.match(/<!doctype html>/gi)).toHaveLength(1);
    expect(wrapped).toContain(`<script>${BRIDGE}</script>`);
    expect(wrapped).not.toContain('<div class="kulo-diagram-controls"');
    const bDoc = htmlDiagramBrowserDocument(wrapped, "订单流程.html");
    expect(bDoc).toContain('sandbox="allow-scripts"');
    expect(bDoc).not.toContain("allow-forms");
    expect(bDoc).toContain("color-scheme:light dark");

    expect(diagramDisplayName("订单状态流转图")).toBe("订单状态流转图.html");
    expect(diagramDisplayName("系统架构/v2.html")).toBe("系统架构 v2.html");
    expect(diagramTitleFromName("订单状态流转图.html")).toBe("订单状态流转图");
    const longD = diagramDisplayName("甲".repeat(200));
    expect([longD.endsWith(".html"), Array.from(longD).length <= 125]).toEqual([true, true]);
  });

  it.each([
    '<title><style><!--</style><a href="https://e.test">x</a>' +
      '<img src="https://e.test/x" onerror="alert(1)">--></style></title>',
    "<script>alert(1)</script>",
    '<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
    '<a href="https://e.test"><rect x="1" y="1" width="8" height="4"/></a>',
    '<image href="https://e.test/a.png" width="5" height="5"/>',
    '<rect x="1" y="1" width="8" height="4" onload="alert(1)"/>',
    '<style>@\\69mport "https://e.test/a.css";</style>',
    "<style>body { display: none; }</style>",
    "<style>.x { fill: url(https://e.test/x); }</style>",
    '<animate attributeName="x" from="0" to="10" dur="1s"/>',
  ])("blocks L1 SVG XSS/mXSS/unsafe payload (%#)", (inner) => {
    const res = validateSvg(`<svg viewBox="0 0 320 200">${inner}</svg>`, { allowGeometryWarnings: true });
    expect([res.ok, res.errors.some((e) => e.level === "L1")]).toEqual([false, true]);
  });

  it("normalizes SVG tags/xlink and enforces geometry rules", () => {
    const res = validateSvg(
      SVG.replace("</svg>", '<use xlink:href="#c"/></svg>'),
      { title: "架构图", description: "描述" },
    );
    expect(res).toMatchObject({ ok: true, width: 640, height: 240 });
    for (const tok of ["<linearGradient ", "<clipPath ", 'href="#c"', 'role="img"', "<title id=", "<desc id="]) {
      expect(res.svg).toContain(tok);
    }
    expect(res.svg).not.toContain("xlink:href");

    const box = (x: number, y: number, w: number, h: number) =>
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="var(--d-paper)" stroke="var(--d-ink)"/>`;
    const fixed = validateSvg(`<svg viewBox="0 0 400 200">${box(330, 60, 90, 60)}</svg>`, { title: "轻微越界" });
    expect([fixed.ok, fixed.autoFixed.length > 0, fixed.width > 400]).toEqual([true, true, true]);

    const overTxt =
      `${box(40, 60, 80, 56)}<text x="80" y="92" text-anchor="middle" font-size="14">` +
      "这是一段超级长的节点标题文字肯定溢出</text>";
    const clipMask = '<rect x="110" y="70" width="60" height="16" fill="var(--d-paper)"/>' + box(120, 50, 120, 60);
    for (const [body, code] of [
      [box(420, 60, 120, 60), "viewbox_overflow"],
      [clipMask, "mask_clipped_by_later_node"],
      [overTxt, "text_overflow_node"],
    ] as const) {
      const r = validateSvg(`<svg viewBox="0 0 400 200">${body}</svg>`);
      expect([r.ok, r.errors.some((e) => e.code === code)], code).toEqual([false, true]);
    }
    expect(validateSvg(`<svg viewBox="0 0 400 200">${overTxt}</svg>`, { allowGeometryWarnings: true }).ok)
      .toBe(true);
  });

  it("keeps check-diagram.mjs synced, zero-external-import, and runnable", () => {
    const compiled = fs.readFileSync(path.resolve("packages/protocol/dist/diagram-validator.js"), "utf8");
    const script = path.resolve("packages/hub/skills/diagram-design/scripts/check-diagram.mjs");
    const actual = fs.readFileSync(script, "utf8");
    expect(actual).toBe(buildStandaloneDiagramCheckerSource(compiled));
    expect(actual).not.toMatch(/from\s+["'](?!node:)/);

    const rep = path.join(useTempDir("kulo-chk-"), "report.html");
    const html = `<!doctype html><html><body>${SVG}</body></html>`;
    expect(extractInlineSvgsFromHtml(html)).toHaveLength(1);
    fs.writeFileSync(rep, html, "utf8");
    const out = execFileSync(process.execPath, [script, "--strict", rep], { encoding: "utf8" });
    expect(JSON.parse(out)).toMatchObject({
      ok: true, results: [expect.objectContaining({ svgCount: 1, ok: true })],
    });
  });

  it("executes bridge step playback, theme sync, and reduced motion", () => {
    const stepSvg = [
      '<svg viewBox="0 0 600 180">',
      '<g data-step="1"><rect x="20" y="50" width="140" height="60"/></g>',
      '<g data-step="2"><rect x="220" y="50" width="140" height="60"/></g>',
      '<g data-step="3"><rect x="420" y="50" width="140" height="60"/></g></svg>',
    ].join("");
    const val = validateSvg(stepSvg, { title: "分步演示", motion: "step" });
    expect([val.ok, val.stats.motionItems, val.svg?.includes('data-motion-item="true"')])
      .toEqual([true, 3, true]);

    const { document } = parseHTML(
      wrapInlineDiagramDocument({ title: "分步演示", svg: val.svg!, motion: "step" }),
    );
    const root = document.getElementById("kulo-diagram-root")!;
    root.getBoundingClientRect = () => ({
      height: 240, width: 600, top: 0, left: 0, right: 600, bottom: 240, x: 0, y: 0, toJSON: () => ({}),
    });
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const posted: unknown[] = [];
    const parent = { postMessage: (m: unknown) => posted.push(m) };
    const win = {
      parent,
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      addEventListener: (t: string, fn: (e: unknown) => void) => {
        const list = listeners.get(t) ?? [];
        list.push(fn);
        listeners.set(t, list);
      },
    };
    vm.runInContext(
      BRIDGE,
      vm.createContext({ window: win, document, requestAnimationFrame: (fn: () => void) => fn(), setTimeout, clearTimeout }),
    );

    const status = root.querySelector("[data-motion-status]")!;
    const ctrls = root.querySelector("[data-motion-controls]") as HTMLElement;
    const items = Array.from(root.querySelectorAll("[data-motion-item]"));
    const vis = () => items.map((e) => e.getAttribute("data-motion-visible"));
    const prev = ctrls.querySelector('[data-motion-action="prev"]') as HTMLButtonElement;
    const next = ctrls.querySelector('[data-motion-action="next"]') as HTMLButtonElement;
    const theme = (t: string, rm: boolean, locale: string) => {
      const data = {
        type: "kulo:diagram-theme", theme: t, reduceMotion: rm, expanded: false, locale, vars: DARK_VARS,
      };
      for (const fn of listeners.get("message") ?? []) fn({ source: parent, data });
    };

    expect([status.textContent, next.disabled, vis()]).toEqual(["第 3 / 3 步", true, ["true", "true", "true"]]);
    prev.click();
    prev.click();
    expect([status.textContent, vis()]).toEqual(["第 1 / 3 步", ["true", "false", "false"]]);
    next.click();
    expect([status.textContent, vis()]).toEqual(["第 2 / 3 步", ["true", "true", "false"]]);

    theme("dark", false, "en");
    expect([
      document.documentElement.dataset.theme,
      document.documentElement.style.getPropertyValue("--d-paper"),
      status.textContent, prev.textContent, vis(),
    ]).toEqual(["dark", DARK_VARS["--d-paper"], "Step 2 / 3", "Prev", ["true", "true", "false"]]);

    theme("dark", true, "zh");
    expect([
      document.documentElement.dataset.reduceMotion, ctrls.hidden,
      root.classList.contains("motion-ready"), vis(),
    ]).toEqual(["true", true, false, ["true", "true", "true"]]);

    theme("light", false, "zh");
    expect([ctrls.hidden, root.classList.contains("motion-ready")]).toEqual([false, true]);
    expect(posted.some((m) => (m as { type?: string })?.type === "kulo:diagram-ready")).toBe(true);
  });
});

describe("Hub inline diagram publication, CSP, privacy, and isolation", () => {
  it("publishes inline diagram, isolates files, serves CSP, and hides from Settings", async () => {
    let step = 0;
    const f = await diagHub(() => {
      step += 1;
      if (step === 1) return toolTurn("kulo_skill_read", { id: "diagram-design" });
      if (step === 2) {
        return fauxAssistantMessage([
          fauxText("先说结论：订单流向支付确认。"),
          fauxToolCall("kulo_ui_diagram", {
            title: "订单状态流转图", svg: SVG,
            fallback_text: "订单创建 -> 支付确认（两阶段状态机摘要）",
            caption: "主链路状态示意", motion: "none",
          }),
        ], { stopReason: "toolUse" });
      }
      return textTurn("如图所示。");
    }, true);
    const topic = await f.hub.createTopic("架构讨论");
    await (await f.hub.sendUserMessage("画流转图", { topicId: topic.id })).wait(BACKGROUND_CONTEXT);

    const msgs = (await f.hub.getTopicView(topic.id)).messages.filter((m) => m.role === "assistant");
    const dMsg = msgs.find((m) => m.parts?.some((p) => "asset" in p && p.asset?.presentation === "diagram"));
    expect(dMsg?.responseId).toBeDefined();
    expect(msgs.filter((m) => m.responseId === dMsg!.responseId).length).toBeGreaterThanOrEqual(2);
    const part = dMsg!.parts!.find((p) => "asset" in p && p.asset?.presentation === "diagram") as {
      assetId: string; asset: ChatAttachment; fallbackText?: string; caption?: string;
    };
    expect(part.asset).toMatchObject({
      name: "订单状态流转图.html", presentation: "diagram", diagramMotion: "none", width: 640, height: 240,
    });
    expect([part.fallbackText, part.caption])
      .toEqual(["订单创建 -> 支付确认（两阶段状态机摘要）", "主链路状态示意"]);
    expect((await f.hub.listTopicFiles(topic.id)).items.some((i) => i.asset.id === part.assetId)).toBe(false);
    expect((await f.hub.searchConversations({ query: "两阶段状态机摘要", topicId: topic.id })).items.length)
      .toBeGreaterThan(0);

    const prev = await f.api!.get(`/api/uploads/${part.assetId}/preview`);
    expect([prev.status, prev.headers.get("content-security-policy"), prev.text.match(/<!doctype html>/gi)?.length])
      .toEqual([200, HTML_DIAGRAM_CSP, 1]);
    expect(prev.text).toContain("订单创建");

    const view = await f.api!.get(`/api/uploads/${part.assetId}/view`);
    expect([view.status, view.headers.get("content-security-policy")]).toEqual([200, HTML_DIAGRAM_BROWSER_CSP]);
    expect([view.text.includes('sandbox="allow-scripts"'), view.text.includes("allow-forms")]).toEqual([true, false]);

    const spoof = await f.api!.request("POST", "/api/uploads?name=evil.html&presentation=diagram", {
      headers: { "content-type": "text/html" },
      binary: Buffer.from("<!doctype html><script>alert(1)</script>"),
    });
    expect(spoof.status).toBe(400);

    const before = f.scripted!.calls.length;
    const sCtx = {
      module: "connections" as const, hasUnsavedChanges: false,
      appearance: "light" as const, clientId: "diag-set",
    };
    f.hub.settingsAssistant.updateContext(sCtx);
    await f.hub.settingsAssistant.send("查看设置", sCtx, "diag-set-msg");
    await waitFor(async () =>
      !(await f.hub.settingsAssistant.getSnapshot()).live.busy && f.scripted!.calls.length > before,
    );
    const sReq = f.scripted!.calls.at(-1)!.ctx;
    expect((sReq.tools ?? []).map((t) => t.name)).not.toContain("kulo_ui_diagram");
    const skills = sReq.messages
      .flatMap((m) => (m.role === "system" && m.sections?.kulo_skills ? [m.sections.kulo_skills] : []))
      .join("\n");
    expect(skills).not.toContain("diagram-design");
  });

  it("redacts secrets, blocks malformed SVG, and adds offset=0 diagramSummary", async () => {
    const secret = "sk-ant-api03-SUPERSECRET1234567890ABCDEF";
    let step = 0;
    const f = await diagHub(() => {
      step += 1;
      if (step === 1) return toolTurn("tool_search", { query: "kulo_ui_diagram", limit: 3 });
      if (step === 2) {
        return toolTurn("kulo_ui_diagram", {
          title: "非法", svg: '<svg viewBox="0 0 400 200"><script>alert(1)</script></svg>', fallback_text: "bad",
        });
      }
      if (step === 3) {
        return toolTurn("kulo_ui_diagram", {
          title: "脱敏图", svg: SVG.replace("订单创建", `Key ${secret}`), fallback_text: `密钥 ${secret}`,
        });
      }
      return textTurn("已修正。");
    });
    const topic = await f.hub.createTopic("脱敏检查");
    await (await f.hub.sendUserMessage("画图", { topicId: topic.id })).wait(BACKGROUND_CONTEXT);

    const diagrams = (await f.hub.getTopicView(topic.id)).messages
      .flatMap((m) => (m.parts ?? []).filter((p) => "asset" in p && p.asset?.presentation === "diagram"));
    expect(diagrams).toHaveLength(1);
    const part = diagrams[0] as { assetId: string; fallbackText?: string };
    expect(part.fallbackText).not.toContain(secret);
    const stored = f.hub.uploads.readUploadBytes(f.hub.uploads.getUpload(part.assetId)!).toString("utf8");
    expect(stored).not.toContain(secret);

    const up = new KuloUploadStore(useTempDir("kulo-insp-diag-"));
    const html = `<!doctype html><html><body><h1>报告</h1>${SVG}<p>尾</p></body></html>`;
    const att = up.saveUpload({ name: "report.html", mimeType: "text/html", bytes: Buffer.from(html, "utf8") });
    const d0 = inspectAssetContent({ assetId: att.id, offset: 0, limit: 40 }, up).details as Record<string, unknown>;
    expect(d0).toMatchObject({ text: html.slice(0, 40), nextOffset: 40, diagramSummary: { svgCount: 1, passed: 1 } });
    const d1 = inspectAssetContent({ assetId: att.id, offset: 40, limit: 40 }, up).details as Record<string, unknown>;
    expect([d1.text, d1.diagramSummary]).toEqual([html.slice(40, 80), undefined]);
  });
});
