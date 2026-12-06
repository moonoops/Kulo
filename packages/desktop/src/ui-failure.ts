// Standalone module (transpiled in isolation by tests/kulo-desktop-ui-failure.test.ts).
export interface DesktopUiFailureContents {
  readonly mainFrame: { readonly origin: string };
  isDestroyed(): boolean;
  on(event: "console-message", listener: (details: { level: string; sourceId: string; frame: { readonly origin: string } }) => void): unknown;
  on(event: "did-start-navigation", listener: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void): unknown;
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: { code: string }[]): Promise<unknown>;
}

export function configureDesktopUiFailureHandler(opts: {
  contents: DesktopUiFailureContents;
  rendererOrigin(): string | undefined;
  isBooting(): boolean;
  isQuitting(): boolean;
  failStartup(error: Error): void;
  recover(message: string): Promise<void>;
  checkFailed(): void;
}): void {
  const { contents } = opts;
  let epoch = 0, pending: number | undefined, reported: number | undefined;
  contents.on("did-start-navigation", (d) => {
    if (d.isMainFrame && !d.isSameDocument) { epoch++; pending = undefined; reported = undefined; }
  });
  contents.on("console-message", (d) => {
    if (opts.isQuitting() || contents.isDestroyed() || pending === epoch || reported === epoch ||
        d.level !== "error" || d.frame !== contents.mainFrame) return;
    const origin = opts.rendererOrigin();
    if (!origin || d.frame.origin !== origin) return;
    try {
      const src = new URL(d.sourceId), trusted = new URL(origin);
      if (trusted.origin !== origin || trusted.protocol !== "http:" || trusted.hostname !== "127.0.0.1" ||
          trusted.username || trusted.password || src.origin !== origin || src.username || src.password) return;
    } catch { return; }
    const observed = epoch, frame = d.frame;
    const isCurrent = () => epoch === observed && !opts.isQuitting() && !contents.isDestroyed() &&
      contents.mainFrame === frame && opts.rendererOrigin() === origin && frame.origin === origin;
    pending = observed;
    const code = `document.location.origin === ${JSON.stringify(origin)} && (() => { const root = document.getElementById("root"); return !root || root.childElementCount === 0; })()`;
    let check: Promise<unknown>;
    try { check = contents.executeJavaScriptInIsolatedWorld(999, [{ code }]); }
    catch { pending = undefined; if (isCurrent()) opts.checkFailed(); return; }
    void check.then((blank) => {
      if (blank !== true || !isCurrent()) return;
      reported = observed;
      const msg = "界面脚本错误后未能继续显示。";
      if (opts.isBooting()) opts.failStartup(new Error(msg));
      else void opts.recover(msg);
    }, () => { if (isCurrent()) opts.checkFailed(); }).finally(() => {
      if (pending === observed) pending = undefined;
    });
  });
}
