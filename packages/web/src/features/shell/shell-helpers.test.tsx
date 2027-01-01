import { isValidElement } from "react";
import { Popover } from "@heroui/react";
import { afterEach, expect, it, vi } from "vitest";
import { deferred, findElements, renderWithHooks, resetReactHarness, visibleText } from "../../../test/helpers/react-harness";
import { setLanguage } from "../../kulo-i18n";
import { transitionSettingsLayout as trans, transitionSettingsPage as transPage } from "./settings-transition";
import { TopicContextMenu } from "./topic-context-menu";
import { useSettingsRailCollapsed } from "./use-workbench-state";
import { clampPaneSize as clampW, stepPaneSize } from "./pane-resizer";
import {
  computeRightRailBounds as bounds, defaultSettingsRailWidth as defW, navigationBounds, parseRailWidthPreference as parseW, readSettingsRailWidth as readW,
  SETTINGS_RAIL_MAX_WIDTH as MAX, SETTINGS_RAIL_MIN_WIDTH as MIN, SETTINGS_RAIL_WIDTH_STORAGE_KEY as KEY,
  writeSettingsRailWidth as writeW, } from "./workbench-shell";

void isValidElement;
const flush = vi.hoisted(() => vi.fn((fn: () => void) => fn()));
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
vi.mock("react-dom", () => ({ flushSync: flush }));
afterEach(() => {
  resetReactHarness();
  vi.unstubAllGlobals();
  setLanguage("zh-CN");
  flush.mockClear();
});
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const ok = (h: string, y: string[], n: string[] = []) => {
  y.forEach((s) => expect(h).toContain(s));
  n.forEach((s) => expect(h).not.toContain(s));
};

it("TopicContextMenu ACP & rail resize", () => {
  const base = { topicId: "root", conversationId: 7, isMasterTopic: true, isLocalTopic: false, isMainBrain: true, connected: true, liveBusy: false };
  const txt = (lang: "zh-CN" | "en", context?: { window: number; softLimit: number; warnLimit: number }) => {
    resetReactHarness();
    setLanguage(lang);
    return visibleText(findElements(renderWithHooks(() => TopicContextMenu({ ...base, context })), Popover.Dialog)[0]);
  };
  ok(txt("zh-CN", { window: 0, softLimit: 0, warnLimit: 0 }), ["归档并开始新对话"], ["当前占用", "未知", "模型窗口", "整理上下文"]);
  ok(txt("en"), ["Archive and start new conversation"], ["Active", "Unknown", "Model window", "Compact context"]);
  ok(txt("zh-CN", { tokens: 42_000, source: "usage", window: 200_000, softLimit: 0, warnLimit: 0 } as never),
    ["当前占用", "约 42k", "模型窗口", "200k", "归档并开始新对话"], ["整理阈值", "整理上下文"]);
  ([[1060, true, 412], [1060, false, 670], [1440, true, 792], [1440, false, MAX], [1920, true, MAX], [600, true, 320]] as const)
    .forEach(([w, l, max]) => eq(bounds({ workbenchWidth: w, leftWidth: l ? 248 : 0 }), { min: 320, max }));
  ([[1060, 412, 340], [1280, 632, 358], [1600, 912, 400], [1600, 350, 350]] as const)
    .forEach(([w, m, e]) => eq(defW(w, { min: 320, max: m }), e));
  eq([parseW(560.4), parseW(120), parseW(2400)], [560, MIN, MAX]);
  [null, undefined, "", "500", 0, -200, NaN, Infinity, {}].forEach((v) => eq(parseW(v), null));
  const b = { min: 320, max: 792 };
  const STEP = 24, LARGE = 64;
  ([["ArrowLeft", false, undefined, 400 + STEP], ["ArrowLeft", true, undefined, 400 + LARGE],
    ["ArrowRight", false, undefined, 400 - STEP], ["ArrowRight", true, undefined, 400 - LARGE],
    ["Home", false, undefined, 792], ["End", false, undefined, 320], ["Enter", false, undefined, "reset"],
    ["Escape", false, undefined, null], ["ArrowLeft", false, true, 400 - STEP],
    ["ArrowRight", false, true, 400 + STEP], ["Home", false, true, 320], ["End", false, true, 792],
  ] as const).forEach(([k, sh, rtl, e]) => eq(stepPaneSize(400, k, sh, b, "end", rtl), e));
  const b7 = { min: 320, max: 700 };
  eq([clampW(500.6, b7), clampW(100, b7), clampW(900, b7)], [501, 320, 700]);
  const s = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => s.get(k) ?? null, setItem: (k: string, v: string) => s.set(k, v), removeItem: (k: string) => s.delete(k) });
  eq(readW(), null);
  writeW(640);
  eq([s.get(KEY), readW()], ["640", 640]);
  writeW(null);
  eq([s.has(KEY), readW()], [false, null]);
  s.set(KEY, "not-json{");
  eq(readW(), null);
  const fail = () => {
    throw new Error("blocked");
  };
  vi.stubGlobal("localStorage", { getItem: fail, setItem: fail, removeItem: fail });
  eq([readW(), (() => {
    writeW(500);
    writeW(null);
    return true;
  })()], [null, true]);
});

