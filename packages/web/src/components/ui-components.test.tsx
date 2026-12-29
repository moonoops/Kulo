import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KULO_ICONS } from "../kulo-icons";
import { CatAvatar, catFrameStyle } from "./cat-avatar";
import {
  ANIMAL_AVATARS, applyServerAvatarCatalog, CAT_APPEARANCES as CATS, CAT_NATIVE_FRAME_SIZE as NATIVE,
  getCatAppearanceCrop as crop, PICKER_CAT_APPEARANCES as PICKER_CATS, resetAvatarCatalogForTests,
} from "./cat-catalog";
import { CAT_REACTION_MS, CAT_SUCCESS_MS, catAppearanceForState as look, catMotion as motion, createCatAnimationLoop as animLoop, type CatState } from "./cat-motion";
import { CatPicker } from "./cat-picker";
import * as prefs from "./cat-preferences";
import { DeviceName, DevicePresence, DeviceTypeIcon,
  deviceDisplayKind as kind, formatDeviceLabel as label, orderDevices, } from "./device-identity";

vi.mock("@heroui/react", async (orig) => {
  const actual = await orig<typeof import("@heroui/react")>();
  const box = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return { ...actual, Popover: Object.assign(box, { Content: box, Dialog: box }) };
});
const STATES: CatState[] = ["idle", "thinking", "working", "listening", "speaking", "waiting", "success", "error", "offline"];
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const ok = (h: string, y: string[], n: string[] = []) => {
  y.forEach((s) => expect(h).toContain(s));
  n.forEach((s) => expect(h).not.toContain(s));
};
const p = <A extends string = "auto">(appearance = "auto" as A, animated = true) => ({ appearance, animated });
const pref = (appearance = "auto", animated = true, error: string | null = null) => ({ appearance, animated, error });
const boom = (m: string, n: string) => () => {
  throw new DOMException(m, n);
};
beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("cat motion & timers", () => {
  const m = motion;
  CATS.forEach((a) => STATES.forEach((s) => eq(look(a.id, s), a.id)));
  eq([look("auto", "working"), look("auto", "listening"), look("auto", "listening", true), look("auto", "offline")],
    ["programmer", "headphones", "closeup", "sunglasses"],);
  ([["success", 300, 3], ["success", CAT_SUCCESS_MS, 0], ["success", CAT_SUCCESS_MS + 1000, 0],
    ["waiting", 300, 2], ["waiting", 1000, 0], ["waiting", 4000, 0],
    ["idle", 400, 3, { reactionElapsed: 100 }], ["idle", 2200, 1, { sleeping: true }], ["idle", 4400, 2, { sleeping: true }],
  ] as const).forEach(([s, t, f, o]) => eq(m(s, t, o).frame, f));
  STATES.filter((s) => s !== "idle" && s !== "listening").forEach((s) => eq(m(s, 400, { reactionElapsed: 100 }), m(s, 400)));
  eq(m("idle", 400, { reactionElapsed: CAT_REACTION_MS }), m("idle", 400));
  const fm = (frame: number, nextIn: number | null) => ({ frame, nextIn });
  eq([m("idle", 0), m("idle", 5200), m("idle", 5310), m("error", 1000), m("offline", 0)],
    [fm(0, 5200), fm(1, 110), fm(0, 190), fm(0, null), fm(0, null)]);
  STATES.filter((s) => s !== "success").forEach((s) => {
    const still = m(s, 0, { reduced: true });
    eq([still, still.nextIn], [m(s, 10000, { reduced: true, reactionElapsed: 20 }), null]);
  });
  vi.useFakeTimers();
  const draw = vi.fn(() => ({ frame: 0 as const, nextIn: 5200 }));
  const loop = animLoop(draw);
  eq([draw.mock.calls.length, vi.getTimerCount()], [0, 0]);
  ([[() => loop.setActive(true), 1, 1], [() => vi.advanceTimersByTime(5000), 1, 1],
    [() => loop.setActive(false), 1, 0], [() => vi.advanceTimersByTime(60000), 1, 0],
    [() => loop.setActive(true), 2, 1], [() => loop.dispose(), 2, 0],
    [() => loop.wake(), 2, 0], [() => loop.setActive(true), 2, 0],] as const).forEach(([fn, c, t]) => {
    fn();
    eq([draw.mock.calls.length, vi.getTimerCount()], [c, t]);
  });
  let elapsed = 0;
  const one = vi.fn(() => m("error", elapsed));
  const err = animLoop(one);
  err.setActive(true);
  elapsed = 700;
  vi.advanceTimersByTime(700);
  eq([one.mock.calls.length, vi.getTimerCount()], [2, 0]);
  err.dispose();
});

