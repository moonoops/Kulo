import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("renders localized HeroUI recovery controls after a post-startup render error", () => {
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
    const zhHtml = renderToStaticMarkup(boundary.render() as React.ReactElement);
    expect(zhHtml).toContain("界面出现异常");
    expect(zhHtml).toContain("重试显示");
    expect(zhHtml).toContain("重新加载");

    setLanguage("en");
    const enHtml = renderToStaticMarkup(boundary.render() as React.ReactElement);
    expect(enHtml).toContain("Something went wrong");
    expect(enHtml).toContain("Try again");
    expect(enHtml).toContain("Reload");

    const setState = vi.spyOn(boundary, "setState").mockImplementation(() => {});
    (boundary as unknown as { handleRetry(): void; handleReload(): void }).handleRetry();
    expect(setState).toHaveBeenCalledWith({ failed: false });
    (boundary as unknown as { handleReload(): void }).handleReload();
    expect(onReload).toHaveBeenCalledTimes(1);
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