it("reserves room for the main pane with either or both sidebars open", () => {
  eq(navigationBounds(840, 0), { min: 216, max: 450 });
  eq(navigationBounds(1440, 320), { min: 216, max: 480 });
  const leftWidth = navigationBounds(1060, 320).max;
  eq(leftWidth, 340);
  eq(bounds({ workbenchWidth: 1060, leftWidth }), { min: 320, max: 320 });
  eq(bounds({ workbenchWidth: 1440, leftWidth: 480 }), { min: 320, max: 560 });
});

it.each(["Macintosh; Intel Mac OS X", "X11; Linux x86_64"])("defaults the settings chat to closed on %s and remembers subsequent toggles", (platform) => {
  vi.stubGlobal("navigator", { userAgent: `Mozilla/5.0 (${platform}) Electron/45.3.3` });
  const oldKey = "kulo:settings-right-collapsed";
  const chatKey = "kulo:right-collapsed";
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v) });
  const mount = () => {
    resetReactHarness();
    return renderWithHooks(useSettingsRailCollapsed);
  };
  expect(mount()[0]).toBe(true);
  expect(stored.size).toBe(0);
  stored.set(oldKey, "false");
  stored.set(chatKey, "false");
  const [collapsed, toggle] = mount();
  expect(collapsed).toBe(true);
  toggle((c) => !c);
  expect(renderWithHooks(useSettingsRailCollapsed)[0]).toBe(false);
  const [collapsedAfterReload, close] = mount();
  expect(collapsedAfterReload).toBe(false);
  close(true);
  renderWithHooks(useSettingsRailCollapsed);
  expect(mount()[0]).toBe(true);
  expect([stored.get(oldKey), stored.get(chatKey)]).toEqual(["false", "false"]);
});

it("keeps the previous settings chat default on other platforms", () => {
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0) Electron/45.3.3" });
  expect(renderWithHooks(useSettingsRailCollapsed)[0]).toBe(false);
});