it("cat preferences storage & tab sync", async () => {
  const stub = (init?: [string, string][]) => {
    const data = new Map(init);
    const st = { getItem: vi.fn((k: string) => data.get(k) ?? null), setItem: vi.fn((k: string, v: string) => data.set(k, v)) };
    const ev = new EventTarget();
    vi.stubGlobal("localStorage", st);
    vi.stubGlobal("window", ev);
    const fire = (key: string | null, newValue: string | null) =>
      ev.dispatchEvent(Object.assign(new Event("storage"), { key, newValue }));
    return { data, st, fire };
  };
  const load = async () => {
    vi.resetModules();
    return import("./cat-preferences");
  };
  const KA = "kulo:appearance";
  const KL = "kulo:language";
  const { data, st } = stub([[KA, '{"mode":"light"}'], [KL, "en"]]);
  const { parseCatPreferences: parse, saveCatPreferences: save1, CAT_PREFERENCES_STORAGE_KEY: K } = await load();
  [null, undefined, "bad json", [], { appearance: "../asset.webp", animated: "false" }, { appearance: "yellow-cat", animated: 0 }]
    .forEach((v) => eq(parse(v), p()));
  eq([parse('{"appearance":"hat-scarf","animated":false}'), parse({ appearance: "sleep-belly-up" })],
    [p("hat-scarf", false), p("sleep-belly-up")]);
  eq([save1({ appearance: "beanie" }), save1({ animated: false })], [true, true]);
  eq(JSON.parse(data.get(K)!), p("beanie", false));
  eq([data.get(KA), data.get(KL), st.setItem.mock.calls.every(([k]) => k === K)], ['{"mode":"light"}', "en", true]);
  eq((await load()).getCatPreferences(), pref("beanie", false));
  const s2 = stub();
  const { getCatPreferences: get, saveCatPreferences: save, subscribeCatPreferences: sub } = await load();
  eq([get() === get(), s2.st.getItem.mock.calls.length], [true, 1]);
  const on = vi.fn();
  const off = sub(on);
  save({ appearance: "raincoat" });
  s2.fire(KL, "en");
  eq(on.mock.calls.length, 1);
  s2.fire(K, '{"appearance":"beret","animated":false}');
  eq([get(), on.mock.calls.length], [pref("beret", false), 2]);
  s2.fire(null, null);
  eq(get(), pref());
  off();
  s2.fire(K, '{"appearance":"headphones"}');
  eq([on.mock.calls.length, get().appearance], [3, "auto"]);
  eq(save({ appearance: "cap" }), true);
  s2.st.setItem.mockImplementationOnce(boom("Storage full", "QuotaExceededError"));
  eq([save(p("nightcap", false)), get()], [false, pref("cap", true, "save")]);
  eq([save(p("nightcap", false)), get()], [true, pref("nightcap", false)]);
  const s3 = stub();
  s3.st.getItem.mockImplementation(boom("Storage blocked", "SecurityError"));
  const a3 = await load();
  eq(a3.getCatPreferences(), pref("auto", true, "read"));
  expect(() => a3.saveCatPreferences({ appearance: "../unknown" } as never)).toThrow(TypeError);
  expect(() => a3.saveCatPreferences({ appearance: "https://evil.example/a.png" } as never)).toThrow(TypeError);
  expect(() => a3.saveCatPreferences({ appearance: "data:image/png;base64,abc" } as never)).toThrow(TypeError);
  expect(s3.st.setItem).not.toHaveBeenCalled();
  expect(a3.saveCatPreferences({ appearance: "paper-capybara" })).toBe(true);
  eq(a3.getCatPreferences(), pref("capybara", true, null));
  expect(a3.saveCatPreferences({ appearance: "grok-bot" })).toBe(true);
  eq(a3.getCatPreferences(), pref("grok-bot", true, null));
  expect(a3.saveCatPreferences({ appearance: "/api/uploads/att_avatar_001" })).toBe(true);
  eq(a3.getCatPreferences(), pref("/api/uploads/att_avatar_001", true, null));
});

