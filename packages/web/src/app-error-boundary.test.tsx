import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pressButton } from "../test/helpers/react-harness";
import { AppErrorBoundary } from "./app-error-boundary";
import { setLanguage } from "./kulo-i18n";

afterEach(() => {
  setLanguage("zh-CN");
  vi.restoreAllMocks();
});

describe("AppErrorBoundary", () => {
  it("renders children when healthy", () => {
    const html = renderToStaticMarkup(
      <AppErrorBoundary>
        <div>healthy-app</div>
      </AppErrorBoundary>,
    );
    expect(html).toContain("healthy-app");
  });

  it("offers only the localized reload action after a post-startup render error", () => {
    expect(AppErrorBoundary.getDerivedStateFromError()).toEqual({ failed: true });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onReload = vi.fn();
    const boundary = new AppErrorBoundary({
      children: <div>child</div>,
      isStartupPending: () => false,
      onReload,
    });
    const boom = new Error("render crash");
    boundary.componentDidCatch(boom, { componentStack: "\n    in SettingsPage" });
    expect(spy).toHaveBeenCalledWith("[KuloErrorBoundary] Unhandled render error", boom, "\n    in SettingsPage");

    boundary.state = { failed: true };
    const view = boundary.render();
    const zhHtml = renderToStaticMarkup(view);
    expect(zhHtml).toContain("界面出现异常");
    expect(zhHtml.match(/<button\b/g)).toHaveLength(1);
    expect(zhHtml).not.toContain("重试");
    expect(zhHtml).toContain("重新加载");
    pressButton(view, "重新加载");
    expect(onReload).toHaveBeenCalledTimes(1);

    setLanguage("en");
    const enHtml = renderToStaticMarkup(boundary.render());
    expect(enHtml).toContain("Something went wrong");
    expect(enHtml.match(/<button\b/g)).toHaveLength(1);
    expect(enHtml).not.toContain("Try again");
    expect(enHtml).toContain("Reload");
  });

  it("returns null during pending desktop startup so startup failure detection runs immediately", () => {
    const boundary = new AppErrorBoundary({
      children: <div>child</div>,
      isStartupPending: () => true,
    });
    boundary.state = { failed: true };
    expect(boundary.render()).toBeNull();
  });
});