it("settings transitions", async () => {
  const sg = vi.stubGlobal;
  const kt = (r: { dataset: Record<string, string> }) => r.dataset.kuloTransition;
  const stub = (svt?: unknown, dataset: Record<string, string> = {}, match = (q: string) => q.includes("min-width")) => {
    const root = { dataset };
    sg("document", svt ? { documentElement: root, startViewTransition: svt } : { documentElement: root });
    sg("window", { matchMedia: (q: string) => ({ matches: match(q) }) });
    return root;
  };
  const mkTr = (finished: Promise<void>, skipTransition = vi.fn()) => ({ ready: Promise.resolve(), finished, skipTransition });
  const r0 = stub();
  const u0 = vi.fn();
  trans("enter", u0);
  eq([u0.mock.calls.length, kt(r0)], [1, undefined]);
  (["system", "attribute", "narrow"] as const).forEach((pref) => {
    const nat = vi.fn();
    stub(nat, pref === "attribute" ? { reduceMotion: "true" } : {}, (q) => (q.includes("min-width") ? pref !== "narrow" : pref === "system"));
    const fn = vi.fn();
    trans("enter", fn);
    eq([fn.mock.calls.length, nat.mock.calls.length], [1, 0]);
  });
  const fin = deferred<void>();
  const r1 = stub(vi.fn((cap: () => void) => {
    eq(kt(r1), "enter");
    cap();
    return mkTr(fin.promise);
  }));
  const upd = vi.fn();
  trans("enter", upd);
  eq([upd.mock.calls.length, kt(r1)], [1, "enter"]);
  expect(flush).toHaveBeenCalledWith(upd);
  fin.resolve();
  await fin.promise;
  eq(kt(r1), undefined);
  const [d1, d2, skip] = [deferred<void>(), deferred<void>(), vi.fn()];
  let n = 0;
  const r2 = stub(vi.fn((cap: () => void) => {
    cap();
    return mkTr(++n === 1 ? d1.promise : d2.promise, skip);
  }));
  trans("enter", vi.fn());
  trans("exit", vi.fn());
  expect(skip).toHaveBeenCalledOnce();
  d1.resolve();
  await d1.promise;
  eq(kt(r2), "exit");
  d2.resolve();
  await d2.promise;
  eq(kt(r2), undefined);

  // Async preload waits briefly before committing, succeeds when uninterrupted, and ignores stale commits when interrupted.
  const prepOk = deferred<void>();
  const prepOkFin = deferred<void>();
  let okCapture: Promise<void> | undefined;
  stub(vi.fn((cap: () => Promise<void> | void) => {
    const res = cap();
    if (res && typeof (res as Promise<void>).then === "function") okCapture = res as Promise<void>;
    return mkTr(prepOkFin.promise);
  }));
  const okUpd = vi.fn();
  trans("enter", okUpd, { prepare: () => prepOk.promise, prepareTimeoutMs: 500 });
  expect(okUpd).not.toHaveBeenCalled();
  prepOk.resolve();
  await okCapture;
  expect(okUpd).toHaveBeenCalledOnce();
  prepOkFin.resolve();
  await prepOkFin.promise;

  const prep1 = deferred<void>();
  const prepFin1 = deferred<void>();
  const prepFin2 = deferred<void>();
  const skipPrep = vi.fn();
  let capturedAsync: Promise<void> | undefined;
  let m = 0;
  stub(vi.fn((cap: () => Promise<void> | void) => {
    const res = cap();
    if (res && typeof (res as Promise<void>).then === "function") capturedAsync = res as Promise<void>;
    return mkTr(++m === 1 ? prepFin1.promise : prepFin2.promise, skipPrep);
  }));
  const staleUpd = vi.fn();
  const nextUpd = vi.fn();
  trans("enter", staleUpd, { prepare: () => prep1.promise, prepareTimeoutMs: 500 });
  expect(staleUpd).not.toHaveBeenCalled();
  trans("exit", nextUpd);
  expect(skipPrep).toHaveBeenCalledOnce();
  expect(nextUpd).toHaveBeenCalledOnce();
  prep1.resolve();
  await capturedAsync;
  expect(staleUpd).not.toHaveBeenCalled();
  prepFin1.resolve();
  prepFin2.resolve();
  await Promise.all([prepFin1.promise, prepFin2.promise]);

  // Settings page transitions flip title slots (a -> b) during commit and clean up on finish.
  const pageFin = deferred<void>();
  const slotHistory: Array<string | undefined> = [];
  const rPage = stub(vi.fn((cap: () => void) => {
    slotHistory.push(rPage.dataset.kuloTitleSlot);
    cap();
    slotHistory.push(rPage.dataset.kuloTitleSlot);
    return mkTr(pageFin.promise);
  }));
  const pageUpd = vi.fn();
  transPage("page-down", pageUpd);
  eq([kt(rPage), slotHistory, pageUpd.mock.calls.length], ["page-down", ["a", "b"], 1]);
  pageFin.resolve();
  await pageFin.promise;
  eq([kt(rPage), rPage.dataset.kuloTitleSlot], [undefined, undefined]);
});