it("clips the cat, its paper and its trigger to a matching circle with space for keyboard focus", () => {
  const css = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  expect(css("./cat-avatar.css")).toMatch(/\.kulo-cat-avatar\s*\{[^}]*overflow:\s*hidden;[^}]*border-radius:\s*50%/);
  expect(css("../kulo-controls.css")).toMatch(/\.kulo-cat-picker-trigger,\s*\.kulo-cat-picker-choice\)\s*\{[^}]*border-radius:\s*50%/);
  expect(css("./cat-picker.css")).toMatch(/\.kulo-cat-picker-gallery\s*\{[^}]*padding:\s*var\(--kulo-space-1\);[^}]*scroll-padding:/);
  expect(css("./cat-picker.css")).toMatch(/\.kulo-cat-picker-dialog\s*\{[^}]*max-height:\s*inherit;[^}]*overflow-y:\s*auto/);
});

// Hub and Env serve these public paths as immutable for a year.
function versionedImage(path: string) {
  const bytes = readFileSync(new URL(`../../public${path}`, import.meta.url));
  return `${path}?v=${createHash("sha256").update(bytes).digest("hex").slice(0, 10)}`;
}

it("refreshes cached app icons and the avatar fallback when the artwork changes", () => {
  const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  for (const path of ["/favicon-32.png", "/kulo-icon.png", "/apple-touch-icon.png"]) {
    expect(html).toContain(`href="${versionedImage(path)}"`);
  }
  const css = readFileSync(new URL("./cat-avatar.css", import.meta.url), "utf8");
  expect(css).toContain(`url("${versionedImage("/kulo-icon.png")}")`);
});

it("uses the icon portrait by default and keeps explicit cat choices independent of activity", () => {
  const sunglasses = versionedImage("/mascots/cat/sunglasses.webp");
  ok(render(<CatAvatar />), ['data-appearance="sunglasses"', `src="${sunglasses}"`]);
  ok(render(<CatAvatar state="working" />), ['src="/mascots/cat/programmer.webp"']);
  ok(render(<CatAvatar state="listening" />), ['src="/mascots/cat/headphones.webp"']);
  for (const { id } of PICKER_CATS) {
    const src = id === "sunglasses" ? sunglasses : `/mascots/cat/${id}.webp`;
    ok(render(<CatAvatar appearance={id} state="working" animated={false} />),
      [`data-appearance="${id}"`, `src="${src}"`, 'data-animated="false"'],
      ["kulo-cat-avatar-sprite", "actions-"]);
  }
});

it("filters cached cat choices without losing saved appearances or the Hub's order", () => {
  const catalog = {
    version: "old", defaultUserAvatar: "marmot", legacyAliases: {},
    avatars: [{
      id: "marmot", style: "animal", labelZh: "土拨鼠", labelEn: "Marmot",
      url: "/api/avatars/assets/marmot/abcdef123456", sha256: "abcdef123456".padEnd(64, "0"), bytes: 2048,
    }],
  };
  const retired = ["hoodie", "reading", "writing", "sleep-curled"];
  const picker = (pickerCatIds: string[]) =>
    applyServerAvatarCatalog({ ...catalog, pickerCatIds }).pickerCats.map((a) => a.id);
  try {
    const ids = PICKER_CATS.map((a) => a.id);
    eq(picker(["sunglasses", "programmer", "headphones", "hat-scarf", ...retired]), ids);
    eq(picker(["hoodie", "reading", "headphones", "beanie"]), ["beanie", "headphones"]);
    eq(picker(["writing", "unknown"]), ids);
    for (const id of retired) {
      eq(prefs.parseCatPreferences({ appearance: id }), p(id));
      ok(render(<CatAvatar appearance={id} />), [`data-appearance="${id}"`, "kulo-cat-avatar-sprite"]);
    }
  } finally {
    resetAvatarCatalogForTests();
  }
});

