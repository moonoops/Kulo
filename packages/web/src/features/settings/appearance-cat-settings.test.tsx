import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateAppearanceCustomization } from "@kulo/protocol";
import * as preferences from "../../components/cat-preferences";
import { setLanguage } from "../../kulo-i18n";
import { AppearanceCustomizationCard, detectAppearanceFont } from "./appearance-customization-card";
import { AppearanceModule } from "./appearance-module";
import { DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktopPreferencesBridge, type DesktopPreferencesBridge } from "./desktop-preferences";

const controls = vi.hoisted(() => new Map<string, { onChange?: (selected: boolean) => void; isSelected?: boolean }>());
vi.mock("@heroui/react", async (original) => {
  const actual = await original<typeof import("@heroui/react")>();
  const { createElement } = await import("react");
  const Switch = Object.assign((props: React.ComponentProps<typeof actual.Switch>) => {
    controls.set(props["aria-label"] ?? "", props);
    return createElement(actual.Switch, props);
  }, actual.Switch);
  return { ...actual, Switch };
});

let data: Map<string, string>;
let setItem: ReturnType<typeof vi.fn<(key: string, value: string) => void>>;

beforeEach(() => {
  data = new Map();
  setItem = vi.fn((key: string, value: string) => { data.set(key, value); });
  vi.stubGlobal("localStorage", { getItem: (key: string) => data.get(key) ?? null, setItem });
  preferences.saveCatPreferences({ appearance: "auto", animated: true });
  vi.spyOn(preferences, "useCatPreferences").mockImplementation(preferences.getCatPreferences);
  controls.clear();
});

afterEach(() => {
  setLanguage("zh-CN");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = () => renderToStaticMarkup(<AppearanceModule />);
const toggle = (label: string, selected: boolean) => {
  const control = controls.get(label);
  expect(control?.onChange).toBeTypeOf("function");
  control!.onChange!(selected);
};

describe("Kulo appearance, desktop preferences UI, and review card", () => {
  it("exposes appearance, motion, and notification switches and updates cat preferences safely", () => {
    const html = render();
    expect(html).toContain('aria-label="Kulo 形象偏好"');
    expect(html).not.toContain("桌面客户端");
    expect(controls.get("自动切换形象")?.isSelected).toBe(true);
    expect(controls.get("动态")?.isSelected).toBe(true);
    expect(controls.get("系统通知")?.isSelected).toBe(true);
    expect(controls.get("提示音")?.isSelected).toBe(false);
    expect(controls.get("应用角标")?.isSelected).toBe(true);
    expect(html.match(/role="switch"/g)).toHaveLength(5);

    preferences.saveCatPreferences({ appearance: "hat-scarf", animated: true });
    render();
    toggle("动态", false);
    expect(preferences.getCatPreferences()).toEqual({ appearance: "hat-scarf", animated: false, error: null });

    toggle("自动切换形象", true);
    expect(preferences.getCatPreferences()).toEqual({ appearance: "auto", animated: false, error: null });

    render();
    vi.stubGlobal("document", { querySelector: vi.fn(() => ({ getAttribute: () => "programmer" })) });
    toggle("自动切换形象", false);
    expect(preferences.getCatPreferences()).toEqual({ appearance: "programmer", animated: false, error: null });

    for (const displayed of [null, "../unknown.webp", "auto"]) {
      preferences.saveCatPreferences({ appearance: "auto", animated: true });
      render();
      vi.stubGlobal("document", { querySelector: () => (displayed === null ? null : { getAttribute: () => displayed }) });
      toggle("自动切换形象", false);
      expect(preferences.getCatPreferences()).toEqual({ appearance: "sunglasses", animated: true, error: null });
    }
  });

  it("reports storage read/write errors and renders desktop preferences when Electron bridge exists", () => {
    vi.mocked(preferences.useCatPreferences).mockReturnValueOnce({ appearance: "auto", animated: true, error: "read" });
    expect(render()).toContain("无法读取形象偏好");

    render();
    setItem.mockImplementationOnce(() => { throw new DOMException("Storage full", "QuotaExceededError"); });
    toggle("动态", false);
    expect(render()).toContain("无法保存形象偏好");

    const bridge: DesktopPreferencesBridge = {
      get: vi.fn(async () => ({ backgroundRunning: true, notifications: { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES } })),
      set: vi.fn(async (p) => ({ backgroundRunning: p.backgroundRunning ?? true, notifications: { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, ...(p.notifications ?? {}) } })),
      onChange: vi.fn(() => () => {}),
    };
    vi.stubGlobal("window", { kuloDesktop: { preferences: bridge } });
    expect(desktopPreferencesBridge()).toBe(bridge);
    expect(render()).toContain("后台运行");
    setLanguage("en");
    const enHtml = render();
    expect(enHtml).toContain("Desktop app");
    expect(enHtml).toContain("Run in background");
    expect(enHtml).toContain("System notifications");
  });

  it("previews appearance customization proposals and detects font availability", () => {
    const html = renderToStaticMarkup(
      <AppearanceCustomizationCard proposal={validateAppearanceCustomization({ name: "阅读外观", fonts: { chat: "Georgia" } })} expectedCurrent={null} onApply={vi.fn()} onCancel={vi.fn()} />,
    );
    for (const label of ["阅读外观", "浅色", "深色", "全局预览", "应用", "Georgia", "尚未确认可用性"]) expect(html).toContain(label);
    expect(html).not.toContain("已应用");

    const historical = renderToStaticMarkup(<AppearanceCustomizationCard proposal={validateAppearanceCustomization({})} historical onApply={vi.fn()} />);
    expect(historical).toContain("历史方案");
    expect(historical).not.toContain(">应用<");

    const sameCtx = { font: "", measureText: () => ({ width: 100 }) };
    const docMissing = { fonts: { check: () => true }, createElement: () => ({ getContext: () => sameCtx }) } as unknown as Document;
    expect(detectAppearanceFont("Missing Font", docMissing)).toBe("fallback");
    expect(detectAppearanceFont("system-ui", docMissing)).toBe("built-in");

    const diffCtx = { font: "", measureText: () => ({ width: diffCtx.font.includes("Georgia") ? 120 : 100 }) };
    const docAvail = { fonts: { check: () => true }, createElement: () => ({ getContext: () => diffCtx }) } as unknown as Document;
    expect(detectAppearanceFont("Georgia", docAvail)).toBe("available");
    expect(detectAppearanceFont("Georgia", {} as Document)).toBe("unknown");
  });
});
