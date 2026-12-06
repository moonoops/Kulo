import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactNode } from "react";
import { renderToStaticMarkup as ssr } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchShell as Shell, type WindowSizeClass as SC, type WorkbenchRailResizeConfig as RC } from "./workbench-shell";

afterEach(() => vi.unstubAllGlobals());
type X = { settingsMode?: boolean; rightResize?: RC; rightHeaderActions?: ReactNode };
const [W, EX, AH, IN, DC] = ["--kulo-rail-custom-width", "expanded", 'aria-hidden="true"', 'inert=""', 'data-collapsed="true"'] as const;
const al = (s: string) => `aria-label="${s}"`;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const has = (h: string, ys: string[], ns: string[] = []) => [ys.forEach((s) => expect(h).toContain(s)), ns.forEach((s) => expect(h).not.toContain(s))];
const rsz = (width: number, label?: string): X => ({ settingsMode: true, rightResize: { width, onWidthChange: () => {}, label } });
const sepOf = (h: string) => h.match(/<div\b[^>]*role="separator"[^>]*>/)?.[0] ?? "";
const asides = (h: string) => h.match(/<aside\b[^>]*>/g) ?? [];
const sh = (sizeClass: SC, left = false, right = left, x?: X) => ssr(
  <Shell
    sizeClass={sizeClass} leftCollapsed={left} rightCollapsed={right} sheet={undefined} onCloseSheet={() => {}}
    leftLabel="导航" rightLabel="任务" leftControl={<button aria-label="切换导航" />} titlebarContent={<h1>话题</h1>}
    rightControl={<button aria-label="切换任务栏" />} leftContent={<p>话题列表</p>} centerContent={<p>对话</p>}
    rightContent={<p>任务列表</p>} {...x}
  />,
);
const ex = (x?: X, r = false) => sh(EX, false, r, x);

it.each([[EX, 2, true, true], ["medium", 1, true, false], ["compact", 0, false, false]] as const)("handles %s panes", (sc, n, l, r) => {
  const col = sh(sc, true);
  has(col, [al("切换导航"), al("切换任务栏"), "话题", "对话"]);
  const ps = asides(col);
  expect(ps).toHaveLength(n);
  for (const p of ps) has(p, [DC, AH, IN]);
  eq([col.includes("话题列表"), col.includes("任务列表")], [sc !== "compact", sc === EX]);
  const open = sh(sc);
  has(open, [`data-left-visible="${l}"`, `data-right-visible="${r}"`]);
  eq([open.includes("话题列表"), open.includes("任务列表")], [l, r]);
});

it("collapsed a11y and macOS Electron titlebar", () => {
  for (const [l, r] of [[true, false], [false, true]] as const) {
    const h = sh(EX, l, r);
    const ps = asides(h);
    expect(ps).toHaveLength(2);
    for (const [i, c] of [l, r].entries()) eq([ps[i]!.includes(AH), ps[i]!.includes(IN)], [c, c]);
    has(h, ["话题列表", "任务列表"]);
  }
  const uas: Array<[string, boolean]> = [
    ["(Macintosh; Intel Mac OS X) Electron/45.3.3", true],
    ["(Macintosh; Intel Mac OS X) Chrome/142.0", false],
    ["(Windows NT 10.0) Electron/45.3.3", false],
  ];
  for (const [ua, nat] of uas) {
    vi.stubGlobal("navigator", { userAgent: `Mozilla/5.0 ${ua}` });
    const h = ex();
    eq([h.includes('data-native-titlebar="true"'), h.match(/<header\b/g)?.length, h.includes('class="kulo-window-titlebar" aria-hidden')], [nat, 1, false]);
  }
});

it("clamped separator, rail actions, drag CSS", () => {
  const h = ex(rsz(640, "调整宽度"));
  const sep = sepOf(h);
  has(sep, ['aria-orientation="vertical"', al("调整宽度"), 'aria-valuemin="320"', 'aria-valuemax="792"', 'aria-valuenow="640"', 'tabindex="0"', 'data-collapsed="false"']);
  const id = sep.match(/aria-controls="([^"]+)"/)?.[1];
  expect(id).toBeTruthy();
  has(h, [`<aside id="${id}"`, `${W}:640px`]);
  has(ex(rsz(900)), [`${W}:792px`, 'aria-valuenow="792"']);
  has(sepOf(ex(rsz(520), true)), [AH, IN, 'tabindex="-1"', DC]);
  for (const s of [sh("medium", false, false, rsz(520)), ex()]) has(s, [], ['role="separator"', W]);
  const act: X = { rightHeaderActions: <button type="button" className="kulo-window-control" aria-label="全删任务" /> };
  const slot = ex(act).match(/<div class="kulo-window-rail-control">([\s\S]*?)<\/div>/)?.[1] ?? "";
  has(slot, [al("全删任务"), al("切换任务栏")]);
  expect(slot.indexOf("全删任务")).toBeLessThan(slot.indexOf("切换任务栏"));
  for (const s of [ex(act, true), sh("medium", false, false, act)]) has(s, [], [al("全删任务")]);
  const css = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../kulo.css"), "utf8");
  expect(css).toMatch(/\.kulo-workbench\[data-native-titlebar="true"\]\s+\.kulo-window-titlebar\s*\{[^}]*-webkit-app-region:\s*drag;/);
  const [, sel = "", body = ""] = css.match(/([^{}]*\.kulo-window-control[^{}]*)\{([^}]*)\}/) ?? [];
  expect(body).toMatch(/-webkit-app-region:\s*no-drag;/);
  has(sel, [
    '.kulo-workbench[data-native-titlebar="true"] .kulo-window-titlebar :is(',
    ...["modal", "drawer", "alert-dialog"].map((x) => `.${x}__backdrop`),
    ...["dropdown", "select", "combo-box"].map((x) => `.${x}__popover`), ".popover", ".toast",
  ]);
});