it("cat avatar crops, image picker & device identity", () => {
  const DA = (id: string) => `data-appearance="${id}"`;
  const AF = 'data-animated="false"';
  const av = (pr: Parameters<typeof CatAvatar>[0] = {}) => render(<CatAvatar animated={false} {...pr} />);
  for (const a of CATS.filter((a) => !PICKER_CATS.includes(a))) {
    const html = av({ appearance: a.id });
    ok(html, [DA(a.id), AF, `/mascots/cat/actions-${a.sheet}.webp`], ["marmot", "<canvas"]);
    if (a.sheet < 5) {
      const fs = ([0, 1, 2, 3] as const).map((f) => catFrameStyle(a, f));
      const vp = fs.map(({ width, height, left, top }) => ({ width, height, left, top }));
      eq([vp, new Set(fs.map((f) => f.backgroundPosition)).size], [[vp[0], vp[0], vp[0], vp[0]], 4]);
      const cs = (["idle", "working", "success"] as const).map((state) =>
        av({ appearance: a.id, state }).match(/class="kulo-cat-avatar-sprite" style="([^"]+)"/)![1]!
          .split(";").filter((d) => /^(?:width|height|left|top):/.test(d)),);
      const [x, y, sz] = crop(a.id);
      eq([cs[1], cs[2], sz >= 256, y + sz < NATIVE], [cs[0], cs[0], true, true]);
      const frame = vp[0]!;
      const scale = parseFloat(String(frame.width)) / NATIVE;
      expect(parseFloat(String(frame.left)) + (x + sz / 2) * scale).toBeCloseTo(50);
      expect(parseFloat(String(frame.top)) + y * scale).toBeCloseTo(8);
      expect(parseFloat(String(frame.top)) + (y + sz) * scale).toBeCloseTo(100);
    } else {
      eq(crop(a.id), [0, 0, NATIVE]);
      ok(html, ["width:86%;height:86%;left:7%;top:7%"]);
    }
  }
  ok(av({ appearance: "beret", state: "working" }), [DA("beret"), 'data-frame="2"']);
  ok(render(<CatAvatar state="listening" />), [DA("headphones"), 'aria-hidden="true"']);
  expect(av()).not.toMatch(/kulo-cat-avatar" style=/);
  const [, top, sz] = crop("sunglasses");
  eq(top + sz, 297);
  for (const a of ANIMAL_AVATARS) {
    const html = av({ appearance: a.id });
    ok(html, [DA(a.id), 'data-avatar-kind="animal"', `data-avatar-style="${a.style}"`, `/mascots/animals/${a.id}.webp`, 'class="kulo-cat-avatar-image"', AF]);
  }
  ok(av({ appearance: "/api/uploads/att_custom_01" }), [
    DA("/api/uploads/att_custom_01"), 'data-avatar-kind="custom"', 'src="/api/uploads/att_custom_01"', AF,
  ]);
  const spy = vi.spyOn(prefs, "useCatPreferences");
  const setP = (appearance = "programmer", e: string | null = null) =>
    spy.mockReturnValue(pref(appearance, true, e) as ReturnType<typeof prefs.useCatPreferences>);
  setP();
  const pk = (props: Partial<Parameters<typeof CatPicker>[0]> = {}) =>
    render(<CatPicker {...props}><CatAvatar animated={false} /></CatPicker>);
  const html = pk();
  const btns = html.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
  const choiceBtns = btns.filter((b) => b.includes("kulo-cat-picker-choice"));
  eq(choiceBtns.length, PICKER_CATS.length + ANIMAL_AVATARS.length);
  ok(html, ["上传头像", 'aria-label="土拨鼠"', 'aria-label="卡皮巴拉"', 'aria-label="胶囊机"'], ["纸绘", "水彩", "粘土", 'role="tablist"', "palette", "跟随状态", 'role="switch"']);
  ok(btns[0]!, ['aria-label="更换 Kulo 形象"']);
  const checked = btns.filter((button) => button.includes("kulo-cat-picker-check"));
  expect(checked).toHaveLength(1);
  ok(checked[0]!, ['aria-pressed="true"', KULO_ICONS.check], ["button--secondary"]);
  PICKER_CATS.forEach((a) => ok(choiceBtns.find((b) => b.includes(`aria-label="${a.labelZh}"`))!,
    [DA(a.id), `aria-pressed="${a.id === "programmer"}"`, AF],));

  // Legacy preset id highlights its canonical tile in the single unified grid
  setP("paper-capybara");
  const legacyHtml = pk();
  const legacyChoices = (legacyHtml.match(/<button\b[\s\S]*?<\/button>/g) ?? []).filter((b) => b.includes("kulo-cat-picker-choice"));
  eq(legacyChoices.length, PICKER_CATS.length + ANIMAL_AVATARS.length);
  ok(legacyChoices.find((b) => b.includes('aria-label="卡皮巴拉"'))!, [DA("capybara"), 'aria-pressed="true"', "kulo-cat-picker-check"]);

  // Server-driven catalog override renders freshly added server avatar without rebuilding
  applyServerAvatarCatalog({
    version: "srv-v9",
    defaultUserAvatar: "server-dragon",
    pickerCatIds: ["sunglasses"],
    legacyAliases: {},
    avatars: [{
      id: "server-dragon",
      style: "character",
      labelZh: "小飞龙",
      labelEn: "Dragon",
      url: "/api/avatars/assets/server-dragon/abcdef123456",
      sha256: "abcdef123456".padEnd(64, "0"),
      bytes: 2048,
    }],
  }, '"avatar-cat-srv-v9"');
  setP("server-dragon");
  const srvHtml = pk();
  ok(srvHtml, ['aria-label="小飞龙"', "/api/avatars/assets/server-dragon/abcdef123456", 'aria-pressed="true"']);
  resetAvatarCatalogForTests();

  setP("/api/uploads/att_custom_01");
  const customHtml = pk({
    connected: true,
    settings: {
      globalRevision: 1,
      blocks: {
        presentation: {
          revision: 1,
          value: {
            agentName: "Kulo",
            workbenchName: "Kulo",
            avatar: "/api/uploads/att_custom_01",
            customAvatars: ["/api/uploads/att_custom_01", "/api/uploads/att_custom_02"],
          },
        },
        executor: { revision: 1, value: {} as never },
        roles: { revision: 1, value: {} },
        model: { revision: 1, value: {} as never, hasApiKey: false },
        identity: { revision: 1, value: { directory: "" }, effectiveDirectory: "", directoryRevision: 1 },
      },
      history: [],
    },
  });
  ok(customHtml, ['aria-label="已上传头像"', 'aria-label="自定义头像 1"', 'aria-label="删除自定义头像 1"', 'src="/api/uploads/att_custom_01"', 'src="/api/uploads/att_custom_02"']);

  setP("programmer", "save");
  ok(pk(), ["无法保存形象偏好"]);
  const info = { hostname: "w", platform: "watchOS", arch: "", release: "", cpu: "", memoryBytes: 0, ips: [] };
  eq([kind({ deviceKind: "watchos" }), kind({ deviceKind: "android", info }), kind({ info: { ...info, platform: "iOS" } })],
    ["watchos", "watchos", "ios"]);
  ok(render(<DeviceTypeIcon kind="watchos" size={22} />), [KULO_ICONS.watch]);
  ok(render(<DeviceTypeIcon kind="ios" size={22} />), [KULO_ICONS.smartphone]);
  ok(render(<DeviceTypeIcon kind="android" size={22} />), [KULO_ICONS["android-phone"]]);
  ok(render(<DeviceTypeIcon kind="ios" formFactor="tablet" size={22} />), [KULO_ICONS.tablet]);
  for (const shape of ["laptop", "desktop", "server", "mini"] as const) {
    ok(render(<DeviceTypeIcon kind="computer" formFactor={shape} size={22} />), [KULO_ICONS[shape]]);
  }
  const DEV = "Dev-Laptop.local";
  const MINI = "Macmini.local";
  const TAG = "kulo-device-local-tag";
  const list = [{ id: "local", name: MINI, online: true }, { id: "studio", name: "Office-Studio.local", online: false },
    { id: "macbook", name: DEV, online: true }, { id: "mini-2", name: "Lab-Mini.local", online: true },];
  const ord = (id?: string) => orderDevices(list, id ? { currentDeviceId: id } : undefined).map((d) => d.id);
  eq([ord("macbook"), ord(), ord("studio")], [
    ["macbook", "local", "mini-2", "studio"], ["local", "macbook", "mini-2", "studio"], ["studio", "local", "macbook", "mini-2"],
  ]);
  eq([label(DEV, true), label(MINI, false)], [`本机 · ${DEV}`, MINI]);
  const cur = render(<DeviceName name={DEV} isCurrent singleLine />);
  ok(cur, [TAG], ["（本机）"]);
  expect(cur.indexOf("本机")).toBeLessThan(cur.indexOf(DEV));
  ok(render(<DeviceName name={MINI} isCurrent={false} />), [MINI], [TAG]);
  ([[true, true, "<span>在线</span>"], [false, true, "<span>离线</span>"],
    [true, false, '<span class="sr-only">在线</span>'], [false, false, "<span>离线</span>"],
  ] as const).forEach(([online, showOnlineText, txt]) =>
    ok(render(<DevicePresence online={online} showOnlineText={showOnlineText} />), [`data-online="${online}"`, txt]),);
});
