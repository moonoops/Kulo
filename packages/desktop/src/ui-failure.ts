// Standalone module (transpiled in isolation by tests/kulo-desktop-packaging.test.ts).
export interface DesktopUiConsoleMessage {
  level: string;
  sourceId: string;
  lineNumber?: number;
  message?: string;
  frame: { readonly origin: string };
}

export interface DesktopUiFailureContents {
  readonly mainFrame: { readonly origin: string };
  isDestroyed(): boolean;
  on(event: "console-message", listener: (d: DesktopUiConsoleMessage) => void): unknown;
  on(event: "did-start-navigation", listener: (d: { isMainFrame: boolean; isSameDocument: boolean }) => void): unknown;
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: { code: string }[]): Promise<unknown>;
}

const MAX_LOG_MESSAGE_CHARS = 1000;
const ERROR_LOG_WINDOW_MS = 10_000;
const ERROR_LOG_BURST_LIMIT = 20;
const DEFAULT_RUNTIME_RELOAD_COOLDOWN_MS = 60_000;

function formatSourceLocation(src: URL, lineNumber: unknown): string {
  const line = typeof lineNumber === "number" && Number.isSafeInteger(lineNumber) && lineNumber > 0 ? `:${lineNumber}` : "";
  return `${src.pathname}${line}`;
}

function formatConsoleErrorSummary(loc: string, d: DesktopUiConsoleMessage): string {
  let raw = "";
  try { raw = typeof d.message === "string" ? d.message : ""; } catch { raw = ""; }
  const clean = raw
    .replace(/(https?:\/\/[^\s?#"']+)\?[^\s#"']*/gi, "$1?[已隐藏]")
    .replace(/[\r\n]+/g, " | ")
    .trim();
  const summary = clean.length > MAX_LOG_MESSAGE_CHARS ? `${clean.slice(0, MAX_LOG_MESSAGE_CHARS)}…` : clean;
  return summary ? `[界面脚本错误] ${loc} ${summary}` : `[界面脚本错误] ${loc}`;
}

export function configureDesktopUiFailureHandler(opts: {
  contents: DesktopUiFailureContents; rendererOrigin(): string | undefined;
  isBooting(): boolean; isQuitting(): boolean;
  failStartup(error: Error): void; recover(message: string): Promise<void>; checkFailed(): void;
  reload?: () => void | Promise<unknown>;
  runtimeReloadCooldownMs?: number;
  now?: () => number;
  onErrorLog?: (summary: string) => void;
}): void {
  const { contents } = opts;
  const now = opts.now ?? (() => Date.now());
  const cooldownMs = opts.runtimeReloadCooldownMs ?? DEFAULT_RUNTIME_RELOAD_COOLDOWN_MS;
  let epoch = 0, pending: number | undefined, reported: number | undefined, lastReloadAt: number | undefined;
  let logWindowStart = 0, logWindowCount = 0;

  const logError = (summary: string) => {
    if (!opts.onErrorLog) return;
    const ts = now();
    if (ts - logWindowStart >= ERROR_LOG_WINDOW_MS) { logWindowStart = ts; logWindowCount = 0; }
    if (logWindowCount >= ERROR_LOG_BURST_LIMIT) return;
    logWindowCount++;
    opts.onErrorLog(summary);
  };

  contents.on("did-start-navigation", (d) => { if (d.isMainFrame && !d.isSameDocument) { epoch++; pending = undefined; reported = undefined; } });
  contents.on("console-message", (d) => {
    if (opts.isQuitting() || contents.isDestroyed() || d.level !== "error" || d.frame !== contents.mainFrame) return;
    const origin = opts.rendererOrigin();
    if (!origin || d.frame.origin !== origin) return;
    let src: URL;
    try {
      src = new URL(d.sourceId);
      const trusted = new URL(origin);
      if (trusted.origin !== origin || trusted.protocol !== "http:" || trusted.hostname !== "127.0.0.1" ||
          trusted.username || trusted.password || src.origin !== origin || src.username || src.password) return;
    } catch { return; }
    const loc = formatSourceLocation(src, d.lineNumber);
    if (opts.onErrorLog) logError(formatConsoleErrorSummary(loc, d));
    if (pending === epoch || reported === epoch) return;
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
      if (opts.isBooting()) {
        opts.onErrorLog?.(`[启动界面空白] ${loc}`);
        opts.failStartup(new Error(msg));
        return;
      }
      const ts = now();
      if (opts.reload && (lastReloadAt === undefined || ts - lastReloadAt >= cooldownMs)) {
        lastReloadAt = ts;
        opts.onErrorLog?.(`[运行期界面空白] ${loc}，正在重新加载当前页面。`);
        try {
          void Promise.resolve(opts.reload()).catch(() => {
            if (!opts.isQuitting() && !contents.isDestroyed()) void opts.recover(msg);
          });
        } catch {
          void opts.recover(msg);
        }
        return;
      }
      opts.onErrorLog?.(`[运行期界面连续空白] ${loc}，触发版本恢复。`);
      void opts.recover(msg);
    }, () => { if (isCurrent()) opts.checkFailed(); }).finally(() => { if (pending === observed) pending = undefined; });
  });
}
